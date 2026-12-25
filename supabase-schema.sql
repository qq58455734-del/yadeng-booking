-- 雅登髮型工作室 線上預約：Supabase 建表 SQL
-- 使用方法：Supabase 專案 → 左邊 SQL Editor → 貼上整份 → 按 Run

create extension if not exists pgcrypto;

-- 服務項目（分類 + 項目，價格留空 = 不顯示）
create table if not exists public.services (
  id uuid primary key default gen_random_uuid(),
  category text not null,
  name text not null,
  duration_min int not null check (duration_min > 0),
  price int,
  sort int not null default 0,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- 預約
create table if not exists public.bookings (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,
  service_id uuid references public.services(id) on delete set null,
  service_name text not null,
  category text,
  date date not null,
  start_time text not null,
  duration_min int not null,
  name text not null,
  phone text not null,
  nickname text,
  status text not null default 'booked'
    check (status in ('booked','done','no_show','cancelled')),
  created_at timestamptz not null default now()
);
create index if not exists bookings_date_idx on public.bookings(date, status);

-- 店休 / 擋下時段（start_time、end_time 都空 = 整天店休）
create table if not exists public.blocks (
  id uuid primary key default gen_random_uuid(),
  date date not null,
  start_time text,
  end_time text,
  reason text,
  created_at timestamptz not null default now()
);
create index if not exists blocks_date_idx on public.blocks(date);

-- 開啟 RLS 且不給公開政策：只有後端 service key 能讀寫，客人看不到資料庫
alter table public.services enable row level security;
alter table public.bookings enable row level security;
alter table public.blocks enable row level security;

-- 預設服務（時間可在店家管理修改，價格留空不顯示）
insert into public.services (category, name, duration_min, price, sort) values
  ('剪髮',   '剪髮',   60,  null, 1),
  ('洗髮',   '洗髮',   30,  null, 2),
  ('洗+剪',  '洗+剪',  60,  null, 3),
  ('染頭髮', '染頭髮', 120, null, 4),
  ('燙髮',   '燙髮',   180, null, 5),
  ('護髮',   '護髮',   90,  null, 6)
on conflict do nothing;
