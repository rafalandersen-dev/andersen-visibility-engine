-- Optional disposable owner-management overlay after isolatedDesign().
BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture',true),'') NOT IN
      ('local-pglite','hosted-disposable-pg')
    OR to_regclass('pilot_oauth.oauth_authorization_requests') IS NULL
    OR to_regprocedure('pilot_bound.withdraw(uuid,uuid,uuid)') IS NULL
    OR to_regprocedure('pilot_bound.revoke(uuid,uuid)') IS NULL
    OR has_table_privilege('service_role','pilot_bound.review','SELECT')
    OR has_table_privilege('service_role','pilot_life.record_choice','SELECT')
  THEN RAISE EXCEPTION 'isolated owner fixture required'; END IF;
END;
$$;

-- The authenticated owner is supplied by the service. These are historical
-- approvals, not a way to resolve an access credential. Never join to live
-- account, client, token or project status to decide what may be withdrawn.
CREATE FUNCTION pilot_bound.connections(p_owner uuid,p_after uuid,p_limit int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE items jsonb; cursor_id uuid;
BEGIN
  IF p_owner IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50 THEN RETURN NULL; END IF;
  -- A closed cursor still identifies a position if revoked between pages.
  IF p_after IS NOT NULL AND NOT EXISTS (
    SELECT FROM pilot_bound.review b WHERE b.owner_id=p_owner AND b.grant_id=p_after
      AND b.resource='https://milogrowth.com/api/mcp/project'
  ) THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'grantId',g.grant_id,'projectId',g.project_id,'name',g.project_name,
      'clientId',g.client_id,'clientName',g.client_name,'scope',g.scope,'grantUntil',g.grant_until
    ) ORDER BY g.grant_id),'[]'::jsonb) INTO items
    FROM (
      SELECT b.grant_id,b.project_id,b.project_name,b.client_id,b.client_name,b.scope,b.grant_until
      FROM pilot_bound.review b JOIN pilot_life.choice c ON c.grant_id=b.grant_id
        AND c.handle=b.handle AND c.owner_id=b.owner_id AND c.project_id=b.project_id
        AND c.client_id=b.client_id AND c.generation=b.project_generation
      WHERE b.owner_id=p_owner AND c.closed_at IS NULL AND b.approved_at IS NOT NULL
        AND b.resource='https://milogrowth.com/api/mcp/project'
        AND (p_after IS NULL OR b.grant_id>p_after)
      ORDER BY b.grant_id LIMIT p_limit+1
    ) g;
  IF jsonb_array_length(items)>p_limit THEN
    items := items - p_limit;
    cursor_id := (items->-1->>'grantId')::uuid;
  END IF;
  RETURN jsonb_build_object('ownerId',p_owner,'after',p_after,'connections',items,'next',cursor_id);
END;
$$;

-- Every open ticket can be cancelled or withdrawn, including a pending review
-- whose decision deadline has elapsed. No title, digest or record body is read.
CREATE FUNCTION pilot_bound.tickets(p_owner uuid,p_grant uuid,p_after uuid,p_limit int)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path='' AS $$
DECLARE items jsonb; cursor_id uuid; project text; generation_id uuid;
BEGIN
  IF p_owner IS NULL OR p_grant IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 50
    THEN RETURN NULL; END IF;
  SELECT b.project_id,b.project_generation INTO project,generation_id
    FROM pilot_bound.review b JOIN pilot_life.choice c ON c.grant_id=b.grant_id
      AND c.handle=b.handle AND c.owner_id=b.owner_id AND c.project_id=b.project_id
      AND c.client_id=b.client_id AND c.generation=b.project_generation
    WHERE b.owner_id=p_owner AND b.grant_id=p_grant AND c.closed_at IS NULL
      AND b.approved_at IS NOT NULL AND b.resource='https://milogrowth.com/api/mcp/project';
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_after IS NOT NULL AND NOT EXISTS (
    SELECT FROM pilot_life.record_choice r WHERE r.owner_id=p_owner AND r.grant_id=p_grant
      AND r.project_id=project AND r.generation=generation_id AND r.ticket=p_after
      AND r.collection IN ('content','opportunities','authorityOpportunities')
  ) THEN RETURN NULL; END IF;
  SELECT coalesce(jsonb_agg(jsonb_build_object(
      'ticket',r.ticket,'collection',r.collection,'key',r.entity_id,
      'decideUntil',r.decide_until,'approved',r.approved_at IS NOT NULL
    ) ORDER BY r.ticket),'[]'::jsonb) INTO items
    FROM (
      SELECT t.ticket,t.collection,t.entity_id,t.decide_until,t.approved_at
      FROM pilot_life.record_choice t
      WHERE t.owner_id=p_owner AND t.grant_id=p_grant AND t.project_id=project
        AND t.generation=generation_id AND t.closed_at IS NULL
        AND t.collection IN ('content','opportunities','authorityOpportunities')
        AND (p_after IS NULL OR t.ticket>p_after)
      ORDER BY t.ticket LIMIT p_limit+1
    ) r;
  IF jsonb_array_length(items)>p_limit THEN
    items := items - p_limit;
    cursor_id := (items->-1->>'ticket')::uuid;
  END IF;
  RETURN jsonb_build_object('ownerId',p_owner,'after',p_after,'grantId',p_grant,
                            'tickets',items,'next',cursor_id);
END;
$$;

REVOKE ALL ON FUNCTION pilot_bound.connections(uuid,uuid,int),pilot_bound.tickets(uuid,uuid,uuid,int)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.connections(uuid,uuid,int),pilot_bound.tickets(uuid,uuid,uuid,int)
  TO service_role;
COMMIT;
