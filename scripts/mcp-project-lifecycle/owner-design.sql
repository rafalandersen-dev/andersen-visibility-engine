-- Disposable integration only, after projection-design.sql. No migration.
BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture',true),'') NOT IN
      ('local-pglite','hosted-disposable-pg')
    OR to_regprocedure('pilot_bound.project_read(uuid,text,text,uuid,text,text,text)') IS NULL
    -- Never inherit direct previews or approvals from an older fixture.
    OR EXISTS (SELECT FROM pilot_life.record_choice)
    OR has_function_privilege('service_role',
      'pilot_bound.authorized(uuid,text,text,uuid,text,text)','EXECUTE')
    OR has_function_privilege('service_role',
      'pilot_life.read_record(uuid,text,text,uuid,text,text,text)','EXECUTE')
  THEN RAISE EXCEPTION 'disposable project projection fixture required'; END IF;
END;
$$;

-- An owner controls one exact grant. Resolve the one unrotated current token
-- internally and pin the same credentials and project as the actual projection.
-- Serialize decisions for each pair so two inclusions cannot race a list limit.
CREATE FUNCTION pilot_bound.owner_context(p_owner uuid,p_grant uuid,p_collection text)
RETURNS TABLE(project_id text,project_name text,client_id text,client_name text,
              access_hash text,scope text,valid_until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  b pilot_bound.review;
  current_tokens text[];
  required text;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' OR p_collection IS NULL
    OR p_collection NOT IN ('content','opportunities','authorityOpportunities') THEN RETURN; END IF;
  required := CASE WHEN p_collection='authorityOpportunities' THEN 'milo.authority.read'
                   ELSE 'milo.content.read' END;
  IF pilot_life.record_scope(p_collection) IS DISTINCT FROM required THEN RETURN; END IF;
  SELECT x.* INTO b FROM pilot_bound.review x
    WHERE x.owner_id=p_owner AND x.grant_id=p_grant;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM pilot_disconnect.pair d
    WHERE d.owner_id=p_owner AND d.client_id=b.client_id AND d.generation=b.pair_generation
    FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN; END IF;
  current_tokens := ARRAY(
    SELECT i.access_hash FROM pilot_bound.issued i JOIN public.oauth_tokens t ON t.id=i.token_id
      WHERE i.grant_id=p_grant AND t.revoked_at IS NULL AND t.rotated_at IS NULL
        AND t.access_expires_at>clock_timestamp() LIMIT 2 FOR SHARE OF i,t NOWAIT
  );
  IF cardinality(current_tokens)<>1 THEN RETURN; END IF;
  access_hash := current_tokens[1];
  IF pilot_bound.authorized(p_owner,b.project_id,b.client_id,p_grant,access_hash,'milo.projects.read')
       IS NOT TRUE OR
     pilot_bound.authorized(p_owner,b.project_id,b.client_id,p_grant,access_hash,required)
       IS NOT TRUE THEN RETURN; END IF;
  project_id := b.project_id;
  project_name := b.project_name;
  client_id := b.client_id;
  client_name := b.client_name;
  scope := required;
  SELECT least(t.access_expires_at,b.grant_until) INTO valid_until
    FROM public.oauth_tokens t WHERE t.access_token_hash=current_tokens[1];
  IF valid_until>clock_timestamp() AND length(project_name) BETWEEN 1 AND 200
    AND length(client_name) BETWEEN 1 AND 200 AND project_name ~ '[^[:space:]]'
    AND client_name ~ '[^[:space:]]' THEN RETURN NEXT; END IF;
END;
$$;

-- Never return a full row or auto-approve a ticket. Match the exact subset of
-- project_read fields, including content markdown when present.
CREATE FUNCTION pilot_bound.preview(p_owner uuid,p_grant uuid,p_collection text,p_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE ctx record; choice jsonb; item jsonb; response jsonb;
BEGIN
  SELECT * INTO ctx FROM pilot_bound.owner_context(p_owner,p_grant,p_collection);
  IF NOT FOUND THEN RETURN NULL; END IF;
  choice := pilot_life.preview_record(p_owner,ctx.project_id,ctx.client_id,p_grant,p_collection,p_key);
  IF choice IS NULL THEN RETURN NULL; END IF;
  item := choice->'record';
  response := jsonb_build_object('ticket',choice->'ticket','grantId',p_grant,
    'projectId',ctx.project_id,'name',ctx.project_name,'clientId',ctx.client_id,
    'clientName',ctx.client_name,'collection',p_collection,'scope',ctx.scope,
    'record',item,'decideUntil',choice->'decideUntil','grantUntil',choice->'grantUntil');
  IF item->'id' IS DISTINCT FROM to_jsonb(p_key)
    OR item->'projectId' IS DISTINCT FROM to_jsonb(ctx.project_id)
    OR choice->>'scope' IS DISTINCT FROM ctx.scope
    OR jsonb_typeof(item->'title') IS DISTINCT FROM 'string'
    OR length(item->>'title') NOT BETWEEN 1 AND 4000 OR item->>'title' !~ '[^[:space:]]'
    OR (item - ARRAY['id','projectId','title','markdown']) <> '{}'::jsonb
    OR (item ? 'markdown' AND (p_collection<>'content'
        OR jsonb_typeof(item->'markdown') IS DISTINCT FROM 'string'
        OR octet_length(item->>'markdown')>100000))
    OR octet_length(response::text)>131072
    OR least((choice->>'decideUntil')::timestamptz,ctx.valid_until)<=clock_timestamp()
  THEN RAISE EXCEPTION USING ERRCODE='PX001'; END IF;
  RETURN response;
EXCEPTION WHEN SQLSTATE 'PX001' THEN
  -- Roll back the ticket too. A malformed preview must never block a retry.
  RETURN NULL;
END;
$$;

CREATE FUNCTION pilot_bound.decide(p_owner uuid,p_grant uuid,p_ticket uuid,p_include boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  r pilot_life.record_choice;
  ctx record;
  list_tool text;
  snapshot jsonb;
BEGIN
  IF p_include IS NULL THEN RETURN false; END IF;
  SELECT * INTO r FROM pilot_life.record_choice
    WHERE ticket=p_ticket AND owner_id=p_owner AND grant_id=p_grant
      AND closed_at IS NULL AND approved_at IS NULL AND decide_until>clock_timestamp();
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO ctx FROM pilot_bound.owner_context(p_owner,p_grant,r.collection);
  IF NOT FOUND OR r.project_id<>ctx.project_id OR r.scope<>ctx.scope THEN RETURN false; END IF;
  IF pilot_life.decide_record(p_owner,ctx.project_id,ctx.client_id,p_grant,
       r.collection,r.entity_id,p_ticket,p_include) IS NOT TRUE THEN RETURN false; END IF;
  IF p_include THEN
    -- Reuse the production-shaped projection, including its whole-list cap.
    -- An unreadable new item may not make previously shared items unavailable.
    list_tool := CASE r.collection WHEN 'content' THEN 'list_content'
      WHEN 'opportunities' THEN 'list_opportunities' ELSE 'list_authority_opportunities' END;
    snapshot := pilot_bound.project_read(p_owner,ctx.project_id,ctx.client_id,p_grant,
                                         ctx.access_hash,list_tool,NULL);
    IF snapshot IS NULL OR NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(snapshot->r.collection) entry
        WHERE entry->'id'=to_jsonb(r.entity_id)
    ) THEN RAISE EXCEPTION USING ERRCODE='PX001'; END IF;
    IF r.collection='content' AND pilot_bound.project_read(p_owner,ctx.project_id,ctx.client_id,
        p_grant,ctx.access_hash,'get_content',r.entity_id) IS NULL
      THEN RAISE EXCEPTION USING ERRCODE='PX001'; END IF;
  END IF;
  IF least(r.decide_until,ctx.valid_until)<=clock_timestamp()
    THEN RAISE EXCEPTION USING ERRCODE='PX001'; END IF;
  RETURN true;
EXCEPTION WHEN SQLSTATE 'PX001' THEN RETURN false;
END;
$$;

-- Reducing access must remain possible after account suspension, client
-- disablement, expiry, rotation, or loss of the original project.
CREATE FUNCTION pilot_bound.withdraw(p_owner uuid,p_grant uuid,p_ticket uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE client text;
BEGIN
  SELECT client_id INTO client FROM pilot_bound.review WHERE owner_id=p_owner AND grant_id=p_grant;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pilot_disconnect.lock_pair(p_owner,client);
  UPDATE pilot_life.record_choice SET closed_at=clock_timestamp()
    WHERE owner_id=p_owner AND grant_id=p_grant AND ticket=p_ticket AND closed_at IS NULL;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION pilot_bound.revoke(p_owner uuid,p_grant uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review; t timestamptz;
BEGIN
  SELECT * INTO b FROM pilot_bound.review WHERE owner_id=p_owner AND grant_id=p_grant;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pilot_disconnect.lock_pair(p_owner,b.client_id);
  IF pilot_life.close(p_owner,p_grant,true) IS NOT TRUE THEN RETURN false; END IF;
  t := clock_timestamp();
  UPDATE pilot_life.record_choice SET closed_at=t
    WHERE owner_id=p_owner AND grant_id=p_grant AND closed_at IS NULL;
  UPDATE public.oauth_authorization_codes SET consumed_at=t
    WHERE id=b.code_id AND user_id=p_owner AND client_id=b.client_id AND consumed_at IS NULL;
  UPDATE public.oauth_consents SET revoked_at=t
    WHERE id=b.consent_id AND user_id=p_owner AND client_id=b.client_id AND revoked_at IS NULL;
  UPDATE public.oauth_tokens tkn SET revoked_at=t FROM pilot_bound.issued i
    WHERE i.grant_id=p_grant AND tkn.id=i.token_id AND tkn.user_id=p_owner
      AND tkn.client_id=b.client_id AND tkn.revoked_at IS NULL;
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION pilot_life.preview_record(uuid,text,text,uuid,text,text),
  pilot_life.decide_record(uuid,text,text,uuid,text,text,uuid,boolean),
  pilot_life.revoke_record(uuid,uuid),pilot_bound.owner_context(uuid,uuid,text),
  pilot_bound.preview(uuid,uuid,text,text),pilot_bound.decide(uuid,uuid,uuid,boolean),
  pilot_bound.withdraw(uuid,uuid,uuid),pilot_bound.revoke(uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.preview(uuid,uuid,text,text),
  pilot_bound.decide(uuid,uuid,uuid,boolean),pilot_bound.withdraw(uuid,uuid,uuid),
  pilot_bound.revoke(uuid,uuid) TO service_role;
COMMIT;
