import type { SampleFile } from "./types";

/** A small shop: the orders are locked, the way around them is not. */
export const ONLINE_SHOP: SampleFile[] = [
  {
    path: "supabase/migrations/20260202080000_accounts.sql",
    sql: `create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text,
  full_name text,
  role text not null default 'customer' check (role in ('customer', 'admin')),
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Users can view own profile"
  on public.profiles for select using (auth.uid() = id);
create policy "Users can update own profile"
  on public.profiles for update using (auth.uid() = id) with check (auth.uid() = id);

create function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, new.email, new.raw_user_meta_data ->> 'full_name');
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.profiles where id = auth.uid() and role = 'admin');
$$;
`,
  },
  {
    path: "supabase/migrations/20260203080000_catalog.sql",
    sql: `create table public.products (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  description text,
  price_cents integer not null,
  image_url text,
  in_stock boolean not null default true
);

alter table public.products enable row level security;

create policy "Products are viewable by everyone"
  on public.products for select using (true);
create policy "Admins can manage products"
  on public.products for all using (public.is_admin()) with check (public.is_admin());

create table public.reviews (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  rating integer not null check (rating between 1 and 5),
  comment text
);

alter table public.reviews enable row level security;

create policy "Reviews are viewable by everyone"
  on public.reviews for select using (true);
create policy "Users can write own reviews"
  on public.reviews for insert with check (auth.uid() = user_id);
`,
  },
  {
    path: "supabase/migrations/20260210093000_orders.sql",
    sql: `create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'paid', 'shipped')),
  total_cents integer not null,
  shipping_address text not null,
  phone text,
  created_at timestamptz not null default now()
);

alter table public.orders enable row level security;

create policy "Users can view own orders"
  on public.orders for select using (auth.uid() = user_id);
create policy "Users can create own orders"
  on public.orders for insert with check (auth.uid() = user_id);
create policy "Admins can manage orders"
  on public.orders for all using (public.is_admin()) with check (public.is_admin());

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  product_id uuid not null references public.products (id),
  quantity integer not null default 1,
  price_cents integer not null
);

alter table public.order_items enable row level security;

create policy "Users can view own order items"
  on public.order_items for select using (
    exists (select 1 from public.orders o where o.id = order_id and o.user_id = auth.uid())
  );
`,
  },
  {
    path: "supabase/migrations/20260224160000_admin_dashboard.sql",
    sql: `-- One row per order for the admin dashboard
create view public.order_overview as
select o.id, o.created_at, o.status, o.total_cents, o.shipping_address, o.phone, p.full_name, p.email
from public.orders o
join public.profiles p on p.id = o.user_id;

create table public.newsletter_subscribers (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  created_at timestamptz not null default now()
);

alter table public.newsletter_subscribers enable row level security;

create policy "Anyone can subscribe"
  on public.newsletter_subscribers for insert to anon, authenticated with check (true);
`,
  },
];
