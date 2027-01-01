-- The SMS company now makes and checks the code. We keep its reference number, and our own limits.
alter table public.phone_codes add column provider_ref text;

-- Uses up one try and returns the reference to check. Counting first means tries can't be raced.
create function public.begin_check(p_phone text) returns jsonb
language plpgsql set search_path = ''
as $$
declare c public.phone_codes;
begin
  select * into c from public.phone_codes where phone = p_phone order by created_at desc, id desc limit 1 for update;
  if not found or c.provider_ref is null or c.verified_at is not null or c.expires_at < now() then
    return jsonb_build_object('status', 'expired');
  end if;
  if c.tries >= 5 then return jsonb_build_object('status', 'too_many_tries'); end if;
  update public.phone_codes set tries = tries + 1 where id = c.id;
  return jsonb_build_object('status', 'ok', 'id', c.id, 'ref', c.provider_ref, 'left', 4 - c.tries);
end $$;

-- Call only after the SMS company says the code is right. Gives the page its pass, once.
create function public.finish_check(p_id bigint) returns uuid
language sql set search_path = ''
as $$
  update public.phone_codes set verified_at = now(), pass = gen_random_uuid()
  where id = p_id and verified_at is null returning pass
$$;

revoke execute on function public.begin_check(text), public.finish_check(bigint) from public, anon, authenticated;
grant execute on function public.begin_check(text), public.finish_check(bigint) to service_role;
