-- Baseline: Lovable's five migrations (Dec 2025 - May 2026) squashed into one.
-- Applied once to a fresh project; later migrations must be safe to rerun.

-- from 20251222112910_cb6b8699-91b7-47db-bf76-ed5880985d13.sql
-- Create contact_submissions table
CREATE TABLE public.contact_submissions (
  id UUID NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  company TEXT,
  message TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()
);

-- Enable Row Level Security
ALTER TABLE public.contact_submissions ENABLE ROW LEVEL SECURITY;

-- Allow anyone to insert (public contact form)
CREATE POLICY "Anyone can submit contact form"
ON public.contact_submissions
FOR INSERT
WITH CHECK (true);

-- Only allow reading via service role (admin only)
CREATE POLICY "Service role can read submissions"
ON public.contact_submissions
FOR SELECT
USING (false);

-- from 20260308070241_caaad0e3-c3cb-443b-bb28-b655914f5192.sql
CREATE TABLE public.leads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  email text NOT NULL,
  organisation text NOT NULL,
  role text,
  industry text,
  company_size text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id uuid REFERENCES public.leads(id) ON DELETE CASCADE NOT NULL,
  status text NOT NULL DEFAULT 'in_progress',
  started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  total_score integer,
  maturity_level text,
  dimension_scores jsonb,
  answers jsonb
);

ALTER TABLE public.leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assessments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can submit lead" ON public.leads FOR INSERT WITH CHECK (true);
CREATE POLICY "Anyone can create assessment" ON public.assessments FOR INSERT WITH CHECK (true);
CREATE POLICY "Service role reads leads" ON public.leads FOR SELECT USING (false);
CREATE POLICY "Service role reads assessments" ON public.assessments FOR SELECT USING (false);

-- from 20260308070345_b82dd405-53b6-46f9-97ad-debc7129dcd1.sql
DROP POLICY "Service role reads leads" ON public.leads;
DROP POLICY "Service role reads assessments" ON public.assessments;

-- Allow selecting the row just inserted (needed for .select().single() after insert)
CREATE POLICY "Temporary select for insert return" ON public.leads FOR SELECT USING (true);
CREATE POLICY "Temporary select for insert return" ON public.assessments FOR SELECT USING (true);

-- from 20260308084416_b2e49ab3-6ee5-4e7c-928b-c45158d97f5c.sql
CREATE TABLE public.analytics_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assessment_id uuid,
  event_name text NOT NULL,
  properties jsonb DEFAULT '{}'::jsonb,
  created_at timestamptz DEFAULT now()
);

ALTER TABLE public.analytics_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Anyone can insert analytics events"
  ON public.analytics_events FOR INSERT
  WITH CHECK (true);

CREATE POLICY "No public reads"
  ON public.analytics_events FOR SELECT
  USING (false);

-- from 20260514095918_dddfee52-4270-4f9f-9ae6-274d83641206.sql
-- Lock down public read access on lead PII and assessment data.
-- Inserts now go through the submit-diagnostic edge function (service role),
-- and shared results are served via the get-assessment edge function (service role).

DROP POLICY IF EXISTS "Temporary select for insert return" ON public.leads;
DROP POLICY IF EXISTS "Anyone can submit lead" ON public.leads;
DROP POLICY IF EXISTS "Authenticated users can read leads" ON public.leads;

CREATE POLICY "Authenticated users can read leads"
  ON public.leads FOR SELECT
  TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Temporary select for insert return" ON public.assessments;
DROP POLICY IF EXISTS "Anyone can create assessment" ON public.assessments;
DROP POLICY IF EXISTS "Authenticated users can read assessments" ON public.assessments;

CREATE POLICY "Authenticated users can read assessments"
  ON public.assessments FOR SELECT
  TO authenticated
  USING (true);

-- Fix the broken contact_submissions SELECT policy that blocks even service role
-- through PostgREST. Scope it explicitly to authenticated admin users; service role
-- bypasses RLS entirely.
DROP POLICY IF EXISTS "Service role can read submissions" ON public.contact_submissions;

CREATE POLICY "Authenticated users can read submissions"
  ON public.contact_submissions FOR SELECT
  TO authenticated
  USING (true);

