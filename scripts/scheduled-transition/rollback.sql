-- Isolated simulation, workers stopped. Never downgrade active protected rows.
BEGIN;
SET LOCAL lock_timeout='750ms';
LOCK TABLE public.scheduled_publishes,public.workspace_entities,public.project_scheduler_control,
 public.publication_evidence,public.publication_send_reviews,public.publication_send_holds,
 slot_transition.binding,slot_transition.withdrawn IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $$
BEGIN
 IF slot_transition.enforcing() THEN
  IF EXISTS(SELECT 1 FROM slot_transition.readiness WHERE pending<>0 OR in_flight<>0 OR unresolved<>0)
    THEN RAISE EXCEPTION 'transition_active_rollback'; END IF;
  DROP TRIGGER transition_receipt ON public.publication_evidence;
  DROP TRIGGER transition_insert ON public.scheduled_publishes;
  DROP FUNCTION slot_transition.guard_insert();
  DROP TRIGGER transition_queue ON public.scheduled_publishes;
  DROP FUNCTION slot_transition.guard_receipt(),slot_transition.guard_queue();
  DROP FUNCTION public.arm_identified_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid);
  DROP FUNCTION public.claim_bound_scheduled_publishes(integer,integer);
  ALTER FUNCTION slot_transition.claim_scheduled_publishes(integer,integer) SET SCHEMA public;
  GRANT EXECUTE ON FUNCTION public.claim_scheduled_publishes(integer,integer) TO service_role;
 END IF;
END; $$;
DROP TRIGGER transition_delete ON public.workspace_entities;
DROP TRIGGER transition_mode ON public.workspace_entities;
DROP TRIGGER transition_engine ON public.project_scheduler_control;
DROP FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
 public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid);
ALTER FUNCTION slot_transition.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz) SET SCHEMA public;
ALTER FUNCTION slot_transition.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid) SET SCHEMA public;
GRANT EXECUTE ON FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
 public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid) TO service_role;
DROP VIEW slot_transition.readiness;
DROP FUNCTION slot_transition.capture(uuid,text,text,text,timestamptz,uuid,text),
 slot_transition.withdraw(),slot_transition.preparation(jsonb),slot_transition.enforcing();
DROP TABLE slot_transition.capture_error,slot_transition.withdrawn,slot_transition.binding;
DROP SCHEMA slot_transition;
COMMIT;
