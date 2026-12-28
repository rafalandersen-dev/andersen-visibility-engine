/** Disposable fixture builder only. No DB client or production migration. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { rpcIds, rpcInstall, rpcRollback } from "./rpc-design.mjs";

const legacyResource = "https://milogrowth.com/api/mcp";
export const PROJECT_RESOURCE = legacyResource + "/project";
const migrations = new URL("../../supabase/migrations/", import.meta.url);

// Full inputs, including workspace triggers and receipts, in the same order as
// the review integration test. A changed input requires reviewing the overlay.
const inputs = [
  [
    "20260628183811_2a8a511e-1dda-48a6-a5a3-426f72d8c4de.sql",
    "5e91607cbd67fb0213a6647a3f01c8a0b3399a535152000c87625a06e43474cd",
  ],
  [
    "20260707130000_oauth_server.sql",
    "649aadf78452fe6a65f8ebb8d47bb388489c3f76f51bc9aaabcb6df61e8db6bb",
  ],
  [
    "20260707140000_oauth_authorization_requests.sql",
    "58931bc3d3a44fcab5825b1cbfffc850427abc7e6741f7ec7a2ac7aac6641c2e",
  ],
  [
    "20260708210000_refresh_tokens.sql",
    "37d9744467a70895e87a8587690a22190801f87876f5cb987302b32201072feb",
  ],
  [
    "20260719160000_ai_usage.sql",
    "cb1086cd2a4b847d4526be9a3ba4ed731b579a3d26ee4cb72a399bf2a6e35a56",
  ],
  [
    "20260726120000_workspace_entities.sql",
    "7d2199916710401841391b91b654cadef7cfb687b5f600005034de3a56ca2c94",
  ],
  [
    "20260727100000_agency_plan_project_cap.sql",
    "ec85472f65883c7eddf428f0ad71d642cff0b260e276f2ab5fecd8ceb64eb643",
  ],
  [
    "20260730205423_d6fe67e4-58c0-4848-86bd-649615604d1c.sql",
    "74faaaa61b6c9b0898e7dc5164934a5b6474f4a742d2a49ec0c9d5d979df8ff4",
  ],
  [
    "20260907230000_preserve_mcp_project_receipts.sql",
    "ba92edaf4564c53b50087f78f7a13cde496a1244ad9f8796dba64f7e1f277920",
  ],
  [
    "20260907233000_workspace_trigger_privileges.sql",
    "d6b767670876e4380420d0149ae89004286a6debe2bc0d21b86f314b5c011472",
  ],
  [
    "20260909140000_preserve_mcp_image_receipts.sql",
    "01068187765a1ad74d7a637f4394cf0335def1f74b0c92d54949b677d14c8f89",
  ],
  [
    "20260909150000_generation_usage_receipts.sql",
    "bcfbee43141e3fda4430e0ceb93196c457eee578bc70e352871f2b2ca16182f2",
  ],
  [
    "20260909160000_generation_result_recovery.sql",
    "5befeab7b70fc46c3b4a87e3b564c85eab5f927a346ec138a40e3096e31b6ed7",
  ],
  [
    "20261114130000_renewal_capacity_limits.sql",
    "552ef1ef25d39046fe02df445e198033ccc3ef5f492ae4b7bd5246519986ac2f",
  ],
];
const stores = [
  "oauth_authorization_requests",
  "oauth_authorization_codes",
  "oauth_consents",
  "oauth_tokens",
];
// Counts for the four stores, shared clients, and audience literals.
const sources = [
  [
    "lifecycle",
    "fbdcff114ae824ac555cf5580aa2e046f12f2d27bcb5ff70bdd3a89d90b17713",
    [0, 0, 0, 0, 0, 0],
  ],
  [
    "record",
    "518af267dbc43dbd2f17e9922c644d25056f8c00f521bce6433e6fddc0232379",
    [0, 0, 0, 0, 0, 0],
  ],
  [
    "disconnect",
    "081f4e1d1708a3f503690ec87a867b6e8a08fc56e42268812e3958d4425176ca",
    [7, 8, 6, 9, 4, 2],
  ],
  [
    "binding",
    "968bde33ccd0d89524ad504cca194c2bde2f12790d32a851274b7d80025bd204",
    [5, 4, 4, 9, 3, 2],
  ],
  [
    "projection",
    "9a827a37b6fbc402f9693118c9bef9eda50eb5660bb240b66c43000e6b73de08",
    [0, 0, 0, 0, 0, 0],
  ],
  ["owner", "0851021c6bd1d5d3ad9cd9ffab94e74c4416a667eefadaf3bcd513c818287cd0", [0, 1, 1, 3, 0, 0]],
  [
    "exchange",
    "359c4df691799d1985d3509b621e057f97bbd6ec8e44e2e3a9569b6fe43711f1",
    [0, 2, 0, 3, 1, 1],
  ],
  [
    "return",
    "a610a73958562f4ddd7d6cde1d9954629257f34a0970d842ee95b9342f6a19ce",
    [0, 0, 0, 0, 0, 0],
  ],
  [
    "manage",
    "33dc87ececf4b182155493ca554a78edfc6f274058ca00102757e5ac774e2df2",
    [0, 0, 0, 0, 0, 0],
  ],
];

function verified(url, digest) {
  const bytes = readFileSync(url);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    digest,
    "review changed fixture " + url.pathname,
  );
  return bytes.toString("utf8");
}

export function isolatedInputs() {
  const names = readdirSync(migrations);
  const known = inputs.map(([name]) => name);
  for (const name of names.filter((n) => n.endsWith(".sql") && !known.includes(n))) {
    // New references to the original OAuth stores require explicit review too.
    assert.doesNotMatch(
      readFileSync(new URL(name, migrations), "utf8"),
      /\b(?:oauth_(?:clients|authorization_requests|authorization_codes|tokens|consents)|consume_refresh_token)\b/i,
      "unreviewed OAuth migration " + name,
    );
  }
  return inputs.map(([name, digest]) => {
    assert.deepEqual(
      names.filter((n) => n.startsWith(name.slice(0, 14))),
      [name],
    );
    return verified(new URL(name, migrations), digest);
  });
}

function replace(sql, literal, replacement, expected = 1) {
  assert.equal(sql.split(literal).length - 1, expected, "unexpected count for " + literal);
  return sql.replaceAll(literal, replacement);
}

function overlay([name, digest, counts]) {
  let s = verified(new URL(name + "-design.sql", import.meta.url), digest);
  assert.equal(s.match(/^BEGIN;$/gm)?.length, 1);
  assert.equal(s.match(/^COMMIT;$/gm)?.length, 1);
  s = s.replace(/^BEGIN;$/m, "").replace(/^COMMIT;$/m, "");
  assert.equal(s.split("public.oauth_clients").length - 1, counts[4]);
  for (const [i, table] of stores.entries()) {
    s = replace(s, "public." + table, "pilot_oauth." + table, counts[i]);
  }
  s = replace(s, "'" + legacyResource + "'", "'" + PROJECT_RESOURCE + "'", counts[5]);
  if (name === "disconnect") {
    // The shared registry must be allowed to contain existing clients.
    s = replace(s, "    OR EXISTS (SELECT FROM public.oauth_clients)\n", "");
    // The legacy rotation path still operates on public tokens.
    s = replace(
      s,
      "REVOKE EXECUTE ON FUNCTION public.consume_refresh_token(text,timestamptz) FROM service_role;",
      "",
    );
  }
  if (name === "binding") {
    // Claim a request only after the owner has a review. Before this point
    // it has no verified owner. Never guess one from a shared client ID.
    s = replace(
      s,
      "AND consumed_at IS NULL FOR SHARE NOWAIT;",
      "AND consumed_at IS NULL AND review_owner IS NULL FOR UPDATE NOWAIT;",
    );
    s = replace(
      s,
      "RETURNING * INTO b;\n  RETURN pilot_bound.display(b);",
      `RETURNING * INTO b;
  UPDATE pilot_oauth.oauth_authorization_requests SET review_owner=p_owner
    WHERE id=p_request AND client_id=p_client AND review_owner IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'request ownership changed'; END IF;
  RETURN pilot_bound.display(b);`,
    );
    s = replace(
      s,
      "r.id=x.request_id AND r.client_id=x.client_id",
      "r.id=x.request_id AND r.client_id=x.client_id AND r.review_owner=x.owner_id",
    );
  }
  return s;
}

// A permanent owner deletion retires only that owner's project credentials.
// The four private stores are empty at installation. The public stores never
// receive new columns, foreign keys, data updates or cleanup triggers.
const ownerLinks = `
ALTER TABLE pilot_disconnect.pair ADD CONSTRAINT project_account
  FOREIGN KEY(owner_id) REFERENCES auth.users(id) ON DELETE CASCADE;
ALTER TABLE pilot_oauth.oauth_authorization_requests ADD COLUMN review_owner uuid;
${stores
  .map((name) => {
    const key = name === "oauth_authorization_requests" ? "review_owner" : "user_id";
    return `CREATE INDEX ON pilot_oauth.${name}(${key},client_id);
ALTER TABLE pilot_oauth.${name} ADD CONSTRAINT project_pair
  FOREIGN KEY (${key},client_id) REFERENCES pilot_disconnect.pair(owner_id,client_id) ON DELETE CASCADE;`;
  })
  .join("\n")}
`;

// Copy exactly four pinned table definitions, with no public grants, rows,
// triggers, helper functions or dependencies on live table shapes.
function storage() {
  const [, oauth, requests, rotation] = isolatedInputs();
  const definitions = (oauth + "\n" + requests).match(
    /CREATE TABLE IF NOT EXISTS public\.oauth_\w+ \([\s\S]*?^\);/gm,
  );
  assert.equal(definitions?.length, 6);
  const ddl = stores.map((table) => {
    const prefix = "CREATE TABLE IF NOT EXISTS public." + table + " (";
    const matches = definitions.filter((d) => d.startsWith(prefix));
    assert.equal(matches.length, 1);
    let stmt = replace(matches[0], prefix, "CREATE TABLE pilot_oauth." + table + " (");
    if (table !== "oauth_consents")
      stmt = replace(
        stmt,
        "resource text,",
        "resource text NOT NULL CHECK (resource='" + PROJECT_RESOURCE + "'),",
      );
    return stmt + "\nALTER TABLE pilot_oauth." + table + " ENABLE ROW LEVEL SECURITY;";
  });
  const marker = rotation.match(
    /^alter table public\.oauth_tokens add column if not exists rotated_at timestamptz;$/gm,
  );
  assert.equal(marker?.length, 1);
  return [
    "CREATE SCHEMA pilot_oauth;",
    "REVOKE ALL ON SCHEMA pilot_oauth FROM PUBLIC, anon, authenticated, service_role;",
    ...ddl,
    marker[0].replace("public.oauth_tokens", "pilot_oauth.oauth_tokens"),
  ].join("\n");
}

// The trusted adapter validates the actual request URL, resource and redirect
// policy first. This operation cannot create a request for another audience.
const request = `
CREATE FUNCTION pilot_bound.request(
  p_client text,p_redirect text,p_scope text,p_challenge text,p_state text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE scopes text[]; request_id uuid; stamp timestamptz;
BEGIN
  IF p_client IS NULL OR p_client !~ '^[A-Za-z0-9_-]{1,128}$'
    OR p_redirect IS NULL OR btrim(p_redirect)='' OR p_redirect<>btrim(p_redirect)
    OR p_scope IS NULL OR p_challenge IS NULL OR p_challenge !~ '^[A-Za-z0-9_-]{43}$'
    THEN RETURN NULL; END IF;
  scopes := string_to_array(p_scope,' ');
  IF NOT ('milo.projects.read'=ANY(scopes))
    OR NOT (scopes <@ ARRAY['milo.projects.read','milo.content.read','milo.authority.read','offline_access'])
    OR cardinality(scopes)<>(SELECT count(DISTINCT value) FROM unnest(scopes) AS s(value))
    THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.oauth_clients
    WHERE client_id=p_client AND disabled_at IS NULL AND p_redirect=ANY(redirect_uris)
      AND token_endpoint_auth_method='none' AND client_secret_hash IS NULL
      AND 'authorization_code'=ANY(grant_types) AND 'code'=ANY(response_types)
      AND (scope IS NULL OR scopes <@ string_to_array(scope,' '))
      AND (NOT ('offline_access'=ANY(scopes)) OR 'refresh_token'=ANY(grant_types))
    FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;
  stamp := clock_timestamp();
  INSERT INTO pilot_oauth.oauth_authorization_requests
    (client_id,redirect_uri,scope,code_challenge,code_challenge_method,resource,state,created_at,expires_at)
    VALUES(p_client,p_redirect,p_scope,p_challenge,'S256','${PROJECT_RESOURCE}',p_state,stamp,stamp+interval '10 minutes')
    RETURNING id INTO request_id;
  RETURN request_id;
END;
$$;
REVOKE ALL ON FUNCTION pilot_bound.request(text,text,text,text,text)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.request(text,text,text,text,text) TO service_role;

`;

const guard = `BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture',true),'') NOT IN
      ('local-pglite','hosted-disposable-pg')
    THEN RAISE EXCEPTION 'disposable isolated fixture required'; END IF;
END;
$$;`;

const capture = `ARRAY['pilot_oauth'::regnamespace::oid,'pilot_life'::regnamespace::oid,
            'pilot_disconnect'::regnamespace::oid,'pilot_bound'::regnamespace::oid]`;

export function isolatedDesign() {
  const sql = [
    guard,
    storage(),
    ...sources.filter(([name]) => name !== "return" && name !== "manage").map(overlay),
    ownerLinks,
    // The historical disconnect experiment grants its service SELECT.
    // Close that path before installing any owner-only listing helpers.
    "REVOKE ALL ON ALL TABLES IN SCHEMA pilot_oauth FROM PUBLIC,anon,authenticated,service_role;",
    request,
    ...sources.filter(([name]) => name === "return" || name === "manage").map(overlay),
    rpcInstall,
    `CREATE TEMP TABLE pilot_isolated_install AS
      SELECT ${capture} AS namespaces, ${rpcIds} AS wrappers;`,
    "COMMIT;",
  ].join("\n");
  assert.doesNotMatch(
    sql,
    /public\.(?:consume_refresh_token|oauth_(?!clients\b))|https:\/\/milogrowth\.com\/api\/mcp(?!\/project')/i,
  );
  return sql;
}

export function isolatedRollback() {
  const sql = isolatedDesign();
  const drops = [];
  // No CASCADE. Unrecognized dependants block the entire operation.
  for (const [kind, count] of [
    ["TRIGGER", 3],
    ["FUNCTION", 41],
    ["TABLE", 10],
    ["SCHEMA", 4],
  ]) {
    const names = [
      ...sql.matchAll(new RegExp("^CREATE " + kind + " (pilot_[a-z_]+(?:\\.[a-z_]+)?)", "gm")),
    ].map((m) => m[1]);
    assert.equal(names.length, count, "unexpected " + kind + " list");
    for (const name of names.reverse()) {
      // record_choice has a check constraint referencing record_scope().
      if (name === "pilot_life.record_scope") continue;
      const target = kind === "TRIGGER" ? name + " ON public.workspace_entities" : name;
      drops.push("DROP " + kind + " " + target + " RESTRICT;");
      if (name === "pilot_life.record_choice")
        drops.push("DROP FUNCTION pilot_life.record_scope RESTRICT;");
    }
  }
  return [
    guard,
    `DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_temp.pilot_isolated_install
      WHERE namespaces=${capture} AND cardinality(wrappers)=15 AND wrappers=${rpcIds})
    THEN RAISE EXCEPTION 'same-session fixture required'; END IF;
END;
$$;`,
    rpcRollback,
    ...stores.map(
      (name) => `ALTER TABLE pilot_oauth.${name} DROP CONSTRAINT project_pair RESTRICT;`,
    ),
    ...drops,
    "DROP TABLE pg_temp.pilot_isolated_install;",
    "COMMIT;",
  ].join("\n");
}
