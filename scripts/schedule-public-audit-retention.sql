-- Run only on the approved isolated scanner database after a recoverable
-- backup, retention tests and pg_cron activation. Execute as the migration
-- owner. No job under another owner or with conflicting settings is replaced.
DO $schedule$
DECLARE
  job_name CONSTANT text := 'milo-public-audit-retention-v1';
  cadence CONSTANT text := '46 * * * *';
  job_sql CONSTANT text := 'SELECT milo_audit_maintenance.purge_expired()';
  expected_count integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_cron') THEN
    RAISE EXCEPTION 'pg_cron is required on the isolated scanner database';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_proc p
    WHERE p.oid = 'milo_audit_maintenance.purge_expired()'::regprocedure
      AND p.proowner = CURRENT_USER::regrole AND NOT p.prosecdef
  ) OR 3 <> (
    SELECT count(*) FROM pg_catalog.pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relname IN ('public_audit_cache', 'public_audit_rate_events', 'public_audit_daily_usage')
      AND c.relowner = CURRENT_USER::regrole AND c.relrowsecurity
  ) THEN
    RAISE EXCEPTION 'Check scanner ownership, row security and purge function';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(job_name, 0));
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = job_name) THEN
    PERFORM cron.schedule(job_name, cadence, job_sql);
  END IF;

  SELECT count(*) INTO expected_count FROM cron.job
    WHERE jobname = job_name AND username = CURRENT_USER AND database = current_database()
      AND command = job_sql AND schedule = cadence AND active;
  IF expected_count <> 1 OR (SELECT count(*) FROM cron.job WHERE jobname = job_name) <> 1 THEN
    RAISE EXCEPTION 'Conflicting, missing or disabled scanner job. Check the existing job before retrying';
  END IF;
END;
$schedule$;
