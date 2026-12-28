import { useId, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { projectAccessManagerCopy } from "@/i18n/project-access-manager";
import { projectAccessReviewCopy } from "@/i18n/project-access-review";
import { projectRecordReviewCopy } from "@/i18n/project-record-review";
import type { OnboardingLanguage } from "@/lib/types";
import type {
  ProjectConnection,
  ProjectConnectionsPage,
  ProjectConnectionsQuery,
  ProjectManagementDecision,
  ProjectTicket,
  ProjectTicketsPage,
  ProjectTicketsQuery,
} from "@/lib/project-management.server";
import { Button } from "./ui/button";

type Callback<Q, R> = (query: Q, signal: AbortSignal) => Promise<R | null>;
type Controls = {
  locale: OnboardingLanguage;
  onConnections: Callback<ProjectConnectionsQuery, ProjectConnectionsPage>;
  onTickets: Callback<ProjectTicketsQuery, ProjectTicketsPage>;
  onDecision: Callback<ProjectManagementDecision, ProjectManagementDecision>;
};
export interface ProjectAccessManagerProps extends Controls {
  currentUserId: string | null;
  expectedOwnerId: string;
  email?: string | null;
}

const limit = 5;
const uuid = z
  .string()
  .uuid()
  .refine((v) => v === v.toLowerCase());
const key = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((v) => Number.isFinite(Date.parse(v)));
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((v) => v === v.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v));
const scopes = new Set([
  "milo.projects.read",
  "milo.content.read",
  "milo.authority.read",
  "offline_access",
]);
const connection = z
  .object({
    grantId: uuid,
    projectId: key,
    name: label,
    clientId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    clientName: label,
    grantUntil: instant,
    scope: z
      .string()
      .max(128)
      .refine((value) => {
        const entries = value.split(" ");
        return (
          entries.includes("milo.projects.read") &&
          entries.length === new Set(entries).size &&
          entries.every((item) => scopes.has(item))
        );
      }),
  })
  .strict();
const ticket = z
  .object({
    ticket: uuid,
    collection: z.enum(["content", "opportunities", "authorityOpportunities"]),
    key,
    approved: z.boolean(),
    decideUntil: instant,
  })
  .strict();
const page = z
  .object({ expectedOwnerId: uuid, after: uuid.nullable(), next: uuid.nullable() })
  .strict();
const grants = page.extend({ connections: z.array(connection).max(limit) });
const tickets = page.extend({ grantId: uuid, tickets: z.array(ticket).max(limit) });
const target = z.object({ expectedOwnerId: uuid, grantId: uuid }).strict();
const receipt = z.discriminatedUnion("action", [
  target.extend({ action: z.literal("withdraw"), ticket: uuid }),
  target.extend({ action: z.literal("revoke") }),
]);

function matches(
  page: z.infer<typeof grants> | z.infer<typeof tickets>,
  owner: string,
  after: string | null,
) {
  const ids =
    "tickets" in page
      ? page.tickets.map((row) => row.ticket)
      : page.connections.map((row) => row.grantId);
  return (
    page.expectedOwnerId === owner &&
    page.after === after &&
    ids.every((id, i) => id > (i ? ids[i - 1] : (after ?? ""))) &&
    (page.next === null || (ids.length === limit && ids.at(-1) === page.next))
  );
}

/** The host authenticates the owner separately for every callback. No route or persistence. */
export function ProjectAccessManager({
  currentUserId,
  expectedOwnerId,
  email,
  ...props
}: ProjectAccessManagerProps) {
  const known =
    typeof props.locale === "string" && Object.hasOwn(projectAccessManagerCopy, props.locale);
  const common = known ? projectAccessReviewCopy[props.locale] : projectAccessReviewCopy.en;
  if (
    !known ||
    !uuid.safeParse(currentUserId).success ||
    currentUserId !== expectedOwnerId ||
    !email ||
    !z.string().max(254).email().safeParse(email).success ||
    [props.onConnections, props.onTickets, props.onDecision].some((fn) => typeof fn !== "function")
  )
    return <p role="alert">{common.invalid}</p>;
  return (
    <Session
      key={JSON.stringify([expectedOwnerId, email])}
      {...props}
      expectedOwnerId={expectedOwnerId}
      email={email}
    />
  );
}

type View = {
  page?: ProjectConnectionsPage;
  grant?: ProjectConnection;
  details?: ProjectTicketsPage;
  confirm?: "revoke" | ProjectTicket;
  notice?: "revoked" | "withdrew" | "uncertain" | "unavailable";
};
function Session({
  expectedOwnerId,
  email,
  locale,
  onConnections,
  onTickets,
  onDecision,
}: Controls & { expectedOwnerId: string; email: string }) {
  const title = useId();
  const t = projectAccessManagerCopy[locale],
    common = projectAccessReviewCopy[locale],
    records = projectRecordReviewCopy[locale];
  const [view, setView] = useState<View>({});
  const [busy, setBusy] = useState(false);
  const active = useRef<{ view: View; controller: AbortController; claimed: boolean } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = { view, controller, claimed: false };
    return () => {
      active.current = null;
      controller.abort();
    };
  }, [view]);

  // Even a retained button from before Back, Cancel or another page must be inert.
  function claim() {
    const current = active.current;
    if (!current || current.view !== view || current.claimed) return;
    current.claimed = true;
    return current.controller.signal;
  }
  function show(next: View) {
    if (claim()) setView({ ...next });
  }
  async function run(load: (signal: AbortSignal) => Promise<View | null>, failure: View) {
    const signal = claim();
    if (!signal) return;
    setBusy(true);
    let next: View | null = null;
    try {
      next = await load(signal);
    } catch {
      /* Never expose service exceptions. */
    }
    if (!signal.aborted) {
      setView(next ?? failure);
      setBusy(false);
    }
  }
  function list(after: string | null) {
    return run(
      async (signal) => {
        const result = grants.safeParse(
          await onConnections({ expectedOwnerId, after, limit }, signal),
        );
        return result.success && matches(result.data, expectedOwnerId, after)
          ? { page: result.data }
          : null;
      },
      { notice: "unavailable" },
    );
  }
  function inspect(grant: ProjectConnection, after: string | null) {
    const context = { page: view.page, grant };
    return run(
      async (signal) => {
        const result = tickets.safeParse(
          await onTickets({ expectedOwnerId, grantId: grant.grantId, after, limit }, signal),
        );
        if (
          !result.success ||
          !matches(result.data, expectedOwnerId, after) ||
          result.data.grantId !== grant.grantId
        )
          return null;
        const seen = new Set<string>();
        for (const row of result.data.tickets) {
          const id = row.collection + "/" + row.key;
          const permission =
            row.collection === "authorityOpportunities"
              ? "milo.authority.read"
              : "milo.content.read";
          if (
            seen.has(id) ||
            !grant.scope.split(" ").includes(permission) ||
            Date.parse(row.decideUntil) > Date.parse(grant.grantUntil)
          )
            return null;
          seen.add(id);
        }
        return { ...context, details: result.data };
      },
      { ...context, notice: "unavailable" },
    );
  }
  const { page, grant, details, confirm, notice } = view;
  function submit() {
    if (!grant || !confirm) return;
    const grantId = grant.grantId;
    const command: ProjectManagementDecision =
      confirm === "revoke"
        ? { expectedOwnerId, grantId, action: "revoke" }
        : { expectedOwnerId, grantId, action: "withdraw", ticket: confirm.ticket };
    return run(
      async (signal) => {
        const result = receipt.safeParse(await onDecision({ ...command }, signal));
        if (
          !result.success ||
          result.data.expectedOwnerId !== expectedOwnerId ||
          result.data.grantId !== grantId ||
          result.data.action !== command.action
        )
          return null;
        if (
          command.action === "withdraw" &&
          (result.data.action !== "withdraw" || result.data.ticket !== command.ticket)
        )
          return null;
        // Discard both pages after any mutation. Refresh only on explicit request.
        return { notice: command.action === "revoke" ? "revoked" : "withdrew" };
      },
      { notice: "uncertain" },
    );
  }

  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  });
  const time = (iso: string) => <time dateTime={iso}>{date.format(Date.parse(iso))} UTC</time>;
  const button = (
    text: string,
    action: () => void,
    variant: "outline" | "destructive" | "default" = "outline",
    context?: string,
  ) => (
    <Button
      type="button"
      className="min-h-11 h-auto whitespace-normal"
      disabled={busy}
      onClick={action}
      aria-label={context ? text + " · " + context : undefined}
      variant={variant}
    >
      {text}
    </Button>
  );
  const identity = (row: ProjectConnection) => (
    <div className="space-y-1">
      <h3 className="font-semibold">
        <bdi>{row.name}</bdi>
      </h3>
      <p>
        {common.projectId} <bdi>{row.projectId}</bdi>
      </p>
      <p>
        {common.app} <bdi>{row.clientName}</bdi>
      </p>
      <p>
        {common.clientId} <bdi>{row.clientId}</bdi>
      </p>
      <p className="text-muted-foreground">
        {t.grant} <code>{row.grantId}</code>
      </p>
      <p>
        {records.permission} <code>{row.scope}</code>
      </p>
      <p>
        {common.expires} {time(row.grantUntil)}
      </p>
    </div>
  );
  const detail = (row: ProjectTicket) => (
    <div className="space-y-1">
      <p className="font-medium">
        {records[row.collection]} · {row.approved ? t.approved : t.pending}
      </p>
      <p>
        {records.recordId} <bdi>{row.key}</bdi>
      </p>
      <p className="text-muted-foreground">
        {t.ticket} <code>{row.ticket}</code>
      </p>
      {!row.approved && (
        <p>
          {common.deadline} {time(row.decideUntil)}
        </p>
      )}
    </div>
  );
  const navigation = (
    cursor: ProjectConnectionsPage | ProjectTicketsPage,
    load: (after: string | null) => void,
  ) => (
    <div className="flex flex-wrap gap-2">
      {cursor.after && button(t.first, () => load(null))}
      {cursor.next && button(t.next, () => load(cursor.next))}
    </div>
  );
  return (
    <section
      aria-labelledby={title}
      lang={locale}
      className="max-w-2xl min-w-0 space-y-4 rounded-xl border bg-card p-5 text-sm [overflow-wrap:anywhere]"
    >
      <h2 id={title} className="font-display text-2xl">
        {t.title}
      </h2>
      <p>
        {common.account} <bdi>{email}</bdi>
      </p>
      <p className="text-muted-foreground">{t.note}</p>
      {notice && (
        <p role={notice === "unavailable" || notice === "uncertain" ? "alert" : "status"}>
          {t[notice]}
        </p>
      )}
      <div aria-busy={busy} className="space-y-4">
        {!grant ? (
          <>
            {button(t.load, () => list(null), "default")}
            {page && (
              <>
                {!page.connections.length && <p>{t.none}</p>}
                {page.connections.map((row) => (
                  <article key={row.grantId} className="space-y-3 rounded-lg border p-4">
                    {identity(row)}
                    {button(
                      t.inspect,
                      () => inspect(row, null),
                      "outline",
                      row.name + " · " + row.grantId,
                    )}
                  </article>
                ))}
                {navigation(page, list)}
              </>
            )}
          </>
        ) : (
          <>
            {identity(grant)}
            {confirm ? (
              <>
                {confirm !== "revoke" && detail(confirm)}
                <p className="font-medium">
                  {confirm === "revoke" ? t.all : confirm.approved ? t.one : t.pendingPrompt}
                </p>
                {(confirm === "revoke" || confirm.approved) && <p>{t.retained}</p>}
                <div className="flex flex-wrap gap-2">
                  {button(common.cancel, () => show({ ...view, confirm: undefined }))}
                  {button(
                    confirm === "revoke" ? t.confirmRevoke : t.confirmWithdraw,
                    submit,
                    "destructive",
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="flex flex-wrap gap-2">
                  {button(t.back, () => show({ page }))}
                  {button(t.revoke, () => show({ ...view, confirm: "revoke" }))}
                </div>
                {details && (
                  <>
                    {!details.tickets.length && <p>{t.empty}</p>}
                    {details.tickets.map((item) => (
                      <article className="space-y-3 rounded-lg border p-4" key={item.ticket}>
                        {detail(item)}
                        {button(
                          item.approved ? records.withdraw : t.withdraw,
                          () => show({ ...view, confirm: item }),
                          "outline",
                          records[item.collection] + " · " + item.key,
                        )}
                      </article>
                    ))}
                    {navigation(details, (after) => inspect(grant, after))}
                  </>
                )}
              </>
            )}
          </>
        )}
      </div>
      <p aria-atomic="true" role="status" className="empty:hidden">
        {busy && t.busy}
      </p>
    </section>
  );
}
