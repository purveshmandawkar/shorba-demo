create table public.customers (
  id           bigint generated always as identity primary key,
  name         text not null check (char_length(name) between 2 and 60),
  phone        text not null unique check (phone ~ '^\+91[6-9][0-9]{9}$'),
  birth_day    smallint not null check (birth_day >= 1),
  birth_month  smallint not null check (birth_month between 1 and 12),
  consent      boolean not null,
  consent_at   timestamptz,
  coupon_code  text not null unique,
  created_at   timestamptz not null default now(),
  constraint real_birth_date check (
    birth_day <= case
      when birth_month = 2 then 29
      when birth_month in (4, 6, 9, 11) then 30
      else 31
    end
  ),
  constraint consent_has_time check (not consent or consent_at is not null)
);

comment on table public.customers is 'People who joined through the QR form. Written only by the signup function.';

-- Lock: no policies means the public website key can neither read nor write.
alter table public.customers enable row level security;
revoke all on public.customers from anon, authenticated;
grant select, insert, update, delete on public.customers to service_role;
