// Match the existing renewal tests. Every table below belongs to one disposable database.
import { readFileSync } from "node:fs";

const sql = (file: string) => readFileSync(`supabase/migrations/${file}`, "utf8");
const CHAIN = [
  "20260628183811_2a8a511e-1dda-48a6-a5a3-426f72d8c4de.sql",
  "20260628191037_27b2c064-e257-4609-8b67-4802ad6a1907.sql",
  "20260726120000_workspace_entities.sql",
  "20260730205423_d6fe67e4-58c0-4848-86bd-649615604d1c.sql",
  "20260907233000_workspace_trigger_privileges.sql",
  "20260909200000_project_knowledge.sql",
  "20260911020000_project_team_reads.sql",
  "20260911030000_project_team_membership.sql",
  "20260914150000_project_team_seats.sql",
  "20261028183000_stripe_subscription_lifecycle.sql",
  "20261028223000_stripe_commercial_operations.sql",
  "20261114130000_renewal_capacity_limits.sql",
];

const OWNER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

const setup = `CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth; CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT nullif(current_setting('request.uid', true), '')::uuid $$;
    CREATE TABLE auth.identities(user_id uuid,identity_data jsonb);
    CREATE TABLE auth.users(id uuid PRIMARY KEY,email text,email_confirmed_at timestamptz,deleted_at timestamptz,banned_until timestamptz,raw_user_meta_data jsonb DEFAULT '{}');
    INSERT INTO auth.users(id,email) VALUES('${OWNER}','owner@example.test'),('${OTHER}','other@example.test');
    CREATE FUNCTION public.tg_set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at:=now(); RETURN NEW; END $$;
    CREATE TYPE public.app_role AS ENUM ('owner','member');
    CREATE TABLE public.user_roles(user_id uuid NOT NULL, role public.app_role NOT NULL, UNIQUE (user_id, role));
    CREATE FUNCTION public.has_role(_user_id uuid, _role public.app_role) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
      SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = _user_id AND role = _role) $$;`;
export const owner = OWNER;
export const fixture = [setup, ...CHAIN.map(sql)].join("\n");
export const reviewFixture = "CREATE TEMP TABLE renewal_capacity_review(dummy boolean);";
export const stage = readFileSync("scripts/renewal-capacity-review/stage.sql", "utf8");
export const rollback = readFileSync("scripts/renewal-capacity-review/rollback.sql", "utf8");

export const seed = `
INSERT INTO workspace_meta(user_id) VALUES('${owner}');
INSERT INTO workspace_entities(user_id,collection,entity_id,data)
  VALUES('${owner}','projects','first','{"name":"old"}');
INSERT INTO workspaces(user_id,data) VALUES('${owner}','{"projects":[{"id":"first"}]}');
INSERT INTO entitlements(user_id,plan_id,status,current_period_end)
  VALUES('${owner}','growth','active',NULL);
`;

// Run exactly the same authenticated batch and refusal assertion in both engines.
// The session checks the committed rows only after returning to the fixture role.
export const deniedBatch = `
SET LOCAL request.uid='${owner}';
SET LOCAL ROLE authenticated;
DO $try$
BEGIN
  PERFORM public.apply_workspace_entity_batch(
    '${owner}', '[{"collection":"projects","entity_id":"late","data":{"name":"Late"}}]'::jsonb,
    '[]'::jsonb, '{}'::jsonb, NULL);
  RAISE EXCEPTION 'expected_project_refusal';
EXCEPTION WHEN check_violation THEN
  IF SQLERRM NOT LIKE 'Project limit reached (1)%' THEN RAISE; END IF;
END;
$try$;
RESET ROLE;`;
