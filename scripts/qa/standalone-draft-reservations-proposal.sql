-- Private release candidate. Requires 20261228160000_publication_send_holds.
-- Pause standalone draft traffic and drain all old workers before cutover.
-- Never remove a reservation on a timeout. Never save content, endpoint URLs,
-- raw connector responses or credentials in this ledger.
CREATE TABLE public.standalone_draft_attempts (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text NOT NULL, asset_id text NOT NULL, attempt_id uuid NOT NULL,
  workspace_rev bigint NOT NULL CHECK (workspace_rev>=0),
  version_hash text NOT NULL CHECK (version_hash ~ '^[a-f0-9]{64}$'),
  connector text NOT NULL CHECK (connector IN ('custom','wordpress','shopify')),
  target_hash text NOT NULL CHECK (target_hash ~ '^[a-f0-9]{64}$'),
  previous_marker text NOT NULL CHECK (previous_marker ~ '^[a-f0-9]{64}$'),
  prior_id_hash text CHECK (prior_id_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','accepted','unknown')),
  adjudicated boolean NOT NULL DEFAULT false,
  receipt_hash text CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  PRIMARY KEY (user_id,attempt_id),
  CHECK ((state='reserved')=(finished_at IS NULL)),
  CHECK ((state='accepted')=(receipt_hash IS NOT NULL))
);
-- Asset IDs are unique per owner in workspace_entities. Preserve holds across
-- edits and project removal so moving or recreating an article cannot erase them.
CREATE UNIQUE INDEX standalone_draft_unfinished
  ON public.standalone_draft_attempts(user_id,asset_id) WHERE state IN ('reserved','unknown') AND NOT adjudicated;
CREATE INDEX standalone_draft_asset_history
  ON public.standalone_draft_attempts(user_id,asset_id,workspace_rev DESC,started_at DESC);
CREATE TABLE public.standalone_draft_reviews (
  user_id uuid NOT NULL, attempt_id uuid NOT NULL, actor_id uuid NOT NULL CHECK(actor_id=user_id),
  review_id uuid NOT NULL, decision text NOT NULL CHECK(decision IN ('verified_absent','verified_draft')),
  prior_outcome text NOT NULL CHECK(prior_outcome IN ('reserved','unknown')),
  checked_at timestamptz NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  workspace_rev bigint NOT NULL CHECK(workspace_rev>=0), receipt_hash text CHECK(receipt_hash ~ '^[a-f0-9]{64}$'),
  checks jsonb NOT NULL, PRIMARY KEY(user_id,attempt_id), UNIQUE(user_id,review_id),
  FOREIGN KEY (user_id,attempt_id) REFERENCES public.standalone_draft_attempts(user_id,attempt_id) ON DELETE CASCADE,
  CHECK ((decision='verified_draft')=(receipt_hash IS NOT NULL))
);
ALTER TABLE public.standalone_draft_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.standalone_draft_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.standalone_draft_attempts,public.standalone_draft_reviews
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.standalone_draft_digest(v text)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $$
  SELECT encode(sha256(convert_to(v,'UTF8')),'hex')
$$;

-- Canonical transport ID only. Custom receivers may return a preview URL
-- and no ID. Never copy that URL into the ledger.
CREATE FUNCTION public.standalone_draft_receipt(c text,external_id text)
RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT SET search_path='' AS $$
BEGIN
  IF c='wordpress' THEN
    IF external_id !~ '^[1-9][0-9]{0,15}$' THEN RETURN NULL; END IF;
    IF external_id::bigint>9007199254740991 THEN RETURN NULL; END IF;
  ELSIF c='shopify' THEN
    IF external_id !~ '^gid://shopify/Article/[1-9][0-9]{0,99}$' THEN RETURN NULL; END IF;
  ELSIF c='custom' THEN
    IF length(external_id)>500 OR external_id<>btrim(external_id)
      OR external_id ~ '[[:cntrl:]]' THEN RETURN NULL; END IF;
  ELSE RETURN NULL;
  END IF;
  RETURN public.standalone_draft_digest(c||chr(31)||external_id);
END; $$;

-- Project Setup stores the numeric Shopify blog ID. The transport and
-- a saved draft may use its equivalent global ID. Normalize only the new
-- ledger comparison. Existing approval hashes and live binding checks stay exact.
CREATE FUNCTION public.standalone_draft_target(a jsonb,p jsonb)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path='' AS $$
DECLARE scope text;
BEGIN
  IF p->>'connectorType'='shopify' THEN
    scope:=coalesce(nullif(a->>'shopifyBlogGid',''),p#>>'{shopify,defaultBlogId}','');
    IF scope ~ '^[1-9][0-9]*$' THEN
      a:=a||jsonb_build_object('shopifyBlogGid','gid://shopify/Blog/'||scope);
    END IF;
  END IF;
  RETURN public.publication_dispatch_binding(a,p)->>'targetHash';
END; $$;

-- A successful connector result is only an anchor. The workspace must now
-- have saved the matching destination, ID and a new draft receipt.
CREATE FUNCTION public.standalone_draft_saved(
  d public.standalone_draft_attempts,a jsonb,p jsonb,rev bigint)
RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path='' AS $$
DECLARE ref text; short_id text;
BEGIN
  IF rev IS NULL OR rev<=d.workspace_rev OR a->>'projectId' IS DISTINCT FROM d.project_id
    OR coalesce(p->>'connectorType','custom')<>d.connector
    OR public.standalone_draft_target(a,p) IS DISTINCT FROM d.target_hash
    OR a->>'publishStatus' IS DISTINCT FROM 'sent'
    OR coalesce(a->>'publishPlatform',d.connector)<>d.connector
    OR jsonb_typeof(a->'lastPublishedAt') IS DISTINCT FROM 'string'
    OR coalesce(a->>'lastPublishedAt','')=''
    OR public.standalone_draft_digest(a->>'lastPublishedAt')=d.previous_marker
    THEN RETURN NULL; END IF;
  IF d.connector='wordpress' THEN
    ref:=a->>'wordpressPostId';
    IF coalesce(a->>'publishExternalId',ref) IS DISTINCT FROM ref
       OR a ?| ARRAY['shopifyArticleGid','shopifyArticleId'] THEN RETURN NULL; END IF;
  ELSIF d.connector='shopify' THEN
    ref:=a->>'shopifyArticleGid';
    short_id:=regexp_replace(ref,'^gid://shopify/Article/','');
    IF coalesce(a->>'shopifyArticleId',short_id) IS DISTINCT FROM short_id
       OR coalesce(a->>'publishExternalId',short_id) NOT IN (short_id,ref)
       OR a ? 'wordpressPostId' THEN RETURN NULL; END IF;
  ELSE
    ref:=coalesce(a->>'publishExternalId','');
    IF a ?| ARRAY['wordpressPostId','shopifyArticleId','shopifyArticleGid']
       OR (a ? 'publishExternalId' AND jsonb_typeof(a->'publishExternalId') IS DISTINCT FROM 'string')
       OR (ref='' AND coalesce(a->>'publishedDraftUrl','') !~ '^https?://[^/[:space:]]+')
       THEN RETURN NULL; END IF;
  END IF;
  RETURN public.standalone_draft_receipt(d.connector,ref);
END; $$;

-- This predicate has no effect on the live publisher's existing checks.
-- It is an additional barrier for assets that have a standalone draft.
CREATE FUNCTION public.standalone_draft_clear(
  u uuid,project text,article text,a jsonb,p jsonb,rev bigint,for_live boolean)
RETURNS boolean LANGUAGE plpgsql SET search_path='' AS $$
DECLARE d public.standalone_draft_attempts%ROWTYPE; expected_receipt text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.standalone_draft_attempts t
    LEFT JOIN public.standalone_draft_reviews r USING(user_id,attempt_id)
    WHERE t.user_id=u AND t.asset_id=article AND (
      (t.state IN ('reserved','unknown') AND r.decision IS NULL)
      OR (t.project_id<>project AND r.decision IS DISTINCT FROM 'verified_absent')
      OR (r.decision IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.publication_approvals g WHERE g.user_id=u AND g.project_id=project
          AND g.asset_id=article AND g.approved AND g.updated_at>r.recorded_at
          AND to_jsonb(g)->>'delegate_actor_id' IS NULL
      ))
    )
  ) THEN RETURN false; END IF;
  SELECT t.* INTO d FROM public.standalone_draft_attempts t
    LEFT JOIN public.standalone_draft_reviews r USING(user_id,attempt_id)
    WHERE t.user_id=u AND t.asset_id=article AND t.project_id=project
      AND (t.state='accepted' OR r.decision='verified_draft')
    ORDER BY t.workspace_rev DESC,t.started_at DESC,t.attempt_id DESC LIMIT 1;
  IF NOT FOUND THEN RETURN true; END IF;
  IF NOT for_live AND d.connector<>'custom' THEN RETURN false; END IF;
  -- After a confirmed live receipt, the existing live receipt and review
  -- rules take over. Do not pin future live updates to an obsolete draft ID.
  IF for_live AND EXISTS (SELECT 1 FROM public.publication_evidence e
    WHERE e.user_id=u AND e.project_id=project AND e.asset_id=article
      AND e.outcome='published' AND e.started_at>d.started_at)
    THEN RETURN true; END IF;
  expected_receipt:=coalesce(d.receipt_hash,(SELECT r.receipt_hash FROM public.standalone_draft_reviews r
    WHERE r.user_id=u AND r.attempt_id=d.attempt_id AND r.decision='verified_draft'));
  RETURN expected_receipt IS NOT NULL AND
    public.standalone_draft_saved(d,a,p,rev) IS NOT DISTINCT FROM expected_receipt;
END; $$;

-- The live evidence table is project-scoped and its rows cascade on
-- removal of a project. Never reinterpret a later restore as a fresh CREATE.
-- Keep only an owner-scoped digest per affected asset, with no content,
-- destination, publication result, project name or review details.
CREATE TABLE public.retired_publication_assets (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  asset_hash text NOT NULL CHECK(asset_hash ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY(user_id,asset_hash)
);
ALTER TABLE public.retired_publication_assets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.retired_publication_assets FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.retire_publication_asset()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF OLD.outcome='rejected' AND OLD.finished_at IS NOT NULL AND OLD.outcome_data=
     '{"externalId":"","liveUrl":"","publishedAt":null,"verification":"connector_response_only"}'::jsonb
    THEN RETURN OLD; END IF;
  -- An account deletion must never recreate personal data or fail an FK.
  INSERT INTO public.retired_publication_assets(user_id,asset_hash)
    SELECT u.id,public.standalone_draft_digest(u.id::text||chr(31)||OLD.asset_id)
      FROM auth.users u WHERE u.id=OLD.user_id
    ON CONFLICT DO NOTHING;
  RETURN OLD;
END; $$;
CREATE TRIGGER retire_publication_asset BEFORE DELETE ON public.publication_evidence
  FOR EACH ROW EXECUTE FUNCTION public.retire_publication_asset();

CREATE FUNCTION public.publication_asset_retired(u uuid,article text)
RETURNS boolean LANGUAGE sql SET search_path='' AS $$
  SELECT EXISTS(SELECT 1 FROM public.retired_publication_assets r
    WHERE r.user_id=u AND r.asset_hash=public.standalone_draft_digest(u::text||chr(31)||article))
$$;

CREATE FUNCTION public.standalone_draft_history_clear(u uuid,article text)
RETURNS boolean LANGUAGE sql SET search_path='' AS $$
  SELECT NOT public.publication_asset_retired(u,article)
    AND NOT EXISTS(SELECT 1 FROM public.scheduled_publishes q
    WHERE q.user_id=u AND q.asset_id=article AND q.status IS DISTINCT FROM 'cancelled')
    AND NOT EXISTS(SELECT 1 FROM public.publication_send_holds h WHERE h.user_id=u AND h.asset_id=article)
    AND NOT EXISTS(SELECT 1 FROM public.publication_evidence e WHERE e.user_id=u AND e.asset_id=article
      AND (e.outcome<>'rejected' OR e.finished_at IS NULL OR e.outcome_data IS DISTINCT FROM
        '{"externalId":"","liveUrl":"","publishedAt":null,"verification":"connector_response_only"}'::jsonb))
$$;

CREATE FUNCTION public.standalone_draft_clean(a jsonb,c text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT a IS NOT NULL AND coalesce(a->>'livePublishStatus','notPublished')='notPublished'
    AND coalesce(a->>'scheduledPublishStatus','cancelled')='cancelled'
    AND NOT (a ?| ARRAY['scheduledPublishQueueId','scheduledPublishAt','scheduledPublishedUpdate',
      'scheduledUpdateFailure','wordpressPostId','shopifyArticleId','shopifyArticleGid','shopifyStatus'])
    AND concat(a->>'liveUrl',a->>'republishTargetUrl',a->>'livePublishedAt',a->>'livePublishAttemptedAt',
      a->>'livePublishError',a->>'autoPublishAttemptedAt',a->>'autoPublishError',a->>'scheduledPublishError',
      a->>'sourceHeldPublishAt',a->>'lastPublishError')=''
    AND ((coalesce(a->>'publishStatus','notSent')='notSent'
        AND NOT (a ?| ARRAY['publishExternalId','publishPlatform'])
        AND concat(a->>'lastPublishedAt',a->>'publishedDraftUrl')='')
      OR (c='custom' AND a->>'publishStatus'='sent'
        AND coalesce(a->>'publishPlatform','custom')='custom'
        AND (NOT (a ? 'publishExternalId') OR (jsonb_typeof(a->'publishExternalId')='string'
          AND a->>'publishExternalId'<>'' AND public.standalone_draft_receipt(c,a->>'publishExternalId') IS NOT NULL))))
$$;

-- Lock in the same order as workspace writes and live admission. These RPCs
-- require statement snapshots that see the winner after a contended row lock.
-- A successful call is permission for exactly one immediate transport attempt.
CREATE FUNCTION public.reserve_standalone_draft(
  p_user uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_expected bigint,
  p_connector text,p_binding jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a jsonb; p jsonb; expected_binding jsonb; n integer;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed'
    OR p_user IS NULL OR p_project IS NULL OR p_id IS NULL OR p_hash IS NULL OR p_hash !~ '^[a-f0-9]{64}$'
    OR p_expected IS NULL OR p_expected<0 OR p_connector IS NULL OR p_connector NOT IN ('wordpress','shopify','custom')
    OR p_asset IS NULL OR length(p_asset) NOT BETWEEN 1 AND 128 OR p_asset<>btrim(p_asset)
    OR p_asset ~ '[[:cntrl:]]' OR p_binding IS NULL THEN RETURN false; END IF;
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF p_expected IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=p_user)
    OR EXISTS(SELECT 1 FROM public.standalone_draft_attempts WHERE user_id=p_user AND attempt_id=p_id)
    THEN RETURN false; END IF;
  SELECT data INTO p FROM public.workspace_entities
    WHERE user_id=p_user AND collection='projects' AND entity_id=p_project;
  SELECT data INTO a FROM public.workspace_entities
    WHERE user_id=p_user AND collection='content' AND entity_id=p_asset AND data->>'projectId'=p_project;
  IF NOT FOUND OR coalesce(a->>'id',p_asset)<>p_asset OR coalesce(p->>'id',p_project)<>p_project
    OR coalesce(a->>'status','') NOT IN ('Approved','Exported')
    OR coalesce(p->>'publishMode','draftOnly') NOT IN ('manualLive','autoPublishApproved','draftOnly')
    OR coalesce(p->>'connectorType','custom')<>p_connector
    OR (p_connector='wordpress' AND coalesce(p#>>'{wordpress,siteUrl}','')='')
    OR (p_connector='shopify' AND coalesce(p#>>'{shopify,shopDomain}','')='')
    OR (p_connector='custom' AND coalesce(p->>'publishEndpoint','')='')
    OR public.standalone_draft_clean(a,p_connector) IS NOT TRUE THEN RETURN false; END IF;
  expected_binding:=public.publication_dispatch_binding(a,p);
  IF p_binding IS DISTINCT FROM expected_binding
    OR public.standalone_draft_history_clear(p_user,p_asset) IS NOT TRUE
    OR public.standalone_draft_clear(p_user,p_project,p_asset,a,p,p_expected,false) IS NOT TRUE
    OR public.read_publication_approval(p_user,p_project,p_asset,p_hash) IS NOT TRUE
    THEN RETURN false; END IF;
  INSERT INTO public.standalone_draft_attempts(user_id,project_id,asset_id,attempt_id,
    workspace_rev,version_hash,connector,target_hash,previous_marker,prior_id_hash)
  VALUES(p_user,p_project,p_asset,p_id,p_expected,p_hash,p_connector,public.standalone_draft_target(a,p),
    public.standalone_draft_digest(coalesce(a->>'lastPublishedAt','')),
    public.standalone_draft_receipt(p_connector,a->>'publishExternalId')) ON CONFLICT DO NOTHING;
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN n=1;
END; $$;

-- Recording does not re-authorize a send. A late receipt is about the stored
-- attempt, even when the workspace or approval changed during delivery.
CREATE FUNCTION public.finish_standalone_draft(
  p_user uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_outcome text,p_external text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d public.standalone_draft_attempts%ROWTYPE; h text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('accepted','unknown')
    OR (p_outcome='unknown' AND p_external IS NOT NULL) THEN RETURN false; END IF;
  SELECT * INTO d FROM public.standalone_draft_attempts
    WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset AND attempt_id=p_id FOR UPDATE;
  IF NOT FOUND OR d.version_hash IS DISTINCT FROM p_hash OR d.adjudicated THEN RETURN false; END IF;
  IF p_outcome='accepted' THEN
    h:=public.standalone_draft_receipt(d.connector,p_external);
    IF h IS NULL OR (d.prior_id_hash IS NOT NULL AND d.prior_id_hash<>h) THEN RETURN false; END IF;
  END IF;
  IF d.state<>'reserved' THEN
    RETURN d.state=p_outcome AND d.receipt_hash IS NOT DISTINCT FROM h;
  END IF;
  UPDATE public.standalone_draft_attempts SET state=p_outcome,receipt_hash=h,finished_at=clock_timestamp()
    WHERE user_id=p_user AND attempt_id=p_id;
  RETURN true;
END; $$;

-- This trigger runs inside the existing live evidence transaction. Rejecting
-- here rolls back all parts of admission, including any prior hold cleanup.
CREATE FUNCTION public.standalone_draft_guard_live()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a jsonb; p jsonb; rev bigint;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  SELECT m.rev INTO rev FROM public.workspace_meta m WHERE m.user_id=NEW.user_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  IF public.publication_asset_retired(NEW.user_id,NEW.asset_id) THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.standalone_draft_attempts
    WHERE user_id=NEW.user_id AND asset_id=NEW.asset_id) THEN RETURN NEW; END IF;
  SELECT data INTO a FROM public.workspace_entities
    WHERE user_id=NEW.user_id AND collection='content' AND entity_id=NEW.asset_id AND data->>'projectId'=NEW.project_id;
  SELECT data INTO p FROM public.workspace_entities
    WHERE user_id=NEW.user_id AND collection='projects' AND entity_id=NEW.project_id;
  IF a IS NULL OR p IS NULL
    OR public.standalone_draft_clear(NEW.user_id,NEW.project_id,NEW.asset_id,a,p,rev,true) IS NOT TRUE
    THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER standalone_draft_guard_live BEFORE INSERT ON public.publication_evidence
  FOR EACH ROW EXECUTE FUNCTION public.standalone_draft_guard_live();

-- The scheduling RPCs take the workspace lock first. Check both directions:
-- a new booking cannot strand a held draft behind a failed queue row.
-- Do not take workspace locks in cron's multi-owner claim path or change
-- cancellation, cleanup or review of a booking already in the queue.
CREATE FUNCTION public.standalone_draft_guard_booking()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a jsonb; p jsonb; rev bigint;
BEGIN
  IF NEW.status NOT IN ('pending','publishing','review_required') THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND OLD.status IN ('pending','publishing','review_required')
    AND NEW.user_id=OLD.user_id AND NEW.project_id=OLD.project_id AND NEW.asset_id=OLD.asset_id
    THEN RETURN NEW; END IF;
  IF current_setting('transaction_isolation')<>'read committed' THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  IF TG_OP='UPDATE' THEN
    -- The queue row is locked already. Do not wait in reverse order on its owner.
    SELECT m.rev INTO rev FROM public.workspace_meta m WHERE m.user_id=NEW.user_id FOR UPDATE NOWAIT;
  ELSE
    SELECT m.rev INTO rev FROM public.workspace_meta m WHERE m.user_id=NEW.user_id FOR UPDATE;
  END IF;
  IF public.publication_asset_retired(NEW.user_id,NEW.asset_id) THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  IF NOT EXISTS(SELECT 1 FROM public.standalone_draft_attempts
    WHERE user_id=NEW.user_id AND asset_id=NEW.asset_id) THEN RETURN NEW; END IF;
  SELECT data INTO a FROM public.workspace_entities
    WHERE user_id=NEW.user_id AND collection='content' AND entity_id=NEW.asset_id AND data->>'projectId'=NEW.project_id;
  SELECT data INTO p FROM public.workspace_entities
    WHERE user_id=NEW.user_id AND collection='projects' AND entity_id=NEW.project_id;
  IF rev IS NULL OR a IS NULL OR p IS NULL
    OR public.standalone_draft_clear(NEW.user_id,NEW.project_id,NEW.asset_id,a,p,rev,true) IS NOT TRUE
    THEN RAISE EXCEPTION 'standalone_draft_held'; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER guard_standalone_draft_queue BEFORE INSERT OR UPDATE OF user_id,project_id,asset_id,status
  ON public.scheduled_publishes FOR EACH ROW EXECUTE FUNCTION public.standalone_draft_guard_booking();

-- Operator only. Verify the original destination and connector logs, drain
-- in-flight requests and independently match the original version first.
-- A service acting for the authenticated owner supplies the independent review ID.
-- This function cannot send, repair the workspace or issue an approval.
CREATE FUNCTION public.review_standalone_draft(
  p_user uuid,p_actor uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_expected bigint,
  p_outcome text,p_decision text,p_review uuid,p_checked_at timestamptz,p_checks jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d public.standalone_draft_attempts%ROWTYPE; a jsonb; p jsonb; b jsonb; h text;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed'
    OR p_user IS NULL OR p_actor IS DISTINCT FROM p_user OR p_id IS NULL OR p_review IS NULL OR p_id=p_review
    OR p_expected IS NULL OR p_expected<0 OR p_outcome IS NULL OR p_outcome NOT IN ('reserved','unknown')
    OR p_decision IS NULL OR p_decision NOT IN ('verified_absent','verified_draft') OR p_checked_at IS NULL
    THEN RETURN false; END IF;
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF p_expected IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=p_user)
    OR EXISTS(SELECT 1 FROM public.standalone_draft_reviews WHERE user_id=p_user AND review_id=p_review)
    THEN RETURN false; END IF;
  SELECT * INTO d FROM public.standalone_draft_attempts WHERE user_id=p_user AND project_id=p_project
    AND asset_id=p_asset AND attempt_id=p_id FOR UPDATE;
  IF NOT FOUND OR d.adjudicated OR d.version_hash IS DISTINCT FROM p_hash OR d.state IS DISTINCT FROM p_outcome
    OR p_checked_at<coalesce(d.finished_at,d.started_at)+interval '15 minutes'
    OR p_checked_at>clock_timestamp() OR p_checked_at<clock_timestamp()-interval '2 hours'
    OR public.standalone_draft_history_clear(p_user,p_asset) IS NOT TRUE
    THEN RETURN false; END IF;
  SELECT data INTO p FROM public.workspace_entities WHERE user_id=p_user AND collection='projects' AND entity_id=p_project;
  SELECT data INTO a FROM public.workspace_entities WHERE user_id=p_user AND collection='content'
    AND entity_id=p_asset AND data->>'projectId'=p_project;
  IF NOT FOUND OR p_expected<d.workspace_rev OR coalesce(a->>'id',p_asset)<>p_asset
    OR coalesce(p->>'id',p_project)<>p_project OR coalesce(p->>'connectorType','custom')<>d.connector
    OR coalesce(a->>'livePublishStatus','notPublished')<>'notPublished'
    OR coalesce(a->>'scheduledPublishStatus','cancelled')<>'cancelled'
    OR concat(a->>'liveUrl',a->>'livePublishedAt',a->>'livePublishAttemptedAt',a->>'autoPublishAttemptedAt',
      a->>'republishTargetUrl',a->>'scheduledPublishQueueId',a->>'scheduledPublishAt',a->>'sourceHeldPublishAt')<>''
    OR a->>'shopifyStatus'='published' THEN RETURN false; END IF;
  b:=public.publication_dispatch_binding(a,p);
  IF d.target_hash IS DISTINCT FROM public.standalone_draft_target(a,p) OR p_checks IS DISTINCT FROM jsonb_build_object(
    'connectorHistoryChecked',true,'destinationChecked',true,'requestsDrained',true,
    'originalTargetChecked',true,'versionChecked',true,'workspaceBinding',b,
    'destinationResult',CASE WHEN p_decision='verified_absent' THEN 'no_effect' ELSE 'draft_matches' END)
    THEN RETURN false; END IF;
  IF p_decision='verified_absent' THEN
    IF coalesce(a->>'publishStatus','notSent')<>'notSent' OR public.standalone_draft_clean(a,d.connector) IS NOT TRUE
      OR d.prior_id_hash IS NOT NULL THEN RETURN false; END IF;
  ELSE
    h:=public.standalone_draft_saved(d,a,p,p_expected);
    IF h IS NULL OR (d.connector='custom' AND coalesce(a->>'publishExternalId','')='')
       OR (d.prior_id_hash IS NOT NULL AND d.prior_id_hash<>h) THEN RETURN false; END IF;
  END IF;
  INSERT INTO public.standalone_draft_reviews(user_id,attempt_id,actor_id,review_id,decision,prior_outcome,
    checked_at,workspace_rev,receipt_hash,checks)
    VALUES(p_user,p_id,p_actor,p_review,p_decision,p_outcome,p_checked_at,p_expected,h,p_checks);
  UPDATE public.standalone_draft_attempts SET adjudicated=true WHERE user_id=p_user AND attempt_id=p_id;
  RETURN true;
END; $$;

REVOKE ALL ON FUNCTION
  public.standalone_draft_digest(text),
  public.standalone_draft_target(jsonb,jsonb),
  public.retire_publication_asset(),
  public.publication_asset_retired(uuid,text),
  public.standalone_draft_receipt(text,text),
  public.standalone_draft_saved(public.standalone_draft_attempts,jsonb,jsonb,bigint),
  public.standalone_draft_clear(uuid,text,text,jsonb,jsonb,bigint,boolean),
  public.standalone_draft_history_clear(uuid,text),
  public.standalone_draft_clean(jsonb,text),
  public.standalone_draft_guard_live(),
  public.standalone_draft_guard_booking(),
  public.reserve_standalone_draft(uuid,text,text,uuid,text,bigint,text,jsonb),
  public.finish_standalone_draft(uuid,text,text,uuid,text,text,text),
  public.review_standalone_draft(uuid,uuid,text,text,uuid,text,bigint,text,text,uuid,timestamptz,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION
  public.reserve_standalone_draft(uuid,text,text,uuid,text,bigint,text,jsonb),
  public.finish_standalone_draft(uuid,text,text,uuid,text,text,text),
  public.review_standalone_draft(uuid,uuid,text,text,uuid,text,bigint,text,text,uuid,timestamptz,jsonb)
  TO service_role;
