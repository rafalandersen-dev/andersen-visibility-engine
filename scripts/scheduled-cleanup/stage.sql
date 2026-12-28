-- Disposable rehearsal only. No queue rows are touched during installation.
BEGIN;
SET LOCAL lock_timeout = '750ms';
SET LOCAL search_path = '';
DO $check$
BEGIN
  IF to_regclass('pg_temp.milo_scheduled_cleanup_rehearsal') IS NULL
    OR inet_server_addr() IS NOT NULL
    OR NOT (version() LIKE '%PGlite%' OR
      (current_setting('listen_addresses') = '' AND
       current_setting('data_directory') ~ '^/tmp/milo-[A-Za-z0-9._-]+/data$'))
  THEN RAISE EXCEPTION 'scheduled_cleanup_isolation_required'; END IF;
  IF to_regprocedure('public.reap_stale_scheduled_publishes(interval)') IS NULL
    OR to_regclass('public.scheduled_publishes') IS NULL
  THEN RAISE EXCEPTION 'scheduled_cleanup_missing_queue'; END IF;
  IF EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace='public'::regnamespace
    AND proname='reap_identified_scheduled_publishes_v2')
  THEN RAISE EXCEPTION 'scheduled_cleanup_name_in_use'; END IF;
END;
$check$;

-- Same status, strict transaction-clock deadline and message as the original.
-- Return the identity from the update itself, never a later lookup by asset.
CREATE FUNCTION public.reap_identified_scheduled_publishes_v2()
RETURNS TABLE(
  id uuid, user_id uuid, project_id text, asset_id text,
  publish_at timestamptz, claimed_at timestamptz, last_error text
)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $reap$
  UPDATE public.scheduled_publishes AS q
     SET status = 'failed',
         last_error = 'Publishing was interrupted and the outcome is unknown. Check whether the post went live before scheduling it again.',
         updated_at = now()
   WHERE q.status = 'publishing' AND q.claimed_at < now() - interval '15 minutes'
  RETURNING q.id, q.user_id, q.project_id, q.asset_id, q.publish_at, q.claimed_at, q.last_error;
$reap$;
REVOKE ALL ON FUNCTION public.reap_identified_scheduled_publishes_v2()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reap_identified_scheduled_publishes_v2() TO service_role;
COMMENT ON FUNCTION public.reap_identified_scheduled_publishes_v2() IS 'milo_scheduled_cleanup_rehearsal_v2';

-- Fail the transaction on unexpected default or inherited grants.
DO $access$
DECLARE endpoint oid := 'public.reap_identified_scheduled_publishes_v2()'::regprocedure;
BEGIN
  IF has_function_privilege('anon',endpoint,'EXECUTE')
    OR has_function_privilege('authenticated',endpoint,'EXECUTE')
    OR NOT has_function_privilege('service_role',endpoint,'EXECUTE')
    OR EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a
       WHERE p.oid=endpoint AND a.grantee NOT IN (p.proowner,'service_role'::regrole))
  THEN RAISE EXCEPTION 'scheduled_cleanup_unexpected_grants'; END IF;
END;
$access$;
COMMIT;
