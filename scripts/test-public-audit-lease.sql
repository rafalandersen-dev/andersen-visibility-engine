-- Run on an isolated test database with all public-audit migrations applied.
-- The session must be able to SET ROLE service_role. Every claim rolls back.
BEGIN;
SET LOCAL ROLE service_role;

DO $test$
DECLARE
  fresh timestamptz := pg_catalog.clock_timestamp();
  old_claim timestamptz := fresh - interval '91 seconds';
  test_day date := (fresh AT TIME ZONE 'UTC')::date;
  k text := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
    'milo-lease-test-' || fresh::text || '-' || pg_catalog.pg_backend_pid()::text,
    'UTF8'
  )), 'hex');
  first_claim record;
  second_claim record;
  concurrent_claim record;
  a jsonb := '{"synthetic":"old"}'::jsonb;
  b jsonb := '{"synthetic":"new"}'::jsonb;
BEGIN
  -- No lease exists. A completion cannot create a cache entry.
  PERFORM public.complete_public_audit_cache(k, a, 86400, old_claim);
  IF public.get_public_audit_cache(k, fresh) IS NOT NULL THEN
    RAISE EXCEPTION 'Unexpected result without a lease';
  END IF;

  SELECT * INTO first_claim FROM public.claim_public_audit_ai(k, test_day, 50, 90, old_claim);
  IF first_claim.decision IS DISTINCT FROM 'claimed' THEN
    RAISE EXCEPTION 'Unable to create synthetic expired lease';
  END IF;
  PERFORM public.complete_public_audit_cache(k, a, 86400, old_claim);
  IF public.get_public_audit_cache(k, fresh) IS NOT NULL THEN
    RAISE EXCEPTION 'Expired lease published a result';
  END IF;

  -- B takes over. A cannot finish B's active lease.
  SELECT * INTO second_claim FROM public.claim_public_audit_ai(k, test_day, 50, 90, fresh);
  IF second_claim.decision IS DISTINCT FROM 'claimed'
     OR second_claim.used IS DISTINCT FROM first_claim.used + 1 THEN
    RAISE EXCEPTION 'Lease takeover failed or claim count was incorrect';
  END IF;
  PERFORM public.complete_public_audit_cache(k, a, 86400, old_claim);
  SELECT * INTO concurrent_claim FROM public.claim_public_audit_ai(k, test_day, 50, 90, fresh);
  IF concurrent_claim.decision IS DISTINCT FROM 'busy'
     OR concurrent_claim.used IS DISTINCT FROM second_claim.used THEN
    RAISE EXCEPTION 'Late completion displaced the active lease';
  END IF;

  -- The current owner can publish exactly once. Neither an earlier attempt
  -- nor a second completion from the current owner can overwrite the result.
  PERFORM public.complete_public_audit_cache(k, b, 86400, fresh);
  IF public.get_public_audit_cache(k, fresh) IS DISTINCT FROM b THEN
    RAISE EXCEPTION 'Current owner failed to publish';
  END IF;
  PERFORM public.complete_public_audit_cache(k, a, 86400, old_claim);
  PERFORM public.complete_public_audit_cache(k, a, 86400, fresh);
  IF public.get_public_audit_cache(k, fresh + interval '86399 seconds') IS DISTINCT FROM b
     OR public.get_public_audit_cache(k, fresh + interval '86400 seconds') IS NOT NULL THEN
    RAISE EXCEPTION 'Cached result changed or TTL boundary failed';
  END IF;
END;
$test$;

ROLLBACK;
