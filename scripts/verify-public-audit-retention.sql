-- Read only. Run as the scheduling owner on the isolated scanner database.
-- A missing cron schema is a failed prerequisite. No identifiers or reports
-- are returned. Investigate overdue rows or a missed run before activation.
WITH cutoff AS (
  SELECT pg_catalog.statement_timestamp() AS t
), jobs AS (
  SELECT jobid, active AND schedule = '46 * * * *'
    AND command = 'SELECT milo_audit_maintenance.purge_expired()'
    AND database = current_database() AND username = CURRENT_USER AS correct
  FROM cron.job WHERE jobname = 'milo-public-audit-retention-v1'
), latest AS (
  SELECT runs.status, runs.end_time
  FROM cron.job_run_details runs JOIN jobs USING (jobid)
  WHERE runs.end_time IS NOT NULL
  ORDER BY runs.end_time DESC LIMIT 1
)
SELECT
  (SELECT count(*) = 1 AND bool_and(correct) FROM jobs) AS scheduled_once,
  coalesce((SELECT status='succeeded' AND end_time > t - interval '70 minutes' FROM latest), false)
    AS recent_success,
  (SELECT end_time FROM latest) AS last_finished,
  (SELECT count(*) FROM public.public_audit_cache
    WHERE (state='ready' AND expires_at <= t - interval '70 minutes')
       OR (state='processing' AND locked_until <= t - interval '70 minutes')) AS overdue_cache,
  (SELECT count(*) FROM public.public_audit_rate_events
    WHERE occurred_at <= t - interval '130 minutes') AS overdue_events,
  (SELECT count(*) FROM public.public_audit_daily_usage
    WHERE day < ((t - interval '70 minutes') AT TIME ZONE 'UTC')::date - 29) AS overdue_daily,
  (SELECT count(*) FROM pg_catalog.pg_roles r
    WHERE r.rolname IN ('anon','authenticated','service_role')
      AND (pg_catalog.has_schema_privilege(r.oid,'milo_audit_maintenance','USAGE')
        OR pg_catalog.has_function_privilege(
          r.oid,'milo_audit_maintenance.purge_expired()','EXECUTE'
        ))) AS unexpected_grants
FROM cutoff;
