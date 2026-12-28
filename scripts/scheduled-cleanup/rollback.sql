-- Remove only the tagged rehearsal function. No queue or evidence changes.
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
  IF obj_description(to_regprocedure('public.reap_identified_scheduled_publishes_v2()'), 'pg_proc')
    IS DISTINCT FROM 'milo_scheduled_cleanup_rehearsal_v2'
  THEN RAISE EXCEPTION 'scheduled_cleanup_unrecognized_function'; END IF;
END;
$check$;
DROP FUNCTION public.reap_identified_scheduled_publishes_v2() RESTRICT;
COMMIT;
