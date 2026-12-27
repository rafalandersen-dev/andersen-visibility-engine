-- Scanner database only, after the lease migration. This does not schedule
-- deletion. The operator separately activates scripts/schedule-public-audit-retention.sql.
DO $guard$
BEGIN
  IF pg_catalog.to_regnamespace('milo_audit_maintenance') IS NULL THEN
    CREATE SCHEMA milo_audit_maintenance;
    COMMENT ON SCHEMA milo_audit_maintenance IS 'Milo public audit retention v1';
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_namespace n
    WHERE n.nspname = 'milo_audit_maintenance'
      AND n.nspowner = CURRENT_USER::regrole
      AND pg_catalog.obj_description(n.oid, 'pg_namespace') = 'Milo public audit retention v1'
  ) THEN
    RAISE EXCEPTION 'Unexpected maintenance schema or owner';
  END IF;

  -- Reject overlong writes even if a future caller passes a different TTL.
  -- An unexpected existing report must be reviewed, never silently truncated.
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.public_audit_cache'::regclass
      AND conname = 'public_audit_report_ttl_24h'
  ) THEN
    ALTER TABLE public.public_audit_cache
      ADD CONSTRAINT public_audit_report_ttl_24h CHECK (
        state <> 'ready' OR expires_at <= updated_at + interval '24 hours'
      );
    COMMENT ON CONSTRAINT public_audit_report_ttl_24h ON public.public_audit_cache
      IS 'Milo public audit retention v1';
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_constraint c
    WHERE c.conrelid = 'public.public_audit_cache'::regclass
      AND c.conname = 'public_audit_report_ttl_24h' AND c.contype = 'c' AND c.convalidated
      AND pg_catalog.obj_description(c.oid, 'pg_constraint') = 'Milo public audit retention v1'
  ) THEN
    RAISE EXCEPTION 'Unexpected public audit retention constraint';
  END IF;
END;
$guard$;

REVOKE ALL ON SCHEMA milo_audit_maintenance FROM PUBLIC, anon, authenticated, service_role;

-- Owner maintenance only. Neither a public RPC nor a privileged clock override.
CREATE OR REPLACE FUNCTION milo_audit_maintenance.purge_expired()
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
SET lock_timeout = '3s'
AS $purge$
DECLARE
  cutoff CONSTANT timestamptz := pg_catalog.clock_timestamp();
BEGIN
  -- Lock only eligible tuples. An in-progress takeover or completion is
  -- skipped and rechecked on a later pass. A live lease can never qualify.
  WITH expired AS (
    SELECT ctid FROM public.public_audit_cache
    WHERE (state = 'ready' AND expires_at <= cutoff)
       OR (state = 'processing' AND locked_until <= cutoff)
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.public_audit_cache c USING expired e WHERE c.ctid = e.ctid;

  WITH expired AS (
    SELECT ctid FROM public.public_audit_rate_events
    WHERE occurred_at <= cutoff - interval '1 hour'
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.public_audit_rate_events r USING expired e WHERE r.ctid = e.ctid;

  -- Retain the current UTC day and the preceding 29 UTC dates.
  WITH expired AS (
    SELECT ctid FROM public.public_audit_daily_usage
    WHERE day < (cutoff AT TIME ZONE 'UTC')::date - 29
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.public_audit_daily_usage d USING expired e WHERE d.ctid = e.ctid;
END;
$purge$;

REVOKE ALL ON FUNCTION milo_audit_maintenance.purge_expired()
  FROM PUBLIC, anon, authenticated, service_role;
