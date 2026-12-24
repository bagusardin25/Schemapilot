import type { SampleFile } from "./types";

/** Invoicing for teams: every company in one database, kept apart only by the rules. */
export const TEAM_INVOICES: SampleFile[] = [
  {
    path: "supabase/migrations/20260506070000_teams.sql",
    sql: `create table public.organizations (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  created_by uuid not null references auth.users (id),
  created_at timestamptz not null default now()
);

create table public.organization_members (
  organization_id uuid not null references public.organizations (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('member', 'owner')),
  primary key (organization_id, user_id)
);

create function public.is_member(org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.organization_members where organization_id = org and user_id = auth.uid()
  );
$$;

alter table public.organizations enable row level security;
alter table public.organization_members enable row level security;

create policy "Members can view their organization"
  on public.organizations for select using (public.is_member(id) or created_by = auth.uid());
create policy "Users can create organizations"
  on public.organizations for insert with check (created_by = auth.uid());
create policy "Members can view the member list"
  on public.organization_members for select using (public.is_member(organization_id));
create policy "Users can join organizations"
  on public.organization_members for insert with check (user_id = auth.uid());
`,
  },
  {
    path: "supabase/migrations/20260507070000_invoices.sql",
    sql: `create table public.clients (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  company_name text not null,
  email text,
  phone text,
  tax_id text
);

create table public.invoices (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  client_id uuid not null references public.clients (id),
  number text not null,
  amount_cents integer not null,
  status text not null default 'draft' check (status in ('draft', 'sent', 'paid')),
  due_date date
);

alter table public.clients enable row level security;
alter table public.invoices enable row level security;

create policy "Members can manage invoices"
  on public.invoices for all
  using (public.is_member(organization_id)) with check (public.is_member(organization_id));
create policy "Authenticated users can view clients"
  on public.clients for select using (auth.role() = 'authenticated');
create policy "Members can manage clients"
  on public.clients for all
  using (public.is_member(organization_id)) with check (public.is_member(organization_id));
`,
  },
  {
    path: "supabase/migrations/20260520113000_bank_accounts.sql",
    sql: `-- Shown on the invoice so clients know where to pay
create table public.bank_accounts (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  bank_name text not null,
  iban text not null,
  account_holder text not null
);

create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  label text not null,
  secret_key text not null
);

alter table public.api_keys enable row level security;

create policy "Enable all for authenticated users"
  on public.api_keys for all to authenticated using (true) with check (true);
create policy "Members can view api keys"
  on public.api_keys for select using (public.is_member(organization_id));
`,
  },
];
