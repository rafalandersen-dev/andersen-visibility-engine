-- Forward only. Ship the additive destination.binding snapshot first, drain
-- older in-flight clients and audit unresolved history before applying.
-- A guard survives process crashes and queue reaping. It never schedules a send.
CREATE TABLE public.publication_send_holds (
  user_id uuid NOT NULL, project_id text NOT NULL, asset_id text NOT NULL, attempt_id uuid NOT NULL,
  PRIMARY KEY (user_id,project_id,asset_id),
  FOREIGN KEY (user_id,project_id,attempt_id)
    REFERENCES public.publication_evidence(user_id,project_id,id) ON DELETE CASCADE
);

-- Append-only owner attestations. No URL, secret or arbitrary notes are stored.
-- The review UUID references the owner's independent destination inspection.
CREATE TABLE public.publication_send_reviews (
  user_id uuid NOT NULL, project_id text NOT NULL, asset_id text NOT NULL, attempt_id uuid NOT NULL,
  actor_id uuid NOT NULL CHECK (actor_id=user_id),
  review_id uuid NOT NULL, version_hash text NOT NULL, workspace_rev bigint NOT NULL,
  prior_outcome text NOT NULL CHECK (prior_outcome IN ('started','unknown','published')),
  decision text NOT NULL CHECK (decision IN ('verified_absent','verified_live')),
  checked_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  binding jsonb NOT NULL, checks jsonb NOT NULL,
  PRIMARY KEY (user_id,project_id,attempt_id),
  UNIQUE (user_id,review_id),
  FOREIGN KEY (user_id,project_id,attempt_id)
    REFERENCES public.publication_evidence(user_id,project_id,id) ON DELETE CASCADE
);
ALTER TABLE public.publication_send_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.publication_send_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.publication_send_holds, public.publication_send_reviews
  FROM PUBLIC, anon, authenticated, service_role;
CREATE INDEX publication_evidence_asset_history
  ON public.publication_evidence(user_id,project_id,asset_id,started_at DESC,id DESC);

-- Match publication-evidence.ts. The object ID must be the one the connector
-- actually receives, never a generic stored ID standing in for a missing CMS ID.
CREATE FUNCTION public.publication_dispatch_binding(p_asset jsonb,p_project jsonb)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path='' AS $$
DECLARE
  connector text:=coalesce(p_project->>'connectorType','custom');
  site text; scope text; object_id text;
  page text:=coalesce(p_asset->>'liveUrl','');
  state text:=coalesce(p_asset->>'livePublishStatus','');
  sep text:=chr(31);
BEGIN
  CASE connector
    WHEN 'wordpress' THEN
      site:=p_project#>>'{wordpress,siteUrl}';
      scope:=coalesce(nullif(p_asset->>'wordpressPostType',''),
        CASE WHEN p_asset->>'assetType' ~* '(service|landing|location)' THEN 'page' END,
        p_project#>>'{wordpress,defaultPostType}','post');
      object_id:=p_asset->>'wordpressPostId';
      IF scope NOT IN ('post','page') OR (object_id IS NOT NULL AND (
          jsonb_typeof(p_asset->'wordpressPostId')<>'number' OR object_id !~ '^[1-9][0-9]{0,15}$'))
        THEN RAISE EXCEPTION 'invalid_publication_identity'; END IF;
    WHEN 'shopify' THEN
      site:=p_project#>>'{shopify,shopDomain}';
      scope:=coalesce(nullif(p_asset->>'shopifyBlogGid',''),p_project#>>'{shopify,defaultBlogId}','');
      object_id:=p_asset->>'shopifyArticleGid';
      IF coalesce(object_id,'')<>'' AND object_id !~ '^gid://shopify/Article/[1-9][0-9]*$'
        THEN RAISE EXCEPTION 'invalid_publication_identity'; END IF;
    WHEN 'custom' THEN
      site:=p_project->>'publishEndpoint';
      scope:=p_project->>'livePublishEndpoint';
      object_id:=p_asset->>'publishExternalId';
    ELSE RAISE EXCEPTION 'invalid_publication_connector';
  END CASE;
  IF position(sep IN concat(site,scope,object_id,page,state))>0
    THEN RAISE EXCEPTION 'invalid_publication_identity'; END IF;
  RETURN jsonb_build_object(
    'targetHash',encode(sha256(convert_to(connector||sep||coalesce(site,'')||sep||coalesce(scope,''),'UTF8')),'hex'),
    'stateHash',encode(sha256(convert_to(coalesce(object_id,'')||sep||page||sep||state,'UTF8')),'hex'));
END; $$;
REVOKE ALL ON FUNCTION public.publication_dispatch_binding(jsonb,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Legacy failed clicks sometimes stored the attempt time in livePublishedAt
-- without ever creating evidence. Do not clear the timestamp or assume failure.
-- Only a trusted service acting for the authenticated owner may attest that a
-- recorded, independent check of the ORIGINAL CMS found no draft or live object.
-- The review is append-only. It neither approves nor queues a publication.
CREATE TABLE public.publication_absence_reviews (
  user_id uuid NOT NULL, project_id text NOT NULL, asset_id text NOT NULL,
  project_collection text NOT NULL DEFAULT 'projects' CHECK(project_collection='projects'),
  actor_id uuid NOT NULL CHECK(actor_id=user_id), review_id uuid NOT NULL,
  version_hash text NOT NULL, workspace_rev bigint NOT NULL, marker_hash text NOT NULL,
  checked_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  binding jsonb NOT NULL, checks jsonb NOT NULL,
  PRIMARY KEY (user_id,project_id,asset_id,recorded_at), UNIQUE (user_id,review_id),
  FOREIGN KEY (user_id,project_collection,project_id)
    REFERENCES public.workspace_entities(user_id,collection,entity_id) ON DELETE CASCADE
);
ALTER TABLE public.publication_absence_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.publication_absence_reviews FROM PUBLIC, anon, authenticated, service_role;

-- Called under the owner's workspace lock at review AND admission. A missing
-- marker, an active queue, a prior receipt in any project for this owner or a
-- surviving identity from any connector makes this narrow exception unavailable.
CREATE FUNCTION public.publication_absence_marker(
  p_user uuid,p_project text,p_asset text,a jsonb,project jsonb)
RETURNS text LANGUAGE plpgsql SET search_path='' AS $$
DECLARE marker text:=coalesce(nullif(a->>'livePublishAttemptedAt',''),a->>'livePublishedAt');
BEGIN
  IF a->>'projectId' IS DISTINCT FROM p_project OR a->>'livePublishStatus' IS DISTINCT FROM 'failed'
    OR marker IS NULL OR marker !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
    OR coalesce(project->>'connectorType','') NOT IN ('wordpress','shopify')
    OR (project->>'connectorType'='wordpress' AND coalesce(project#>>'{wordpress,siteUrl}','')='')
    OR (project->>'connectorType'='shopify' AND coalesce(project#>>'{shopify,shopDomain}','')='')
    OR coalesce(a->>'publishStatus','notSent') NOT IN ('notSent','failed')
    OR coalesce(a->>'scheduledPublishStatus','') IN ('pending','publishing','published','review_required')
    OR concat(a->>'publishExternalId',a->>'publishedDraftUrl',a->>'liveUrl',a->>'lastPublishedAt',
      a->>'republishTargetUrl',a->>'publishPlatform',a->>'wordpressPostId',a->>'wordpressPostType',
      a->>'shopifyArticleId',a->>'shopifyArticleGid',a->>'shopifyHandle',a->>'shopifyBlogId',
      a->>'shopifyBlogGid',a->>'shopifyStatus',a->>'scheduledPublishedUpdate',
      a->>'scheduledPublishAt',a->>'sourceHeldPublishAt')<>''
    OR EXISTS (SELECT 1 FROM public.publication_evidence e WHERE e.user_id=p_user AND e.asset_id=p_asset)
    OR EXISTS (SELECT 1 FROM public.scheduled_publishes q WHERE q.user_id=p_user AND q.asset_id=p_asset
      AND q.status IN ('pending','publishing','published','review_required'))
    THEN RETURN NULL; END IF;
  -- Bind both timestamps and error markers without persisting provider text.
  RETURN encode(sha256(convert_to(jsonb_build_array(a->'livePublishedAt',a->'livePublishAttemptedAt',
    a->'livePublishError',a->'autoPublishAttemptedAt',a->'autoPublishError')::text,'UTF8')),'hex');
END; $$;
REVOKE ALL ON FUNCTION public.publication_absence_marker(uuid,text,text,jsonb,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- The caller derives p_actor from the owner session and p_hash from the
-- inspected version. The review reference is retained in the business audit
-- trail. The server requires a new owner approval AFTER this review.
CREATE FUNCTION public.review_publication_absence(
  p_user uuid,p_actor uuid,p_project text,p_asset text,p_hash text,p_expected bigint,
  p_failed_at text,p_review uuid,p_checked_at timestamptz,p_checks jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a jsonb; project jsonb; marker text; binding jsonb;
BEGIN
  IF p_user IS NULL OR p_actor IS DISTINCT FROM p_user OR p_review IS NULL
    OR p_expected IS NULL OR p_expected<0 OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$'
    OR p_checked_at IS NULL OR p_checked_at>clock_timestamp() OR p_checked_at<clock_timestamp()-interval '2 hours'
    THEN RAISE EXCEPTION 'invalid_publication_absence_review'; END IF;
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF p_expected IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=p_user)
    THEN RAISE EXCEPTION 'publication_workspace_changed'; END IF;
  SELECT data INTO a FROM public.workspace_entities WHERE user_id=p_user AND collection='content' AND entity_id=p_asset;
  SELECT data INTO project FROM public.workspace_entities WHERE user_id=p_user AND collection='projects' AND entity_id=p_project;
  marker:=public.publication_absence_marker(p_user,p_project,p_asset,a,project);
  IF marker IS NULL OR p_failed_at IS DISTINCT FROM coalesce(nullif(a->>'livePublishAttemptedAt',''),a->>'livePublishedAt')
    THEN RAISE EXCEPTION 'publication_absence_unavailable'; END IF;
  binding:=public.publication_dispatch_binding(a,project);
  IF p_checked_at<p_failed_at::timestamptz OR p_checks IS DISTINCT FROM jsonb_build_object(
      'connectorHistoryChecked',true,'originalTargetChecked',true,'requestsDrained',true,
      'versionChecked',true,'workspaceBinding',binding,'destinationResult','no_draft_or_live_object')
    THEN RAISE EXCEPTION 'invalid_publication_absence_verification'; END IF;
  INSERT INTO public.publication_absence_reviews (
    user_id,project_id,asset_id,actor_id,review_id,version_hash,workspace_rev,marker_hash,
    checked_at,binding,checks)
    VALUES(p_user,p_project,p_asset,p_actor,p_review,p_hash,p_expected,marker,p_checked_at,binding,p_checks);
  -- A team approval can otherwise refresh updated_at while preserving an older
  -- owner grant. Withdraw only that exact prior grant, preserving timestamps.
  -- A later delegate cannot inherit it and a new owner approval is mandatory.
  UPDATE public.publication_approvals SET approved=false
    WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset
      AND version_hash=p_hash AND approved;
  RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.review_publication_absence(uuid,uuid,text,text,text,bigint,text,uuid,timestamptz,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_publication_absence(uuid,uuid,text,text,text,bigint,text,uuid,timestamptz,jsonb)
  TO service_role;

-- A completed publication is safe to update only once the workspace has
-- recorded the same object. Legacy snapshots have no target fingerprint.
CREATE FUNCTION public.publication_receipt_matches(
  p_asset jsonb,p_project jsonb,p_snapshot jsonb,p_receipt jsonb,p_binding jsonb)
RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path='' AS $$
DECLARE connector text:=coalesce(p_project->>'connectorType','custom');
  old_target text:=p_snapshot#>>'{destination,binding,targetHash}';
  external_id text:=coalesce(p_receipt->>'externalId','');
  old_site text:=coalesce(p_snapshot#>>'{destination,websiteUrl}','');
  page text:=coalesce(p_receipt->>'liveUrl','');
BEGIN
  -- A refused manual edit can set status to failed while retaining the
  -- previous live object. Its stable identity must still match in full.
  IF coalesce(p_asset->>'livePublishStatus','') NOT IN ('published','failed')
    OR p_snapshot#>>'{destination,connector}' IS DISTINCT FROM connector
    OR (old_target IS NOT NULL AND old_target IS DISTINCT FROM p_binding->>'targetHash')
    -- A project website cannot identify a WordPress instance or a Shopify
    -- store. Legacy CMS receipts require explicit, target-bound owner review.
    -- The legacy custom exception assumes the same website still uses its
    -- idempotent project/asset upsert contract and the same page or object.
    OR (old_target IS NULL AND (connector<>'custom' OR old_site='' OR
      rtrim(old_site,'/') IS DISTINCT FROM rtrim(p_project->>'websiteUrl','/')))
    THEN RETURN false; END IF;
  RETURN coalesce(CASE connector
    WHEN 'wordpress' THEN external_id<>'' AND external_id=p_asset->>'wordpressPostId'
    WHEN 'shopify' THEN external_id ~ '^(gid://shopify/Article/)?[1-9][0-9]*$'
      AND 'gid://shopify/Article/'||regexp_replace(external_id,'^gid://shopify/Article/','')=p_asset->>'shopifyArticleGid'
    WHEN 'custom' THEN page<>'' AND page=p_asset->>'liveUrl'
      AND ((external_id='' AND p_snapshot->>'slug'=coalesce(nullif(p_asset->>'publishSlug',''),p_asset->>'slug',''))
        OR (external_id<>'' AND external_id=p_asset->>'publishExternalId'))
    ELSE false END,false);
END; $$;
REVOKE ALL ON FUNCTION public.publication_receipt_matches(jsonb,jsonb,jsonb,jsonb,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

-- Same six arguments, approval and snapshot semantics as the original RPC.
-- The project assertion locks workspace_meta before reading the asset or guards.
CREATE OR REPLACE FUNCTION public.begin_publication_evidence(p_user uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_snapshot jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE action jsonb; stages jsonb; existing public.publication_evidence%ROWTYPE;
  asset jsonb; project jsonb; binding jsonb; anchor record;
  absence public.publication_absence_reviews%ROWTYPE; reviewed_absent boolean:=false;
BEGIN
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF p_id IS NULL OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$' OR p_snapshot IS NULL
    OR jsonb_typeof(p_snapshot)<>'object' OR octet_length(p_snapshot::text)>2000000
    OR p_snapshot->>'assetId' IS DISTINCT FROM p_asset OR p_snapshot->>'projectId' IS DISTINCT FROM p_project
    OR p_snapshot->'version'->>'hash' IS DISTINCT FROM p_hash
    OR NOT EXISTS(SELECT 1 FROM public.workspace_entities WHERE user_id=p_user AND collection='content' AND entity_id=p_asset AND data->>'projectId'=p_project)
    OR NOT public.read_publication_approval(p_user,p_project,p_asset,p_hash) THEN RAISE EXCEPTION 'publication_evidence_not_approved'; END IF;
  SELECT * INTO existing FROM public.publication_evidence WHERE user_id=p_user AND project_id=p_project AND id=p_id;
  -- A reused attempt never authorizes another connector call, even if identical.
  IF FOUND THEN RAISE EXCEPTION 'publication_evidence_attempt_exists'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.workspace_meta WHERE user_id=p_user)
    THEN RAISE EXCEPTION 'publication_workspace_unavailable'; END IF;
  SELECT data INTO asset FROM public.workspace_entities
    WHERE user_id=p_user AND collection='content' AND entity_id=p_asset;
  SELECT data INTO project FROM public.workspace_entities
    WHERE user_id=p_user AND collection='projects' AND entity_id=p_project;
  binding:=public.publication_dispatch_binding(asset,project);
  IF coalesce(asset->>'status','') NOT IN ('Approved','Exported')
    OR coalesce(project->>'publishMode','') NOT IN ('manualLive','autoPublishApproved')
    OR p_snapshot#>>'{version,algorithm}' IS DISTINCT FROM 'milo-publication-v1'
    OR p_snapshot#>>'{destination,connector}' IS DISTINCT FROM coalesce(project->>'connectorType','custom')
    OR p_snapshot#>>'{destination,type}' IS DISTINCT FROM coalesce(asset->>'publishDestinationType',project->>'defaultDestinationType','blogPost')
    OR p_snapshot#>'{destination,binding}' IS DISTINCT FROM binding
    OR p_snapshot->>'slug' IS DISTINCT FROM coalesce(nullif(asset->>'publishSlug',''),asset->>'slug','')
    OR p_snapshot->>'title' IS DISTINCT FROM asset->>'title'
    OR jsonb_typeof(p_snapshot->'markdown') IS DISTINCT FROM 'string'
    THEN RETURN false; END IF;

  -- One reviewed manual first send only. The first evidence row consumes this
  -- exception atomically. All subsequent outcomes use the ordinary holds,
  -- including unknown results and failures to record a connector response.
  SELECT r.* INTO absence FROM public.publication_absence_reviews r
    WHERE r.user_id=p_user AND r.project_id=p_project AND r.asset_id=p_asset
      AND NOT EXISTS (SELECT 1 FROM public.publication_evidence e
        WHERE e.user_id=p_user AND e.project_id=p_project AND e.asset_id=p_asset)
    ORDER BY r.recorded_at DESC LIMIT 1;
  IF FOUND THEN
    IF absence.version_hash IS DISTINCT FROM p_hash OR absence.binding IS DISTINCT FROM binding
      OR absence.marker_hash IS DISTINCT FROM public.publication_absence_marker(p_user,p_project,p_asset,asset,project)
      OR NOT EXISTS (SELECT 1 FROM public.publication_approvals a
        WHERE a.user_id=p_user AND a.project_id=p_project AND a.asset_id=p_asset
          AND a.approved AND a.version_hash=p_hash AND a.updated_at>absence.recorded_at
          AND to_jsonb(a)->>'delegate_actor_id' IS NULL)
      THEN RETURN false; END IF;
    reviewed_absent:=true;
  END IF;

  -- Old workspaces can predate publication_evidence. Even an approved edit
  -- cannot turn into a CMS CREATE if its connector-specific UPDATE key vanished.
  -- A generic publishExternalId or numeric Shopify articleId alone is not used
  -- by the transport to select UPDATE. Require the actual object to be restored.
  IF ((project->>'connectorType'='wordpress' AND asset->>'wordpressPostId' IS NULL)
    OR (project->>'connectorType'='shopify' AND coalesce(asset->>'shopifyArticleGid','')=''))
    AND (asset->>'livePublishStatus'='published' OR asset->>'publishStatus'='sent'
      OR asset->>'shopifyStatus' IN ('draft','published') OR asset->>'scheduledPublishedUpdate' IS NOT NULL
      OR concat(asset->>'liveUrl',asset->>'republishTargetUrl',asset->>'publishedDraftUrl',
        asset->>'publishExternalId',asset->>'wordpressPostId',asset->>'shopifyArticleId',
        asset->>'shopifyArticleGid',asset->>'lastPublishedAt')<>''
      OR (NOT reviewed_absent AND (asset->>'livePublishStatus'='failed' OR coalesce(asset->>'livePublishedAt','')<>'')
        AND NOT EXISTS (SELECT 1 FROM public.publication_evidence e
          WHERE e.user_id=p_user AND e.project_id=p_project AND e.asset_id=p_asset)))
    THEN RETURN false; END IF;

  -- Unresolved history is checked in place, even if several old attempts exist.
  -- No old evidence rows are rewritten, deleted or made unique.
  IF EXISTS (
    SELECT 1 FROM public.publication_evidence e
    WHERE e.user_id=p_user AND e.project_id=p_project AND e.asset_id=p_asset
      AND e.outcome IN ('started','unknown') AND NOT EXISTS (
        SELECT 1 FROM public.publication_send_reviews r
        WHERE r.user_id=p_user AND r.project_id=p_project AND r.attempt_id=e.id))
    OR EXISTS (
      SELECT 1 FROM public.publication_send_reviews r
      JOIN public.publication_approvals a USING(user_id,project_id,asset_id)
      WHERE r.user_id=p_user AND r.project_id=p_project AND r.asset_id=p_asset
        AND a.updated_at<=r.recorded_at)
    THEN RETURN false; END IF;

  -- A lost workspace write must not permit a second CREATE after a successful
  -- connector receipt. Refusals on subsequent updates do not erase this anchor.
  SELECT e.id,e.snapshot,e.outcome_data,r.decision,r.binding AS reviewed_binding
    INTO anchor FROM public.publication_evidence e
    LEFT JOIN public.publication_send_reviews r
      ON r.user_id=e.user_id AND r.project_id=e.project_id AND r.attempt_id=e.id
    WHERE e.user_id=p_user AND e.project_id=p_project AND e.asset_id=p_asset
      AND ((e.outcome='published' AND r.decision IS NULL) OR r.decision='verified_live')
    ORDER BY e.started_at DESC,e.id DESC LIMIT 1;
  IF FOUND THEN
    IF anchor.decision='verified_live' THEN
      IF coalesce(asset->>'livePublishStatus','') NOT IN ('published','failed')
        OR anchor.reviewed_binding IS DISTINCT FROM public.publication_dispatch_binding(
          asset||'{"livePublishStatus":"published"}'::jsonb,project)
        OR (coalesce(project->>'connectorType','custom')='custom' AND coalesce(asset->>'publishExternalId','')=''
          AND anchor.snapshot->>'slug' IS DISTINCT FROM p_snapshot->>'slug')
        THEN RETURN false; END IF;
    ELSIF NOT public.publication_receipt_matches(asset,project,anchor.snapshot,anchor.outcome_data,binding)
      THEN RETURN false;
    END IF;
    DELETE FROM public.publication_send_holds WHERE user_id=p_user AND project_id=p_project
      AND asset_id=p_asset AND attempt_id=anchor.id;
  END IF;
  IF EXISTS (SELECT 1 FROM public.publication_send_holds
    WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset)
    THEN RETURN false; END IF;
  IF (SELECT count(*) FROM public.publication_evidence WHERE user_id=p_user AND project_id=p_project)>=1000 THEN RAISE EXCEPTION 'publication_evidence_capacity'; END IF;
  SELECT jsonb_build_object('id',entity_id,'title',data->>'title','businessValue',data->>'businessValue','source',data->>'source','capturedAt',clock_timestamp()) INTO action
    FROM public.workspace_entities WHERE user_id=p_user AND collection='opportunities' AND entity_id=p_snapshot->>'actionId' AND data->>'projectId'=p_project;
  SELECT coalesce(jsonb_agg(jsonb_build_object('requestId',s.request_id,'outputId',s.output_id,'stage',s.stage,'inputHash',s.input_hash,'publishAt',s.publish_at,'state',s.state)),'[]'::jsonb) INTO stages
    FROM public.weekly_preparation_stages s WHERE s.user_id=p_user AND s.project_id=p_project
      AND s.publish_at IN (SELECT publish_at FROM public.weekly_preparation_stages WHERE user_id=p_user AND project_id=p_project AND stage='content' AND output_id::text=p_asset);
  INSERT INTO public.publication_evidence(user_id,project_id,id,asset_id,version_hash,snapshot,action_snapshot,stage_references)
    VALUES(p_user,p_project,p_id,p_asset,p_hash,p_snapshot,action,stages);
  INSERT INTO public.publication_send_holds(user_id,project_id,asset_id,attempt_id)
    VALUES(p_user,p_project,p_asset,p_id);
  RETURN true;
END; $$;

-- The original finish RPC retains its immutable, idempotent semantics. Only a
-- proven rejection releases the corresponding hold immediately. A late reply
-- cannot mutate a reviewed attempt or clear a newer hold.
CREATE FUNCTION public.publication_guard_outcome()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.publication_send_reviews r
      WHERE r.user_id=OLD.user_id AND r.project_id=OLD.project_id AND r.attempt_id=OLD.id)
    THEN RAISE EXCEPTION 'publication_outcome_reviewed'; END IF;
  IF NEW.outcome='rejected' THEN
    DELETE FROM public.publication_send_holds WHERE user_id=OLD.user_id
      AND project_id=OLD.project_id AND asset_id=OLD.asset_id AND attempt_id=OLD.id;
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER publication_guard_outcome BEFORE UPDATE OF outcome ON public.publication_evidence
FOR EACH ROW EXECUTE FUNCTION public.publication_guard_outcome();
REVOKE ALL ON FUNCTION public.publication_guard_outcome()
  FROM PUBLIC, anon, authenticated, service_role;

-- Operator-only RPC. The trusted caller derives both IDs from the owner's
-- authenticated session and keeps the independent evidence under p_review.
-- The operator first drains requests, checks connector history and the actual
-- destination, and repairs any missing workspace identity before verified_live.
-- No dispatch, queue mutation, content edit or approval is performed here.
CREATE FUNCTION public.review_publication_send(
  p_user uuid,p_actor uuid,p_project text,p_asset text,p_id uuid,p_hash text,
  p_expected bigint,p_outcome text,p_decision text,p_review uuid,p_checked_at timestamptz,p_checks jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  attempt public.publication_evidence%ROWTYPE;
  asset jsonb; project jsonb; binding jsonb; connector text; body text;
BEGIN
  IF p_user IS NULL OR p_actor IS DISTINCT FROM p_user OR p_id IS NULL OR p_review IS NULL
    OR p_expected IS NULL OR p_expected<0 OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$'
    OR p_decision IS NULL OR p_decision NOT IN ('verified_absent','verified_live')
    OR p_outcome IS NULL OR p_outcome NOT IN ('started','unknown','published')
    OR p_checked_at IS NULL OR p_checked_at>clock_timestamp() OR p_checked_at<clock_timestamp()-interval '2 hours'
    THEN RAISE EXCEPTION 'invalid_publication_review'; END IF;
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF p_expected IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=p_user)
    THEN RAISE EXCEPTION 'publication_workspace_changed'; END IF;
  SELECT * INTO attempt FROM public.publication_evidence
    WHERE user_id=p_user AND project_id=p_project AND id=p_id AND asset_id=p_asset FOR UPDATE;
  IF NOT FOUND OR attempt.version_hash IS DISTINCT FROM p_hash OR attempt.outcome IS DISTINCT FROM p_outcome
    OR attempt.snapshot->>'projectId' IS DISTINCT FROM p_project OR attempt.snapshot->>'assetId' IS DISTINCT FROM p_asset
    OR attempt.snapshot#>>'{version,hash}' IS DISTINCT FROM p_hash
    OR p_checked_at<coalesce(attempt.finished_at,attempt.started_at)
    THEN RAISE EXCEPTION 'publication_review_changed'; END IF;
  -- A timeout is never proof of absence. Do not review a recent in-flight
  -- attempt or release it merely because the scheduler reaped its queue row.
  IF (p_outcome='started' AND attempt.started_at>p_checked_at-interval '15 minutes')
    OR EXISTS (SELECT 1 FROM public.scheduled_publishes WHERE user_id=p_user
      AND project_id=p_project AND asset_id=p_asset AND status IN ('pending','publishing'))
    OR EXISTS (SELECT 1 FROM public.publication_send_holds h
      JOIN public.publication_evidence e ON e.user_id=h.user_id AND e.project_id=h.project_id AND e.id=h.attempt_id
      WHERE h.user_id=p_user AND h.project_id=p_project AND h.asset_id=p_asset
        AND h.attempt_id<>p_id AND e.outcome='started')
    THEN RAISE EXCEPTION 'publication_review_in_flight'; END IF;
  SELECT data INTO asset FROM public.workspace_entities
    WHERE user_id=p_user AND collection='content' AND entity_id=p_asset AND data->>'projectId'=p_project;
  IF NOT FOUND THEN RAISE EXCEPTION 'publication_asset_unavailable'; END IF;
  SELECT data INTO project FROM public.workspace_entities
    WHERE user_id=p_user AND collection='projects' AND entity_id=p_project;
  binding:=public.publication_dispatch_binding(asset,project);
  connector:=coalesce(project->>'connectorType','custom');
  body:=CASE WHEN attempt.snapshot#>>'{destination,connector}' IN ('wordpress','shopify')
    THEN attempt.snapshot->>'html' ELSE attempt.snapshot->>'markdown' END;
  IF body IS NULL OR p_checks IS DISTINCT FROM jsonb_build_object(
      'connectorHistoryChecked',true,'destinationChecked',true,'requestsDrained',true,
      'originalTargetChecked',true,
      'versionChecked',true,'workspaceBinding',binding,
      'savedBodyHash',encode(sha256(convert_to(body,'UTF8')),'hex'),
      'destinationResult',CASE WHEN p_decision='verified_live' THEN 'body_matches' ELSE 'no_effect' END)
    THEN RAISE EXCEPTION 'invalid_publication_verification'; END IF;
  IF p_decision='verified_live' AND (
      coalesce(asset->>'livePublishStatus','') NOT IN ('published','failed')
      OR (attempt.snapshot#>>'{destination,binding,targetHash}' IS NOT NULL AND
          attempt.snapshot#>>'{destination,binding,targetHash}' IS DISTINCT FROM binding->>'targetHash')
      OR (connector='custom' AND coalesce(asset->>'publishExternalId','')=''
        AND attempt.snapshot->>'slug' IS DISTINCT FROM coalesce(nullif(asset->>'publishSlug',''),asset->>'slug',''))
      OR coalesce(asset->>'liveUrl','') !~ '^https?://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$'
      OR connector IS DISTINCT FROM attempt.snapshot#>>'{destination,connector}'
      OR (connector='wordpress' AND asset->>'wordpressPostId' IS NULL)
      OR (connector='shopify' AND coalesce(asset->>'shopifyArticleGid','')=''))
    THEN RAISE EXCEPTION 'publication_identity_unconfirmed'; END IF;
  IF p_decision='verified_absent' AND p_outcome='published' AND asset->>'livePublishStatus'='published'
    THEN RAISE EXCEPTION 'publication_identity_unconfirmed'; END IF;
  -- Normalize only the immutable comparison value. No workspace edit occurs.
  -- p_checks retains the precise state actually observed by the owner.
  IF p_decision='verified_live' THEN
    binding:=public.publication_dispatch_binding(asset||'{"livePublishStatus":"published"}'::jsonb,project);
  END IF;
  INSERT INTO public.publication_send_reviews (
      user_id,project_id,asset_id,attempt_id,actor_id,review_id,version_hash,workspace_rev,
      prior_outcome,decision,checked_at,binding,checks)
    VALUES(p_user,p_project,p_asset,p_id,p_actor,p_review,p_hash,p_expected,p_outcome,p_decision,
      p_checked_at,binding,p_checks);
  DELETE FROM public.publication_send_holds WHERE user_id=p_user AND project_id=p_project
    AND asset_id=p_asset AND attempt_id=p_id;
  RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.review_publication_send(uuid,uuid,text,text,uuid,text,bigint,text,text,uuid,timestamptz,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.review_publication_send(uuid,uuid,text,text,uuid,text,bigint,text,text,uuid,timestamptz,jsonb)
  TO service_role;
