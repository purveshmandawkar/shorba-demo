-- When the number was proved by OTP. Empty for everyone who joined before OTP existed.
alter table public.customers add column phone_verified_at timestamptz;

create table public.phone_codes (
  id          bigint generated always as identity primary key,
  phone       text not null check (phone ~ '^\+91[6-9][0-9]{9}$'),
  code_hash   bytea not null,                 -- never the code itself
  tries       smallint not null default 0,
  pass        uuid,                           -- given to the page after a right code
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '10 minutes',
  verified_at timestamptz
);
create index phone_codes_phone_idx on public.phone_codes (phone, created_at desc);
create index phone_codes_created_idx on public.phone_codes (created_at);
comment on table public.phone_codes is 'One-time codes. Rows are deleted after a day.';

alter table public.phone_codes enable row level security;
revoke all on public.phone_codes from anon, authenticated;
grant select, insert, update, delete on public.phone_codes to service_role;

create function public.hash_code(p_phone text, p_code text) returns bytea
language sql immutable set search_path = ''
as $$ select sha256(convert_to(p_phone || ':' || p_code, 'UTF8')) $$;

-- Saves a new code if this number is allowed one. Returns ok + id, or why not.
create function public.issue_code(p_phone text, p_code text) returns jsonb
language plpgsql set search_path = ''
as $$
declare new_id bigint;
begin
  perform pg_advisory_xact_lock(74291);       -- one at a time, so the limits can't be raced
  delete from public.phone_codes where created_at < now() - interval '1 day';
  if exists (select 1 from public.customers where phone = p_phone) then
    return jsonb_build_object('status', 'already_joined');
  end if;
  if exists (select 1 from public.phone_codes where phone = p_phone and created_at > now() - interval '1 minute') then
    return jsonb_build_object('status', 'wait');
  end if;
  if (select count(*) from public.phone_codes where phone = p_phone and created_at > now() - interval '1 hour') >= 3 then
    return jsonb_build_object('status', 'too_many_codes');
  end if;
  if (select count(*) from public.phone_codes) >= 100 then
    return jsonb_build_object('status', 'busy');
  end if;
  insert into public.phone_codes (phone, code_hash) values (p_phone, public.hash_code(p_phone, p_code)) returning id into new_id;
  return jsonb_build_object('status', 'ok', 'id', new_id);
end $$;

-- Checks the newest code for a number. Five tries, ten minutes.
create function public.check_code(p_phone text, p_code text) returns jsonb
language plpgsql set search_path = ''
as $$
declare c public.phone_codes;
begin
  select * into c from public.phone_codes where phone = p_phone order by created_at desc, id desc limit 1 for update;
  if not found or c.expires_at < now() then return jsonb_build_object('status', 'expired'); end if;
  if c.tries >= 5 then return jsonb_build_object('status', 'too_many_tries'); end if;
  if c.code_hash <> public.hash_code(p_phone, p_code) then
    update public.phone_codes set tries = tries + 1 where id = c.id;
    if c.tries + 1 >= 5 then return jsonb_build_object('status', 'too_many_tries'); end if;
    return jsonb_build_object('status', 'wrong', 'left', 4 - c.tries);
  end if;
  update public.phone_codes set verified_at = coalesce(verified_at, now()), pass = coalesce(pass, gen_random_uuid())
    where id = c.id returning * into c;
  return jsonb_build_object('status', 'ok', 'pass', c.pass);
end $$;

-- Is this pass real, for this number, and from the last 30 minutes? Returns when it was verified.
create function public.check_pass(p_phone text, p_pass uuid) returns timestamptz
language sql stable set search_path = ''
as $$
  select verified_at from public.phone_codes
  where phone = p_phone and pass = p_pass and verified_at > now() - interval '30 minutes'
$$;

revoke execute on function public.hash_code(text, text), public.issue_code(text, text), public.check_code(text, text), public.check_pass(text, uuid) from public, anon, authenticated;
grant execute on function public.hash_code(text, text), public.issue_code(text, text), public.check_code(text, text), public.check_pass(text, uuid) to service_role;
