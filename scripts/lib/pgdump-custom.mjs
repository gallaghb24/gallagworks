// Minimal reader for PostgreSQL custom-format dumps (pg_dump -Fc),
// archive versions 1.12 to 1.16 (pg_dump 12 to 18).
//
// Why this exists: Lovable's backup comes from pg_dump 18 (archive 1.16, zstd),
// which older pg_restore builds refuse, and Claude's cloud session cannot open a
// raw Postgres connection anyway. So the restore reads the archive here and
// sends plain SQL through the Supabase Management API.
import { fstatSync, openSync, readSync } from "node:fs";
import zlib from "node:zlib";

const SECTIONS = { 1: "none", 2: "pre-data", 3: "data", 4: "post-data" };
const COMPRESSION = { 0: "none", 1: "gzip", 2: "lz4", 3: "zstd" };

export class Archive {
  constructor(path) {
    this.fd = openSync(path, "r");
    this.pos = 0;
    this.readHeader();
    this.readToc();
    this.indexDataBlocks();
  }

  // Archives written to a pipe (as Lovable's are) have no data offsets in the
  // TOC, so walk the data blocks after the TOC once and remember where each is.
  indexDataBlocks() {
    this.blockAt = new Map();
    const size = fstatSync(this.fd).size;
    while (this.pos < size) {
      const start = this.pos;
      const type = this.byte();
      const id = this.int();
      if (type === 1) {
        this.blockAt.set(id, start);
        this.skipChunks();
      } else if (type === 3) {
        // large objects: (oid, chunks)* terminated by oid 0
        for (let oid = this.int(); oid !== 0; oid = this.int()) this.skipChunks();
      } else throw new Error(`unknown data block type ${type} at ${start}`);
    }
  }
  skipChunks() {
    for (let n = this.int(); n !== 0; n = this.int()) this.pos += n;
  }

  read(n) {
    const buf = Buffer.alloc(n);
    const got = readSync(this.fd, buf, 0, n, this.pos);
    if (got !== n) throw new Error("unexpected end of archive");
    this.pos += n;
    return buf;
  }
  byte() {
    return this.read(1)[0];
  }
  int() {
    const sign = this.byte();
    const raw = this.read(this.intSize);
    let v = 0;
    for (let i = raw.length - 1; i >= 0; i--) v = v * 256 + raw[i];
    return sign ? -v : v;
  }
  str() {
    const n = this.int();
    if (n < 0) return null;
    return this.read(n).toString("utf8");
  }
  offset() {
    const state = this.byte();
    const raw = this.read(this.offSize);
    let v = 0;
    for (let i = raw.length - 1; i >= 0; i--) v = v * 256 + raw[i];
    return { state, offset: v };
  }

  readHeader() {
    if (this.read(5).toString() !== "PGDMP") throw new Error("not a pg_dump custom-format archive");
    this.vmaj = this.byte();
    this.vmin = this.byte();
    this.vrev = this.byte();
    const v = this.vmaj * 100 + this.vmin;
    this.v = v;
    if (v < 112 || v > 116) throw new Error(`unsupported archive version ${this.vmaj}.${this.vmin}`);
    this.intSize = this.byte();
    this.offSize = this.byte();
    if (this.byte() !== 1) throw new Error("only the custom format (-Fc) is supported");
    if (v >= 115) this.compression = COMPRESSION[this.byte()];
    else this.compression = this.int() === 0 ? "none" : "gzip";
    const t = Array.from({ length: 7 }, () => this.int());
    const p = (n) => String(n).padStart(2, "0");
    this.created = `${t[5] + 1900}-${p(t[4] + 1)}-${p(t[3])} ${p(t[2])}:${p(t[1])}:${p(t[0])}`;
    this.dbname = this.str();
    this.serverVersion = this.str();
    this.dumpVersion = this.str();
  }

  readToc() {
    const n = this.int();
    this.toc = [];
    for (let i = 0; i < n; i++) {
      const e = {};
      e.id = this.int();
      e.hadDumper = this.int();
      e.tableoid = this.str();
      e.oid = this.str();
      e.tag = this.str();
      e.desc = this.str();
      e.section = SECTIONS[this.int()] ?? "?";
      e.defn = this.str();
      e.drop = this.str();
      e.copy = this.str();
      e.namespace = this.str();
      e.tablespace = this.str();
      e.tableam = this.v >= 114 ? this.str() : null;
      e.relkind = this.v >= 116 ? this.int() : null;
      e.owner = this.str();
      this.str(); // obsolete WITH OIDS flag
      e.deps = [];
      for (;;) {
        const d = this.str();
        if (d === null) break;
        e.deps.push(Number(d));
      }
      const o = this.offset();
      e.dataState = o.state;
      e.dataOffset = o.offset;
      this.toc.push(e);
    }
  }

  /** Decompressed COPY text for a TABLE DATA entry. */
  data(e) {
    const at = e.dataState === 2 ? e.dataOffset : this.blockAt.get(e.id);
    if (at === undefined) return ""; // no data block written: empty table
    this.pos = at;
    const type = this.byte();
    const id = this.int();
    if (type !== 1 || id !== e.id) throw new Error(`bad data block for ${e.namespace}.${e.tag}`);
    const chunks = [];
    for (;;) {
      const n = this.int();
      if (n === 0) break;
      chunks.push(this.read(n));
    }
    const raw = Buffer.concat(chunks);
    if (this.compression === "none") return raw.toString("utf8");
    if (this.compression === "gzip") return zlib.inflateSync(raw).toString("utf8");
    if (this.compression === "zstd") {
      if (typeof zlib.zstdDecompressSync !== "function")
        throw new Error(`this backup is zstd-compressed, which needs Node 22.15 or newer (running ${process.version})`);
      return zlib.zstdDecompressSync(raw).toString("utf8");
    }
    throw new Error(`compression ${this.compression} is not supported`);
  }

  find(desc, namespace, tag) {
    return this.toc.find((e) => e.desc === desc && e.namespace === namespace && e.tag === tag);
  }
}

/** Split COPY text into rows of fields (null = SQL NULL), decoding escapes. */
export function parseCopy(text) {
  const rows = [];
  for (const line of text.split("\n")) {
    if (line === "" || line === "\\.") continue;
    rows.push(line.split("\t").map(decodeField));
  }
  return rows;
}

function decodeField(f) {
  if (f === "\\N") return null;
  if (!f.includes("\\")) return f;
  let out = "";
  for (let i = 0; i < f.length; i++) {
    const c = f[i];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = f[++i];
    switch (n) {
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "v": out += "\v"; break;
      case "x": {
        const m = /^[0-9a-fA-F]{1,2}/.exec(f.slice(i + 1));
        out += String.fromCharCode(parseInt(m[0], 16));
        i += m[0].length;
        break;
      }
      default:
        if (n >= "0" && n <= "7") {
          const m = /^[0-7]{1,3}/.exec(f.slice(i));
          out += String.fromCharCode(parseInt(m[0], 8));
          i += m[0].length - 1;
        } else out += n; // \\ and any other escaped char
    }
  }
  return out;
}

/** Column list from a TOC copy statement: COPY schema.table (a, b) FROM stdin; */
export function copyColumns(copyStmt) {
  const m = /^COPY\s+(\S+)\s+\(([^)]*)\)\s+FROM stdin;/s.exec(copyStmt);
  if (!m) throw new Error(`cannot parse copy statement: ${copyStmt}`);
  return { table: m[1], columns: m[2].split(",").map((s) => s.trim()) };
}

export function sqlLiteral(v) {
  if (v === null) return "NULL";
  return "'" + v.replace(/'/g, "''") + "'";
}
