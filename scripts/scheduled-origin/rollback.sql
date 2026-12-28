-- Disposable staging only. Stop workers and scheduling before rollback.
BEGIN;
SET LOCAL lock_timeout='3s';
LOCK TABLE public.scheduled_publishes IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.scheduled_publishes WHERE status IN ('pending','publishing'))
    THEN RAISE EXCEPTION 'scheduled_origin_drain_active_queue'; END IF;
END; $$;
DROP TRIGGER scheduled_origin_evidence ON public.publication_evidence;
DROP TRIGGER scheduled_origin_engine ON public.project_scheduler_control;
DROP TRIGGER scheduled_origin_project ON public.workspace_entities;
DROP TRIGGER scheduled_origin_guard ON public.scheduled_publishes;
DROP TRIGGER scheduled_origin_freeze ON public.scheduled_publishes;
DROP FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
  public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid);
ALTER FUNCTION scheduled_origin.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz)
  SET SCHEMA public;
ALTER FUNCTION scheduled_origin.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)
  SET SCHEMA public;
GRANT EXECUTE ON FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
  public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid) TO service_role;
DROP FUNCTION scheduled_origin.check_evidence(),scheduled_origin.withdraw(),
  scheduled_origin.guard_queue(),scheduled_origin.freeze(),scheduled_origin.preparation(jsonb);
DROP TABLE scheduled_origin.withdrawal,scheduled_origin.booking,scheduled_origin.admission;
DROP SCHEMA scheduled_origin;
COMMIT;
