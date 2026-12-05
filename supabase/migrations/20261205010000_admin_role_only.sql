-- Admin-only reads for private tables.
-- Lovable's rules let ANY signed-in account read every lead, assessment and
-- contact enquiry. On our own project only accounts listed in user_roles as
-- 'admin' can. Safe to rerun (the restore script reapplies it after a restore).

do $$ begin
  create type public.app_role as enum ('admin');
exception when duplicate_object then null; end $$;

create table if not exists public.user_roles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  role public.app_role not null,
  unique (user_id, role)
);
alter table public.user_roles enable row level security;

create or replace function public.has_role(_user_id uuid, _role public.app_role)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (select 1 from public.user_roles where user_id = _user_id and role = _role)
$$;

drop policy if exists "Users read own roles" on public.user_roles;
create policy "Users read own roles" on public.user_roles
  for select to authenticated using (user_id = auth.uid());

drop policy if exists "Authenticated users can read leads" on public.leads;
drop policy if exists "Admins read leads" on public.leads;
create policy "Admins read leads" on public.leads
  for select to authenticated using (public.has_role(auth.uid(), 'admin'));

drop policy if exists "Authenticated users can read assessments" on public.assessments;
drop policy if exists "Admins read assessments" on public.assessments;
create policy "Admins read assessments" on public.assessments
  for select to authenticated using (public.has_role(auth.uid(), 'admin'));

drop policy if exists "Authenticated users can read submissions" on public.contact_submissions;
drop policy if exists "Admins read submissions" on public.contact_submissions;
create policy "Admins read submissions" on public.contact_submissions
  for select to authenticated using (public.has_role(auth.uid(), 'admin'));

drop policy if exists "Admins read analytics events" on public.analytics_events;
create policy "Admins read analytics events" on public.analytics_events
  for select to authenticated using (public.has_role(auth.uid(), 'admin'));
