-- Only the current, unexpired AI lease may publish a result. The Worker
-- passes the same p_now value to claim_public_audit_ai and this RPC.
CREATE OR REPLACE FUNCTION public.complete_public_audit_cache(
  p_cache_key text,
  p_result jsonb,
  p_ttl_seconds integer DEFAULT 86400,
  p_now timestamptz DEFAULT clock_timestamp()
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_cache_key IS NULL OR length(p_cache_key) <> 64
     OR p_result IS NULL OR jsonb_typeof(p_result) <> 'object'
     OR p_ttl_seconds < 60 OR p_ttl_seconds > 172800 THEN
    RAISE EXCEPTION 'invalid public audit cache completion';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public-audit-cache:' || p_cache_key, 0)
  );

  -- updated_at records the claim timestamp. Compare the timestamptz deadline
  -- to the database wall clock after taking the lock, even in a long transaction.
  UPDATE public.public_audit_cache
    SET state = 'ready',
        result = p_result,
        locked_until = NULL,
        expires_at = p_now + pg_catalog.make_interval(secs => p_ttl_seconds),
        updated_at = p_now
    WHERE cache_key = p_cache_key
      AND state = 'processing'
      AND updated_at = p_now
      AND locked_until > pg_catalog.clock_timestamp();
END;
$$;

REVOKE ALL ON FUNCTION public.complete_public_audit_cache(text, jsonb, integer, timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_public_audit_cache(text, jsonb, integer, timestamptz)
  TO service_role;
