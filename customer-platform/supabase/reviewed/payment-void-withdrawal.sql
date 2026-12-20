-- 지급 취소 요청 철회 증분 검토안. 아직 실행하지 않은 초안이다.
-- 개발 DB에 검토와 적용을 마친 뒤에만 server/integration/runtime.ts의 voidWithdrawalEnabled를 켠다.
-- 적용 시점에 runtime.ts의 함수 본문 해시(closureValidatorHash 등)를 이 파일 기준으로 갱신해야 한다.
-- durable-store.sql과 settlement-closure.sql 적용 상태에서 이 파일을 단독 실행한다. 기존 지급 데이터는 읽기만 한다.
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

do $preflight$
declare
  previous_source text;
begin
  select p.prosrc into previous_source from pg_catalog.pg_proc p
  where p.oid=pg_catalog.to_regprocedure('customer_private.travel_transition(jsonb,jsonb,text,jsonb,uuid)')
    and p.proowner='customer_writer'::regrole and not p.prosecdef;
  if pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(previous_source,'UTF8')),'hex')
      is distinct from '45b0005f5d0d429f1e8a8621f94bbdcfb0eeb0e5d006d450de8b494754c79e65' then
    raise exception 'settlement_closure_transition_version_mismatch';
  end if;
  execute pg_catalog.format(
    'create function customer_private.travel_transition_before_void_withdrawal(p_old jsonb,p_new jsonb,p_action text,p_scope jsonb,p_actor uuid) returns void language plpgsql set search_path='''' as %L',
    previous_source);
end $preflight$;

alter function customer_private.travel_transition_before_void_withdrawal(jsonb,jsonb,text,jsonb,uuid) owner to customer_writer;
revoke all on function customer_private.travel_transition_before_void_withdrawal(jsonb,jsonb,text,jsonb,uuid)
  from public,anon,authenticated,customer_app,customer_auth_runtime;

do $check_acl$
begin
  if exists (select 1 from pg_catalog.pg_proc p
    cross join lateral pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
    where p.oid='customer_private.travel_transition_before_void_withdrawal(jsonb,jsonb,text,jsonb,uuid)'::regprocedure
      and a.grantee<>p.proowner) then
    raise exception 'void_withdrawal_transition_helper_acl_invalid';
  end if;
end $check_acl$;

-- OID, 소유권, 접근 권한을 보존해 travel_save와 channel_save가 같은 검사를 사용한다.
create or replace function customer_private.travel_transition(p_old jsonb,p_new jsonb,p_action text,p_scope jsonb,p_actor uuid)
returns void language plpgsql security invoker set search_path='' as $$
declare
  history jsonb:=p_new->'audits'->-1;
  action text:=history->>'action';
  ol jsonb:=p_old->'ledger';
  nl jsonb:=p_new->'ledger';
  projected jsonb:=p_new;
  previous jsonb;
  changed jsonb;
  actor_member text;
  n integer:=0;
begin
  if p_action is distinct from 'ledger' or action is distinct from 'payment.withdrawVoid' then
    perform customer_private.travel_transition_before_void_withdrawal(p_old,p_new,p_action,p_scope,p_actor);
    return;
  end if;

  if pg_catalog.jsonb_typeof(ol) is distinct from 'object' or pg_catalog.jsonb_typeof(nl) is distinct from 'object'
    or pg_catalog.jsonb_typeof(ol->'payments') is distinct from 'array'
    or pg_catalog.jsonb_typeof(nl->'payments') is distinct from 'array' then
    raise exception using errcode='P0422',message='payment_ledger_invalid';
  end if;
  -- 기존 함수가 역할, 멤버, revision, 감사 이력을 검증한다. 지급 변경은 아래에서 직접 검증하므로
  -- 기존 검증에는 지급 변경이 없는 일정 순서 변경으로 전달하고 실제 저장할 감사 행은 유지한다.
  projected:=pg_catalog.jsonb_set(projected,'{audits,-1,action}','"schedule.reorder"');
  projected:=pg_catalog.jsonb_set(projected,'{ledger,payments}',ol->'payments');
  perform customer_private.travel_transition_before_void_withdrawal(p_old,projected,p_action,p_scope,p_actor);

  if (ol-'payments') is distinct from (nl-'payments') then
    raise exception using errcode='P0403',message='payment_boundary';
  end if;
  if exists(select 1 from pg_catalog.jsonb_array_elements(coalesce(ol->'snapshots','[]'::jsonb)) s
    where s->'date'='null'::jsonb and s->'reopenedAt'='null'::jsonb and s?'closedAt') then
    raise exception using errcode='P0422',message='settlement_locked';
  end if;
  actor_member:=history->>'memberId';
  if actor_member is null then raise exception using errcode='P0422',message='audit_invalid'; end if;
  if pg_catalog.jsonb_array_length(nl->'payments') is distinct from pg_catalog.jsonb_array_length(ol->'payments') then
    raise exception using errcode='P0422',message='payment_change_count';
  end if;
  for changed in select x from pg_catalog.jsonb_array_elements(nl->'payments') x loop
    select x into previous from pg_catalog.jsonb_array_elements(ol->'payments') x where x->>'id'=changed->>'id';
    if previous is null then raise exception using errcode='P0403',message='payment_withdraw_void_forbidden'; end if;
    if previous is distinct from changed then
      n:=n+1;
      if previous->>'status' is distinct from 'void_requested'
        or previous->>'voidRequestedByMemberId' is distinct from actor_member
        or changed->>'status' is distinct from 'confirmed'
        or changed->'voidRequestedByMemberId' is distinct from 'null'::jsonb
        or changed->'voidRequestedAt' is distinct from 'null'::jsonb
        or (changed->>'revision')::bigint is distinct from (history->>'revision')::bigint
        or (previous-array['revision','status','voidRequestedByMemberId','voidRequestedAt'])
          is distinct from (changed-array['revision','status','voidRequestedByMemberId','voidRequestedAt']) then
        raise exception using errcode='P0403',message='payment_withdraw_void_forbidden';
      end if;
    end if;
  end loop;
  if n is distinct from 1 then raise exception using errcode='P0422',message='payment_change_count'; end if;
end $$;

commit;
