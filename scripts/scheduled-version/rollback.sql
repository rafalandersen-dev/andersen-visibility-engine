-- Staging only. Stop workers first. Never drop bindings under a pending or
-- in-flight job. Keep existing publication snapshots and all queue history.
BEGIN;
SET LOCAL lock_timeout='3s';
LOCK TABLE public.scheduled_publishes IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.scheduled_publishes WHERE status IN ('pending','publishing'))
    THEN RAISE EXCEPTION 'scheduled_version_drain_active_queue'; END IF;
END; $$;
DROP TRIGGER check_scheduled_evidence ON public.publication_evidence;
DROP FUNCTION public.check_scheduled_evidence();
DROP TRIGGER pin_scheduled_version ON public.scheduled_publishes;
DROP FUNCTION public.pin_scheduled_version();
ALTER TABLE public.scheduled_publishes DROP COLUMN approved_version_hash, DROP COLUMN approved_dispatch;
COMMIT;
