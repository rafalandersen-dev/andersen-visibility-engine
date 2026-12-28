// Only used by the synthetic study tests. The released command remains unchanged.
// Do not install this command in any hosted database.
import { readFileSync } from "node:fs";

const definition = readFileSync("supabase/migrations/20260920190000_citation_protocol.sql", "utf8");
const once = (s: string, start: string, end: string) => {
  const lo = s.indexOf(start),
    hi = s.indexOf(end, lo);
  if (lo < 0 || hi <= lo || s.indexOf(start, lo + start.length) >= 0)
    throw Error("re-review lock definition");
  return s.slice(lo, hi);
};
const original = once(
  definition,
  "CREATE FUNCTION public.lock_citation_panel(",
  "-- Approve one brand diagnostic run",
);
const signature =
  "public.lock_citation_panel(p_user uuid,p_project text,p_panel uuid,p_expected integer)";
const guard = once(
  original,
  "  -- v1 is ONE immutable approved discovery baseline",
  "  -- Locking CONSUMES",
);
const transition = `
  -- This experiment supports one explicit handover only. No fallback to a latest panel.
  IF p_prior IS NULL OR p_prior_version IS NULL OR p_expected NOT BETWEEN 1 AND 999 OR
     p_prior=p_panel OR draft->>'kind' IS DISTINCT FROM 'discovery' OR
     draft->>'status' IS DISTINCT FROM 'draft' OR
     public.citation_ctx_run(draft->>'panelId') IS DISTINCT FROM p_panel OR
     (draft->>'version')::integer IS DISTINCT FROM p_expected OR
     draft->'approval' IS DISTINCT FROM 'null'::jsonb OR
     draft IS DISTINCT FROM p_reviewed THEN RAISE EXCEPTION 'study_review_changed'; END IF;
  -- Test-only comparison after the owner lock. Do not equate the preflight
  -- and write snapshots on ID, revision and text alone after prompt removal.
  IF p_reviewed_bindings IS NULL OR p_reviewed_bindings IS DISTINCT FROM (
    SELECT jsonb_agg(jsonb_build_object('createdAt',pr.created_at,'language',pr.data->>'language') ORDER BY t.i)
      FROM jsonb_array_elements(draft->'questions') WITH ORDINALITY AS t(q,i)
      JOIN public.ai_visibility_prompts pr ON pr.user_id=p_user AND pr.project_id=p_project
       AND pr.id=(q->>'promptId')::uuid AND pr.revision=(q->>'promptRevision')::integer
  ) THEN RAISE EXCEPTION 'study_binding_changed'; END IF;
  -- The second read must see the transaction that previously held the owner lock.
  IF current_setting('transaction_isolation') <> 'read committed'
    THEN RAISE EXCEPTION 'study_fresh_snapshot_required'; END IF;
  -- Apply the panel's label policy to the saved prompt and question again.
  -- No guessing at regions. The upper and lower boundaries have to agree.
  IF public.lab_language(draft->>'questionLanguage') IS NULL OR EXISTS(
    SELECT 1 FROM jsonb_array_elements(draft->'questions') AS t(q)
    JOIN public.ai_visibility_prompts pr ON pr.user_id=p_user AND pr.project_id=p_project
      AND pr.id=(q->>'promptId')::uuid AND pr.revision=(q->>'promptRevision')::integer
    WHERE public.lab_language(draft->>'questionLanguage') IS DISTINCT FROM public.lab_language(pr.data->>'language')
      OR public.lab_language(draft->>'questionLanguage') IS DISTINCT FROM public.lab_language(q->>'language')
  ) THEN RAISE EXCEPTION 'study_language_changed'; END IF;
  IF (SELECT count(*) FROM public.citation_panels
      WHERE user_id=p_user AND project_id=p_project AND
      document->>'status'='locked' AND document->>'kind'='discovery')<>1 OR
     EXISTS (SELECT 1 FROM public.lab_transition WHERE user_id=p_user AND project_id=p_project)
     THEN RAISE EXCEPTION 'study_history_ambiguous'; END IF;
  SELECT document INTO prior_doc FROM public.citation_panels
    WHERE user_id=p_user AND project_id=p_project AND panel_id=p_prior AND version=p_prior_version
      AND document->>'status'='locked' AND document->>'kind'='discovery';
  IF prior_doc IS NULL OR prior_doc IS DISTINCT FROM p_prior_reviewed OR
     (prior_doc->>'version')::integer IS DISTINCT FROM p_prior_version OR
     public.citation_ctx_run(prior_doc->>'panelId') IS DISTINCT FROM p_prior OR
     public.citation_ctx_run(prior_doc#>>'{approval,approvedBy}') IS DISTINCT FROM p_user OR
     public.citation_ts_ms(prior_doc#>>'{approval,approvedAt}') IS NULL OR
     (prior_doc - ARRAY['panelId','version','approval','status','schedule']) IS DISTINCT FROM
     (draft - ARRAY['panelId','version','approval','status','schedule'])
     THEN RAISE EXCEPTION 'study_method_changed'; END IF;
  IF prior_doc#>>'{schedule,timezone}' IS DISTINCT FROM 'Europe/Stockholm' OR
     jsonb_array_length(prior_doc#>'{schedule,slots}') IS DISTINCT FROM 4 OR
     (SELECT count(*) FROM jsonb_array_elements(prior_doc#>'{schedule,slots}') WITH ORDINALITY t(s,i)
      WHERE (s->>'round')::integer=i AND public.citation_ts_ms(s->>'intendedAt') BETWEEN
      public.citation_ts_ms(prior_doc#>>'{approval,approvedAt}') AND clock_timestamp())<>4
     THEN RAISE EXCEPTION 'study_rounds_open'; END IF;
  -- Test each final wall-clock boundary in Stockholm. A skipped hour has
  -- no corresponding instant and a repeated hour has two. Neither is usable.
  IF EXISTS (
    SELECT 1 FROM (VALUES (prior_doc),(draft)) AS doc(v)
    CROSS JOIN LATERAL (
      SELECT (public.citation_ts_ms(s->>'intendedAt') AT TIME ZONE 'Europe/Stockholm')
          + interval '7 days' AS target
      FROM jsonb_array_elements(doc.v#>'{schedule,slots}') AS slots(s)
      WHERE (s->>'round')::integer=4
    ) AS cutoff
    WHERE (SELECT count(*) FROM generate_series(-1,1) AS offsets(n)
      WHERE (((cutoff.target AT TIME ZONE 'Europe/Stockholm')+n*interval '1 hour')
             AT TIME ZONE 'Europe/Stockholm')=cutoff.target) <> 1
  ) THEN RAISE EXCEPTION 'study_boundary_invalid'; END IF;
  -- Keep the last observation window open for the full local week, including a DST change.
  IF EXISTS(
    SELECT 1 FROM jsonb_array_elements(prior_doc#>'{schedule,slots}') WITH ORDINALITY t(s,i)
    WHERE (public.citation_ts_ms(s->>'intendedAt') AT TIME ZONE 'Europe/Stockholm') IS DISTINCT FROM
      (public.citation_ts_ms(prior_doc#>>'{schedule,slots,0,intendedAt}') AT TIME ZONE 'Europe/Stockholm') + ((i-1)*interval '7 days')
  ) THEN RAISE EXCEPTION 'study_bad_prior_cadence'; END IF;
  IF (((public.citation_ts_ms(prior_doc#>>'{schedule,slots,3,intendedAt}') AT TIME ZONE 'Europe/Stockholm') + interval '7 days')
      AT TIME ZONE 'Europe/Stockholm') > clock_timestamp() THEN RAISE EXCEPTION 'study_final_week_open'; END IF;
  -- The existing one-hundred-row project limit includes corrections and general answers.
  IF (SELECT count(*) FROM public.ai_answer_evidence WHERE user_id=p_user AND project_id=p_project)>60
     THEN RAISE EXCEPTION 'study_insufficient_capacity'; END IF;
  IF EXISTS(SELECT 1 FROM public.citation_panels WHERE user_id=p_user AND project_id=p_project
      AND panel_id=p_panel AND document->>'status'='locked')
   OR EXISTS(SELECT 1 FROM public.citation_capture_tombstones WHERE user_id=p_user AND project_id=p_project AND panel_id=p_panel)
   OR EXISTS(SELECT 1 FROM public.ai_answer_evidence WHERE user_id=p_user AND project_id=p_project AND
     public.citation_ctx_run(document#>>'{input,captureContext,panelId}')=p_panel)
     THEN RAISE EXCEPTION 'study_reused_identity'; END IF;
`;
export const rehearsalSql =
  `
DO $isolated$
BEGIN
 IF inet_server_addr() IS NOT NULL OR NOT (
   version() LIKE '%PGlite%' OR
   (current_setting('listen_addresses') = '' AND
    current_setting('data_directory') ~ '^/tmp/milo-study-pg-[A-Za-z0-9._-]+/data$'))
 THEN RAISE EXCEPTION 'study_isolation_required'; END IF;
END;
$isolated$;
CREATE FUNCTION public.lab_language(label text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT SET search_path='' AS $lang$
 SELECT CASE key
    WHEN 'english' THEN 'en'
    WHEN 'swedish' THEN 'sv' WHEN 'svenska' THEN 'sv'
    WHEN 'polish' THEN 'pl' WHEN 'polski' THEN 'pl'
    WHEN 'danish' THEN 'da' WHEN 'dansk' THEN 'da'
    ELSE nullif(key,'') END
 FROM (SELECT lower(btrim(label)) AS key) AS canonical;
$lang$;
REVOKE ALL ON FUNCTION public.lab_language(text) FROM PUBLIC,anon,authenticated,service_role;
CREATE TABLE public.lab_transition(
  user_id uuid NOT NULL, project_id text NOT NULL, prior_panel uuid NOT NULL, prior_version int NOT NULL,
  active_panel uuid NOT NULL, active_version int NOT NULL, approved_at timestamptz NOT NULL,
  PRIMARY KEY (user_id,project_id), CHECK(prior_panel<>active_panel),
  FOREIGN KEY(user_id,project_id,prior_panel,prior_version) REFERENCES public.citation_panels ON DELETE CASCADE,
  FOREIGN KEY(user_id,project_id,active_panel,active_version) REFERENCES public.citation_panels ON DELETE CASCADE
);
ALTER TABLE public.lab_transition ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.lab_transition FROM PUBLIC, anon, authenticated, service_role;
` +
  original
    .replace(
      signature,
      "public.lab_restart(p_user uuid,p_project text,p_panel uuid,p_expected integer,p_prior uuid,p_prior_version integer,p_reviewed jsonb,p_prior_reviewed jsonb,p_reviewed_bindings jsonb)",
    )
    .replace("DECLARE draft jsonb;", "DECLARE prior_doc jsonb; draft jsonb;")
    .replace(guard, transition)
    .replace(
      "RETURN locked;",
      `
 INSERT INTO public.lab_transition VALUES (p_user,p_project,p_prior,p_prior_version,p_panel,p_expected+1,v_now);
 RETURN locked;`,
    ) +
  `
REVOKE ALL ON FUNCTION public.lab_restart(uuid,text,uuid,integer,uuid,integer,jsonb,jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- A stale screen or correction cannot add to a retired panel. Erasure remains possible.
CREATE FUNCTION public.lab_guard() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c jsonb := NEW.document#>'{input,captureContext}'; gate public.lab_transition%ROWTYPE;
BEGIN
 IF current_setting('transaction_isolation') <> 'read committed' AND
  (c IS NOT NULL AND c <> 'null'::jsonb OR NEW.supersedes_id IS NOT NULL)
   THEN RAISE EXCEPTION 'study_fresh_snapshot_required'; END IF;
 PERFORM 1 FROM public.workspace_meta WHERE user_id=NEW.user_id FOR UPDATE;
 IF NOT FOUND AND EXISTS(SELECT 1 FROM public.lab_transition WHERE user_id=NEW.user_id AND project_id=NEW.project_id) THEN RAISE EXCEPTION 'workspace_absent'; END IF;
 SELECT * INTO gate FROM public.lab_transition WHERE user_id=NEW.user_id AND project_id=NEW.project_id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF NEW.supersedes_id IS NOT NULL AND EXISTS(
    SELECT 1 FROM public.ai_answer_evidence e WHERE e.user_id=NEW.user_id AND e.project_id=NEW.project_id
      AND e.id=NEW.supersedes_id AND
      (public.citation_ctx_run(e.document#>>'{input,captureContext,panelId}') IS DISTINCT FROM public.citation_ctx_run(c->>'panelId')
       OR e.document#>>'{input,captureContext,panelVersion}' IS DISTINCT FROM c->>'panelVersion'))
   THEN RAISE EXCEPTION 'study_correction_mismatch'; END IF;
 IF c IS NULL OR c='null'::jsonb THEN RETURN NEW; END IF;
 IF public.citation_ctx_run(c->>'panelId')=gate.prior_panel THEN RAISE EXCEPTION 'study_retired'; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.citation_panels p WHERE p.user_id=NEW.user_id AND p.project_id=NEW.project_id
    AND p.panel_id=public.citation_ctx_run(c->>'panelId') AND p.version=(c->>'panelVersion')::int
    AND p.document->>'status'='locked' AND (p.document->>'kind'='brand' OR
     (p.document->>'kind'='discovery' AND p.panel_id=gate.active_panel AND p.version=gate.active_version)))
   THEN RAISE EXCEPTION 'study_capture_mismatch'; END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.lab_guard() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER lab_guard BEFORE INSERT ON public.ai_answer_evidence FOR EACH ROW EXECUTE FUNCTION public.lab_guard();
-- Deleting a single mapped panel would wrongly reactivate its sibling. Keep project erasure intact.
CREATE FUNCTION public.lab_protect_panel() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM public.workspace_entities WHERE user_id=OLD.user_id AND collection='projects' AND entity_id=OLD.project_id)
    AND EXISTS(SELECT 1 FROM public.lab_transition WHERE user_id=OLD.user_id AND project_id=OLD.project_id
          AND ((prior_panel=OLD.panel_id AND prior_version=OLD.version) OR (active_panel=OLD.panel_id AND active_version=OLD.version)))
 THEN RAISE EXCEPTION 'study_mapped_panel'; END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.lab_protect_panel() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER lab_protect_panel BEFORE DELETE OR UPDATE ON public.citation_panels FOR EACH ROW EXECUTE FUNCTION public.lab_protect_panel();
`;
