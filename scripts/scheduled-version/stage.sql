-- Isolated staging only. Stop claims and scheduling, drain old workers, then install
-- together with the paired application. No automatic backfill of unknown old grants.
BEGIN;
SET LOCAL lock_timeout='3s';
LOCK TABLE public.scheduled_publishes IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.scheduled_publishes WHERE status IN ('pending','publishing'))
    THEN RAISE EXCEPTION 'scheduled_version_drain_active_queue'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.scheduled_publishes'::regclass
    AND tgname='hold_unapproved_scheduled_publish' AND tgenabled IN ('O','A'))
    THEN RAISE EXCEPTION 'scheduled_version_guard_required'; END IF;
END; $$;

ALTER TABLE public.scheduled_publishes ADD COLUMN approved_version_hash text
  CHECK (approved_version_hash IS NULL OR approved_version_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN approved_dispatch jsonb;

-- This trigger sorts AFTER hold_unapproved_scheduled_publish. Both admission
-- functions check the exact grant under the owner workspace lock. A legacy
-- insertion is already held for review before this trigger sees it.
CREATE FUNCTION public.pin_scheduled_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW.id,NEW.user_id,NEW.project_id,NEW.asset_id,NEW.publish_at,NEW.approved_version_hash,NEW.approved_dispatch)
        IS DISTINCT FROM
        (OLD.id,OLD.user_id,OLD.project_id,OLD.asset_id,OLD.publish_at,OLD.approved_version_hash,OLD.approved_dispatch)
      THEN RAISE EXCEPTION 'scheduled_version_immutable'; END IF;
  ELSE
    IF NEW.approved_version_hash IS NOT NULL OR NEW.approved_dispatch IS NOT NULL THEN RAISE EXCEPTION 'scheduled_version_supplied'; END IF;
    IF NEW.status='pending' THEN
      -- Read the real pre-booking target under the workspace lock before
      -- the optional editor mirror is written. A missing mirror grants nothing.
      SELECT a.version_hash,jsonb_build_object(
        'binding',public.publication_dispatch_binding(c.data,p.data),
        'isUpdate',coalesce(c.data->>'livePublishStatus'='published' OR
          (c.data->>'livePublishStatus'='failed' AND
            (concat(c.data->>'liveUrl',c.data->>'wordpressPostId',c.data->>'shopifyArticleGid')<>''
             OR (coalesce(c.data->>'livePublishedAt','')<>'' AND coalesce(c.data->>'publishExternalId','')<>''))),false))
        INTO NEW.approved_version_hash,NEW.approved_dispatch
      FROM public.publication_approvals a
      JOIN public.workspace_entities c ON c.user_id=a.user_id AND c.collection='content'
        AND c.entity_id=a.asset_id AND c.data->>'projectId'=a.project_id
      JOIN public.workspace_entities p ON p.user_id=a.user_id AND p.collection='projects'
        AND p.entity_id=a.project_id
      WHERE a.user_id=NEW.user_id AND a.project_id=NEW.project_id AND a.asset_id=NEW.asset_id
        AND a.algorithm='milo-publication-v1' AND a.approved
        AND public.read_publication_approval(NEW.user_id,NEW.project_id,NEW.asset_id,a.version_hash);
    END IF;
  END IF;
  IF NEW.status IN ('pending','publishing') AND (NEW.approved_version_hash IS NULL OR NEW.approved_dispatch IS NULL)
    THEN RAISE EXCEPTION 'scheduled_version_unbound'; END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.pin_scheduled_version() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER pin_scheduled_version BEFORE INSERT OR UPDATE ON public.scheduled_publishes
  FOR EACH ROW EXECUTE FUNCTION public.pin_scheduled_version();

-- Keep the trusted queue reference in the immutable send receipt. A stale
-- claim, a different row or an edited/reapproved article cannot take its place.
CREATE FUNCTION public.check_scheduled_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.snapshot ? 'scheduledQueueId' OR NEW.snapshot ? 'scheduledWorkspaceRevision' THEN
    -- begin_publication_evidence already holds this same workspace row FOR UPDATE.
    -- Even an unrelated write since the dispatch read conservatively needs review.
    IF NOT EXISTS(SELECT 1 FROM public.workspace_meta m WHERE m.user_id=NEW.user_id
      AND to_jsonb(m.rev)=NEW.snapshot->'scheduledWorkspaceRevision')
      THEN RAISE EXCEPTION 'scheduled_version_workspace_changed'; END IF;
    PERFORM 1 FROM public.scheduled_publishes q
      WHERE q.id=(NEW.snapshot->>'scheduledQueueId')::uuid AND q.status='publishing'
        AND q.user_id=NEW.user_id AND q.project_id=NEW.project_id AND q.asset_id=NEW.asset_id
        AND q.approved_version_hash=NEW.version_hash
        AND q.approved_dispatch->'binding'=NEW.snapshot#>'{destination,binding}'
      FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'scheduled_version_claim_changed'; END IF;
  END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.check_scheduled_evidence() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER check_scheduled_evidence BEFORE INSERT ON public.publication_evidence
  FOR EACH ROW EXECUTE FUNCTION public.check_scheduled_evidence();
COMMIT;
