-- Disposable fixture only, after lifecycle, record, disconnect and binding design.
BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture', true), '')
       NOT IN ('local-pglite','hosted-disposable-pg')
    OR has_function_privilege('service_role',
       'pilot_bound.authorized(uuid,text,text,uuid,text,text)', 'EXECUTE')
    OR has_function_privilege('service_role',
       'pilot_life.read_record(uuid,text,text,uuid,text,text,text)', 'EXECUTE')
  THEN RAISE EXCEPTION 'isolated bound fixture with private read helpers required'; END IF;
END;
$$;

-- Caller is the trusted service. Resolve owner, client, grant and project from the
-- connection independently. Only the tool and exact content selector are tool inputs.
CREATE FUNCTION pilot_bound.project_read(
  p_owner uuid, p_project text, p_client text, p_grant uuid,
  p_access_hash text, p_tool text, p_content_id text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_collection text;
  v_scope text;
  v_name text;
  v_choice record;
  v_tickets uuid[] := '{}';
  v_review jsonb;
  v_item jsonb;
  v_rows jsonb := '[]';
  v_bytes integer := 0;
  v_snapshot jsonb;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_owner IS NULL OR p_grant IS NULL
    OR p_project IS NULL OR p_project !~ '^[A-Za-z0-9_-]{1,64}$'
    OR p_client IS NULL OR p_client !~ '^[A-Za-z0-9_-]{1,128}$'
    OR p_access_hash IS NULL OR p_access_hash !~ '^[0-9a-f]{64}$'
  THEN RETURN NULL; END IF;

  -- Closed subset of TOOL_SCOPES. Every result also returns the project identity.
  CASE p_tool
    WHEN 'list_projects' THEN NULL;
    WHEN 'get_content','list_content' THEN
      v_collection := 'content'; v_scope := 'milo.content.read';
    WHEN 'list_opportunities' THEN
      v_collection := 'opportunities'; v_scope := 'milo.content.read';
    WHEN 'list_authority_opportunities' THEN
      v_collection := 'authorityOpportunities'; v_scope := 'milo.authority.read';
    ELSE RETURN NULL;
  END CASE;
  IF p_tool = 'get_content' THEN
    IF p_content_id IS NULL OR p_content_id !~ '^[A-Za-z0-9_-]{1,64}$' THEN RETURN NULL; END IF;
  ELSIF p_content_id IS NOT NULL THEN RETURN NULL; END IF;

  IF pilot_bound.authorized(p_owner,p_project,p_client,p_grant,p_access_hash,'milo.projects.read')
       IS NOT TRUE THEN RETURN NULL; END IF;
  IF v_collection IS NOT NULL AND (
    pilot_life.record_scope(v_collection) IS DISTINCT FROM v_scope OR
    pilot_bound.authorized(p_owner,p_project,p_client,p_grant,p_access_hash,v_scope) IS NOT TRUE
  ) THEN RETURN NULL; END IF;

  SELECT e.data->>'name' INTO v_name FROM public.workspace_entities e
    WHERE e.user_id=p_owner AND e.collection='projects' AND e.entity_id=p_project
      AND e.data->'id'=to_jsonb(p_project) AND jsonb_typeof(e.data->'name')='string'
    FOR SHARE NOWAIT;
  IF NOT FOUND OR length(v_name) NOT BETWEEN 1 AND 200 OR v_name !~ '[^[:space:]]'
    THEN RETURN NULL; END IF;
  v_snapshot := jsonb_build_object(
    'projects',jsonb_build_array(jsonb_build_object('id',p_project,'name',v_name)),
    'services','[]'::jsonb,'content','[]'::jsonb,'opportunities','[]'::jsonb,
    'audits','[]'::jsonb,'authorityOpportunities','[]'::jsonb);

  IF v_collection IS NOT NULL THEN
    -- Start with the grant's approved tickets, never enumerate workspace children.
    -- The partial unique index allows one open ticket per grant/collection/key.
    FOR v_choice IN
      SELECT r.ticket,r.entity_id FROM pilot_life.record_choice r
        WHERE r.grant_id=p_grant AND r.collection=v_collection
          AND r.approved_at IS NOT NULL AND r.closed_at IS NULL
          AND (p_content_id IS NULL OR r.entity_id=p_content_id)
        ORDER BY r.entity_id COLLATE "C" LIMIT 51 FOR SHARE NOWAIT
    LOOP
      IF cardinality(v_tickets)>=50 THEN RETURN NULL; END IF;
      v_tickets := array_append(v_tickets,v_choice.ticket);
      -- The pinned ticket cannot be swapped out between selection and the
      -- exact owner/project/scope, generation, alias and version checks.
      v_review := pilot_life.read_record(p_owner,p_project,p_client,p_grant,
                                         v_collection,v_choice.entity_id,v_scope);
      IF v_review->'id' IS DISTINCT FROM to_jsonb(v_choice.entity_id)
        OR v_review->'projectId' IS DISTINCT FROM to_jsonb(p_project)
        OR jsonb_typeof(v_review->'title') IS DISTINCT FROM 'string'
        OR length(v_review->>'title') NOT BETWEEN 1 AND 4000
        OR v_review->>'title' !~ '[^[:space:]]'
      THEN RETURN NULL; END IF;
      v_item := jsonb_build_object('id',v_choice.entity_id,'projectId',p_project,
                                   'title',v_review->>'title');
      IF p_tool='get_content' AND v_review ? 'markdown' THEN
        IF jsonb_typeof(v_review->'markdown') IS DISTINCT FROM 'string'
          OR octet_length(v_review->>'markdown')>100000 THEN RETURN NULL; END IF;
        v_item := v_item || jsonb_build_object('markdown',v_review->>'markdown');
      END IF;
      v_bytes := v_bytes + octet_length(v_item::text);
      IF v_bytes>131072 THEN RETURN NULL; END IF;
      v_rows := v_rows || jsonb_build_array(v_item);
    END LOOP;
    IF p_tool='get_content' AND cardinality(v_tickets)<>1 THEN RETURN NULL; END IF;
    -- Detect a newly approved ticket or changed membership during assembly.
    IF v_tickets IS DISTINCT FROM ARRAY(
      SELECT r.ticket FROM pilot_life.record_choice r
        WHERE r.grant_id=p_grant AND r.collection=v_collection
          AND r.approved_at IS NOT NULL AND r.closed_at IS NULL
          AND (p_content_id IS NULL OR r.entity_id=p_content_id)
        ORDER BY r.entity_id COLLATE "C" LIMIT 51
    ) THEN RETURN NULL; END IF;
    v_snapshot := jsonb_set(v_snapshot,ARRAY[v_collection],v_rows,false);
  END IF;

  -- A fresh statement after the parent lock catches conflicting project aliases
  -- even for list_projects or an empty list. Recheck expiry before returning.
  IF octet_length(v_snapshot::text)>131072 OR EXISTS (
    SELECT 1 FROM public.workspace_entities a WHERE a.user_id=p_owner
      AND a.collection='projects' AND a.entity_id<>p_project AND a.data->>'id'=p_project
  ) THEN RETURN NULL; END IF;
  IF pilot_bound.authorized(p_owner,p_project,p_client,p_grant,p_access_hash,'milo.projects.read')
       IS NOT TRUE THEN RETURN NULL; END IF;
  IF v_scope IS NOT NULL AND
    pilot_bound.authorized(p_owner,p_project,p_client,p_grant,p_access_hash,v_scope) IS NOT TRUE
  THEN RETURN NULL; END IF;
  RETURN v_snapshot;
END;
$$;

REVOKE ALL ON FUNCTION pilot_bound.project_read(uuid,text,text,uuid,text,text,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.project_read(uuid,text,text,uuid,text,text,text)
  TO service_role;
COMMIT;
