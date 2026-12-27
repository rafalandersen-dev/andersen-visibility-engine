-- Only on an empty isolated test database, as the migration owner.
-- Synthetic fixtures and both cleanup passes are rolled back together.
BEGIN;
SET LOCAL lock_timeout = '2s';
LOCK TABLE public.public_audit_cache, public.public_audit_rate_events,
  public.public_audit_daily_usage IN EXCLUSIVE MODE NOWAIT;
DO $test$
DECLARE
  t CONSTANT timestamptz := clock_timestamp();
  today CONSTANT date := (t AT TIME ZONE 'UTC')::date;
  role_name text;
  k CONSTANT text := repeat('a',64);
  fresh CONSTANT text := repeat('b',64);
  stale CONSTANT text := repeat('c',64);
  active_key CONSTANT text := repeat('d',64);
BEGIN
  IF EXISTS (SELECT FROM public.public_audit_cache)
    OR EXISTS (SELECT FROM public.public_audit_rate_events)
    OR EXISTS (SELECT FROM public.public_audit_daily_usage) THEN
    RAISE EXCEPTION 'Use an empty isolated test database';
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF has_schema_privilege(role_name, 'milo_audit_maintenance', 'USAGE')
       OR has_function_privilege(role_name, 'milo_audit_maintenance.purge_expired()', 'EXECUTE') THEN
      RAISE EXCEPTION 'Unexpected maintenance grant for %', role_name;
    END IF;
  END LOOP;
  INSERT INTO public.public_audit_cache(cache_key,state,result,expires_at,locked_until,updated_at)
  VALUES
    (k,'ready','{}',t,NULL,t-interval '24 hours'),
    (fresh,'ready','{"test":1}',t+interval '1 hour',NULL,t-interval '23 hours'),
    (stale,'processing',NULL,NULL,t,t-interval '90 seconds'),
    (active_key,'processing',NULL,NULL,t+interval '90 seconds',t);
  INSERT INTO public.public_audit_rate_events(client_key,occurred_at) VALUES
    (k,t-interval '1 hour'), (k,t-interval '1 minute');
  INSERT INTO public.public_audit_daily_usage(day,used,fetches) VALUES
    (today-30,1,1),(today-29,3,4),(today,50,50);
  IF public.get_public_audit_cache(k,t) IS NOT NULL THEN
    RAISE EXCEPTION 'Expired report still readable';
  END IF;
  BEGIN
    PERFORM public.complete_public_audit_cache(active_key, '{}', 86401, t);
    RAISE EXCEPTION 'Overlong cache lifetime accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  PERFORM milo_audit_maintenance.purge_expired();
  PERFORM milo_audit_maintenance.purge_expired();
  IF (SELECT count(*) FROM public.public_audit_cache) <> 2
    OR public.get_public_audit_cache(fresh,t) IS DISTINCT FROM '{"test":1}'::jsonb
    OR NOT EXISTS (SELECT FROM public.public_audit_cache WHERE cache_key=active_key AND state='processing')
    OR (SELECT count(*) FROM public.public_audit_rate_events) <> 1
    OR NOT EXISTS (SELECT FROM public.public_audit_rate_events WHERE client_key=k AND occurred_at=t-interval '1 minute')
    OR (SELECT count(*) FROM public.public_audit_daily_usage) <> 2
    OR NOT EXISTS (SELECT FROM public.public_audit_daily_usage WHERE day=today-29 AND used=3 AND fetches=4)
    OR NOT EXISTS (SELECT FROM public.public_audit_daily_usage WHERE day=today AND used=50 AND fetches=50) THEN
    RAISE EXCEPTION 'Incorrect cleanup or altered live counter';
  END IF;
  PERFORM public.complete_public_audit_cache(stale, '{}', 86400, t-interval '90 seconds');
  PERFORM public.complete_public_audit_cache(active_key, '{"ok":true}', 86400, t);
  IF EXISTS (SELECT FROM public.public_audit_cache WHERE cache_key=stale)
    OR public.get_public_audit_cache(active_key,t) IS DISTINCT FROM '{"ok":true}'::jsonb THEN
    RAISE EXCEPTION 'Lease ownership failed after cleanup';
  END IF;
END;
$test$;
ROLLBACK;
