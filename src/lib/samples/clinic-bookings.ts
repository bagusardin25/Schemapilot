import type { SampleFile } from "./types";

/** A booking app for a clinic: careful at first, then two tables added in a hurry. */
export const CLINIC_BOOKINGS: SampleFile[] = [
  {
    path: "supabase/migrations/20260312090000_init.sql",
    sql: `create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  full_name text,
  phone text,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Users can view own profile"
  on public.profiles for select using (auth.uid() = id);
create policy "Users can update own profile"
  on public.profiles for update using (auth.uid() = id);

create function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, full_name)
  values (new.id, new.raw_user_meta_data ->> 'full_name');
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create table public.doctors (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  specialty text not null,
  bio text,
  photo_url text
);

alter table public.doctors enable row level security;

create policy "Doctors are viewable by everyone"
  on public.doctors for select using (true);
`,
  },
  {
    path: "supabase/migrations/20260319101500_appointments.sql",
    sql: `create table public.appointments (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references auth.users (id) on delete cascade,
  doctor_id uuid not null references public.doctors (id),
  starts_at timestamptz not null,
  status text not null default 'booked' check (status in ('booked', 'done', 'cancelled')),
  reason text
);

alter table public.appointments enable row level security;

create policy "Patients can view own appointments"
  on public.appointments for select using (auth.uid() = patient_id);
create policy "Patients can book appointments"
  on public.appointments for insert with check (auth.uid() = patient_id);
create policy "Patients can change own appointments"
  on public.appointments for update using (auth.uid() = patient_id);
`,
  },
  {
    path: "supabase/migrations/20260405120000_medical_records.sql",
    sql: `-- Doctors write the outcome of a visit here
create table public.medical_records (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references auth.users (id) on delete cascade,
  appointment_id uuid references public.appointments (id),
  diagnosis text not null,
  prescription text,
  allergies text,
  created_at timestamptz not null default now()
);

create index medical_records_patient_idx on public.medical_records (patient_id);
`,
  },
  {
    path: "supabase/migrations/20260418083000_payments.sql",
    sql: `create table public.payments (
  id uuid primary key default gen_random_uuid(),
  patient_id uuid not null references auth.users (id) on delete cascade,
  appointment_id uuid references public.appointments (id),
  amount_cents integer not null,
  card_last4 text,
  status text not null default 'pending' check (status in ('pending', 'paid', 'refunded')),
  created_at timestamptz not null default now()
);

alter table public.payments enable row level security;

create policy "Patients can view own payments"
  on public.payments for select using (auth.uid() = patient_id);
create policy "Service role can manage payments"
  on public.payments for all using (true) with check (true);
`,
  },
];
