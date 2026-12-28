// SQL for a fresh disposable test cluster only. No clients or runtime configuration.
import { readFileSync } from "node:fs";
import { rehearsalSql } from "./study-race-command";

const migration = (name: string) => readFileSync("supabase/migrations/" + name + ".sql", "utf8");
const json = (v: unknown) => "'" + JSON.stringify(v).replaceAll("'", "''") + "'::jsonb";
const key = (n: number) => `fabb0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const schedule = (year: number) => ({
  timezone: "Europe/Stockholm",
  slots: [1, 2, 3, 4].map((round) => ({
    round,
    intendedAt: new Date(Date.UTC(year, 0, 3 + 7 * (round - 1), 9)).toISOString(),
  })),
});

export function setupStudyRace(
  options: {
    firstSlot?: string;
    newLanguage?: string;
    promptLanguage?: string;
    changeModel?: boolean;
  } = {},
) {
  const owner = key(1),
    project = "synthetic-panel-race",
    archive = key(2),
    a = key(3),
    b = key(4);
  const scope = `'${owner}','${project}'`;
  const questions = Array.from({ length: 10 }, (_, i) => ({
    id: `LAB-D${String(i + 1).padStart(2, "0")}`,
    promptId: key(101 + i),
    promptRevision: 1,
    text: `Which imaginary prism belongs to synthetic test case ${i + 1}?`,
    language: "en",
  }));
  const draft = (panelId: string, year = 2099) => ({
    panelId,
    version: 1,
    kind: "discovery",
    client: { name: "Test Prism", market: "Test Zone" },
    questionLanguage: "en",
    interfaceLanguage: "en",
    surface: {
      service: "Fixture",
      interface: "consumer web app",
      mode: "search",
      searchMode: "Search",
      modelLabel: null,
      webSearchEvidenced: "evidenced",
    },
    session: {
      freshSession: true,
      personalisation: "non_personalised",
      signedIn: "signed_in",
      memory: "off",
      customInstructions: "none",
      connectedTools: "none",
      extraInstruction: null,
      priorMessages: 0,
    },
    collection: {
      country: "Test Zone",
      city: "Fixture City",
      devicePermission: "granted",
      vpn: false,
    },
    questions,
    rounds: 4,
    schedule: schedule(year),
    status: "draft",
    approval: null,
  });
  const candidate = (panelId: string) => {
    const value = draft(panelId);
    return {
      ...value,
      ...(options.newLanguage ? { questionLanguage: options.newLanguage } : {}),
      ...(options.changeModel ? { surface: { ...value.surface, modelLabel: "Replacement" } } : {}),
      ...(options.firstSlot
        ? {
            schedule: {
              ...value.schedule,
              slots: value.schedule.slots.map(({ round }) => ({
                round,
                intendedAt: new Date(
                  Date.parse(options.firstSlot!) + (round - 1) * 7 * 86400000,
                ).toISOString(),
              })),
            },
          }
        : {}),
    };
  };
  const archivedDraft = draft(archive, 2020);
  const history = {
    ...archivedDraft,
    version: 2,
    status: "locked",
    approval: { approvedBy: owner, approvedAt: "2020-01-02T09:00:00.000Z" },
  };
  const queue = migration("20260719120000_scheduled_publishes");
  const start = queue.indexOf("-- 1. The queue."),
    end = queue.indexOf("-- 3. Cron shared secret");
  if (start < 0 || end <= start) throw Error("Unexpected queue definition");
  const setup = [
    `BEGIN;
     CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
     CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY,deleted_at timestamptz,banned_until timestamptz);
     CREATE TABLE public.workspace_meta(user_id uuid PRIMARY KEY,rev bigint DEFAULT 1);
     CREATE TABLE public.workspace_entities(user_id uuid,collection text,entity_id text,data jsonb DEFAULT '{}'::jsonb,PRIMARY KEY(user_id,collection,entity_id));
     INSERT INTO auth.users(id) VALUES('${owner}');
     INSERT INTO public.workspace_meta(user_id) VALUES('${owner}');`,
    queue.slice(start, end),
    ...[
      "20260909200000_project_knowledge",
      "20260910170000_publication_approval",
      "20260910200000_publication_evidence",
      "20260910210000_answer_evidence",
      "20260919165000_native_report_artifacts",
      "20260920190000_citation_protocol",
      "20260920200000_citation_findings_improvements",
      "20260911020000_project_team_reads",
      "20260911060000_project_team_approval_policy",
      "20260926190000_citation_scope_binding_versions",
      "20260927190000_citation_improvement_head_guard",
      "20260928120000_citation_change_evidence",
      "20261113120000_native_report_parsed_interpretation",
      "20261114120000_citation_native_review_binding",
    ].map(migration),
    rehearsalSql,
    // Seed an already completed schedule directly so the released and rehearsal clocks stay intact.
    `INSERT INTO public.workspace_entities(user_id,collection,entity_id) VALUES('${owner}','projects','${project}');
     INSERT INTO public.ai_visibility_prompts(user_id,project_id,id,revision,data,created_at) VALUES
     ${questions
       .map(
         (q) =>
           `(${scope},'${q.promptId}',1,${json({
             prompt: q.text,
             intent: "discovery",
             source: "manual",
             market: "Test Zone",
             language: options.promptLanguage ?? "English",
             brand: "Test Prism",
             websiteUrl: "https://prism.example",
             competitorUrls: [],
             active: true,
           })},'2019-12-30 09:00+00')`,
       )
       .join(",\n")};
     INSERT INTO public.citation_panels(user_id,project_id,panel_id,version,document,created_at) VALUES
       (${scope},'${archive}',1,${json(archivedDraft)},'2020-01-01 09:00+00'),
       (${scope},'${archive}',2,${json(history)},'2020-01-02 09:00+00');
     DO $seed$ BEGIN
       PERFORM public.save_citation_panel_draft(${scope},'${a}',0,${json(candidate(a))});
       PERFORM public.save_citation_panel_draft(${scope},'${b}',0,${json(candidate(b))});
     END; $seed$;
     COMMIT;`,
  ].join("\n");
  // An immutable review snapshot, independent of whatever a competing writer commits.
  // Serialize the static prompt timestamp in the same timezone as the SQL guard.
  const bindings = `(SELECT jsonb_agg(jsonb_build_object('createdAt',timestamptz '2019-12-30 09:00+00','language',${json(options.promptLanguage ?? "English")}) ORDER BY i) FROM generate_series(1,10) AS t(i))`;
  const restart = (id: string) => `SELECT public.lab_restart(${scope},'${id}',1,'${archive}',2,
    ${json(candidate(id))},${json(history)},${bindings}) @> '{"panelId":"${id}","version":2,"status":"locked","approval":{"approvedBy":"${owner}"}}'::jsonb`;
  const original = `SELECT public.lock_citation_panel(${scope},'${a}',1) IS NOT NULL`;
  return {
    setup,
    restartA: restart(a),
    restartB: restart(b),
    original,
    owner,
    project,
    archive,
    a,
    b,
    prompt: questions[0].promptId,
  };
}
