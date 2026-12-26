import type { SampleFile } from "./types";

/** An AI image app that sells credits: every table is locked, the functions on top of them are not. */
export const IMAGE_STUDIO: SampleFile[] = [
  {
    path: "supabase/migrations/20260604080000_accounts.sql",
    sql: `create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text,
  credits integer not null default 5 check (credits >= 0),
  created_at timestamptz not null default now()
);

create table public.images (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  prompt text not null,
  image_url text,
  created_at timestamptz not null default now()
);

create table public.purchases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  amount_cents integer not null,
  status text not null default 'paid' check (status in ('paid', 'refunded')),
  billing_address text,
  card_last4 text,
  created_at timestamptz not null default now()
);

create function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name) values (new.id, new.raw_user_meta_data ->> 'full_name');
  return new;
end;
$$;
create trigger on_auth_user_created
  after insert on auth.users for each row execute function public.handle_new_user();

alter table public.profiles enable row level security;
alter table public.images enable row level security;
alter table public.purchases enable row level security;

create policy "People can view their own profile"
  on public.profiles for select using (auth.uid() = id);
create policy "People can manage their own images"
  on public.images for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "People can view their own purchases"
  on public.purchases for select using (auth.uid() = user_id);
`,
  },
  {
    path: "supabase/migrations/20260611093000_credits.sql",
    sql: `-- Called by the payment webhook after a purchase
create function public.add_credits(p_user_id uuid, p_amount integer)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_credits integer;
begin
  update public.profiles set credits = credits + p_amount where id = p_user_id returning credits into v_credits;
  return v_credits;
end;
$$;

-- One credit per image
create function public.spend_credit()
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_credits integer;
begin
  update public.profiles set credits = credits - 1 where id = auth.uid() and credits > 0 returning credits into v_credits;
  if v_credits is null then
    raise exception 'No credits left';
  end if;
  return v_credits;
end;
$$;
`,
  },
  {
    path: "supabase/migrations/20260625141500_billing.sql",
    sql: `-- The billing page loads everything in one call
create function public.get_billing(p_user_id uuid)
returns setof public.purchases language sql stable security definer set search_path = public as $$
  select * from public.purchases where user_id = p_user_id order by created_at desc;
$$;

create function public.refund_purchase(p_purchase_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_owner uuid;
begin
  select user_id into v_owner from public.purchases where id = p_purchase_id;
  if v_owner <> auth.uid() then
    raise exception 'This is not your purchase' using errcode = '42501';
  end if;
  update public.purchases set status = 'refunded' where id = p_purchase_id;
end;
$$;
`,
  },
];
