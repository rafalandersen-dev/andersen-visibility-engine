-- Protect the automatic monthly discovery outcome from stale project saves.
-- Apply only after confirming the scheduler uses the service role. No backfill.
-- The field shares the project lifetime. A delete followed by recreation has no receipt.

BEGIN;

CREATE FUNCTION public.guard_monthly_discovery_exhausted_marker()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $monthly_discovery_guard$
BEGIN
  IF NEW.collection IS DISTINCT FROM 'projects' THEN
    RETURN NEW;
  END IF;

  -- Reject rather than guess: a non-object payload would silently drop the stored marker.
  IF pg_catalog.jsonb_typeof(NEW.data) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'workspace project data must be a JSON object'
      USING ERRCODE = 'check_violation';
  END IF;

  IF auth.role() IS NOT DISTINCT FROM 'service_role' THEN
    RETURN NEW;
  END IF;

  -- Clients can never set, change or clear the marker.
  NEW.data := NEW.data - 'monthlyDiscoveryExhaustedFor';

  -- Same row only: carry the stored field over exactly, including malformed values and JSON null.
  IF TG_OP = 'UPDATE'
     AND OLD.user_id IS NOT DISTINCT FROM NEW.user_id
     AND OLD.collection IS NOT DISTINCT FROM NEW.collection
     AND OLD.entity_id IS NOT DISTINCT FROM NEW.entity_id
     AND pg_catalog.jsonb_typeof(OLD.data) = 'object'
     AND OLD.data ? 'monthlyDiscoveryExhaustedFor'
  THEN
    NEW.data := NEW.data || pg_catalog.jsonb_build_object(
      'monthlyDiscoveryExhaustedFor', OLD.data -> 'monthlyDiscoveryExhaustedFor'
    );
  END IF;

  RETURN NEW;
END;
$monthly_discovery_guard$;

REVOKE ALL ON FUNCTION public.guard_monthly_discovery_exhausted_marker() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_monthly_discovery_exhausted_marker() FROM anon;
REVOKE ALL ON FUNCTION public.guard_monthly_discovery_exhausted_marker() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.guard_monthly_discovery_exhausted_marker() TO service_role;

CREATE TRIGGER workspace_entities_guard_monthly_discovery_exhausted_marker
  BEFORE INSERT OR UPDATE ON public.workspace_entities
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_monthly_discovery_exhausted_marker();

COMMIT;
