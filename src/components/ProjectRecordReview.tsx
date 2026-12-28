import { useId, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { projectAccessReviewCopy } from "@/i18n/project-access-review";
import { projectRecordReviewCopy } from "@/i18n/project-record-review";
import type { OnboardingLanguage } from "@/lib/types";
import { Button } from "./ui/button";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const uuid = z.string().uuid();
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const safeText = (text: string) => !/(?![\r\n\t])[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(text);
const record = z
  .object({
    id,
    projectId: id,
    title: z
      .string()
      .refine(
        (value) =>
          value.length <= 8000 &&
          [...value].length <= 4000 &&
          /[^\s\p{Cf}]/u.test(value) &&
          safeText(value),
      ),
    markdown: z
      .string()
      .refine(
        (value) =>
          value.length <= 100000 &&
          new TextEncoder().encode(value).length <= 100000 &&
          safeText(value),
      )
      .optional(),
  })
  .strict();
const candidateSchema = z
  .object({
    ticket: uuid,
    grantId: uuid,
    projectId: id,
    name: label,
    clientId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    clientName: label,
    collection: z.enum(["content", "opportunities", "authorityOpportunities"]),
    scope: z.enum(["milo.content.read", "milo.authority.read"]),
    record,
    decideUntil: instant,
    grantUntil: instant,
  })
  .strict()
  .refine(
    (c) =>
      c.projectId === c.record.projectId &&
      c.scope ===
        (c.collection === "authorityOpportunities" ? "milo.authority.read" : "milo.content.read") &&
      (c.collection === "content" || !Object.hasOwn(c.record, "markdown")),
  );
const reviewSchema = z
  .object({
    candidate: candidateSchema,
    expectedOwnerId: uuid,
    currentUserId: uuid,
    email: z.string().max(254).email(),
  })
  .strict();
const receiptSchema = z
  .object({
    expectedOwnerId: uuid,
    grantId: uuid,
    ticket: uuid,
    action: z.enum(["share", "decline", "withdraw"]),
  })
  .strict();

type Review = z.infer<typeof reviewSchema>;
export type ProjectRecordCandidate = Review["candidate"];
export type ProjectRecordDecision = z.infer<typeof receiptSchema>;
type Controls = {
  locale: OnboardingLanguage;
  /** Honor cancellation and verify the owner, grant and exact reviewed version on the server. */
  onDecision: (
    decision: ProjectRecordDecision,
    signal: AbortSignal,
  ) => Promise<ProjectRecordDecision | null>;
};
export type ProjectRecordReviewProps = Controls & {
  candidate: ProjectRecordCandidate | null;
  expectedOwnerId: string;
  currentUserId: string | null;
  email?: string | null;
};

/** A single owner review, with no route, storage, fetch or connector access. */
export function ProjectRecordReview({ locale, onDecision, ...input }: ProjectRecordReviewProps) {
  const valid = reviewSchema.safeParse(input);
  const known = typeof locale === "string" && Object.hasOwn(projectRecordReviewCopy, locale);
  const common = known ? projectAccessReviewCopy[locale] : projectAccessReviewCopy.en;
  if (
    !known ||
    !valid.success ||
    typeof onDecision !== "function" ||
    valid.data.expectedOwnerId !== valid.data.currentUserId
  )
    return <p role="alert">{common.invalid}</p>;
  const review = valid.data;
  const now = Date.now();
  const end = Date.parse(review.candidate.grantUntil);
  const deadline = Date.parse(review.candidate.decideUntil);
  if (!Number.isFinite(now) || deadline > end || deadline > now + 600_000 || end > now + 86_400_000)
    return <p role="alert">{common.invalid}</p>;
  return (
    <RecordSession
      key={review.candidate.ticket}
      review={review}
      locale={locale}
      onDecision={onDecision}
    />
  );
}

// A ticket cannot change identity, text or deadlines. Keep the text out of React keys and receipts.
function sameReview(first: Review, next: Review) {
  const { record: a, ...x } = first.candidate;
  const { record: b, ...y } = next.candidate;
  return (
    first.expectedOwnerId === next.expectedOwnerId &&
    first.email === next.email &&
    Object.keys(x).every((key) => x[key as keyof typeof x] === y[key as keyof typeof y]) &&
    a.id === b.id &&
    a.projectId === b.projectId &&
    a.title === b.title &&
    a.markdown === b.markdown
  );
}

type Phase =
  | "ready"
  | "busy"
  | "shared"
  | "withdrawing"
  | "declined"
  | "withdrawn"
  | "invalid"
  | "error"
  | "expired";
const buttonClass = "h-auto min-h-11 w-full min-w-0 whitespace-normal break-words";
function RecordSession({ review, locale, onDecision }: Controls & { review: Review }) {
  const [first] = useState(review);
  const valid = sameReview(first, review);
  const [phase, setPhase] = useState<Phase>("ready");
  const shared = phase === "shared" || phase === "withdrawing";
  const active = valid && (phase === "ready" || phase === "busy" || shared);
  const { expectedOwnerId, email, candidate: c } = review;
  const { ticket, grantId, record: r } = c;
  const deadline = Date.parse(shared ? c.grantUntil : c.decideUntil);
  const title = useId();
  const body = useId();
  const common = projectAccessReviewCopy[locale];
  const t = projectRecordReviewCopy[locale];
  const live = useRef<{ controller: AbortController; shared: boolean; sent: boolean } | null>(null);
  useLayoutEffect(() => {
    if (!valid) {
      setPhase("invalid");
      return;
    }
    if (!active) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        controller.abort();
        setPhase("expired");
      },
      Math.max(0, deadline - Date.now()),
    );
    live.current = { controller, shared, sent: false };
    return () => {
      live.current = null;
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, valid, shared, deadline]);

  async function decide(action: ProjectRecordDecision["action"]) {
    const session = live.current;
    if (
      !session ||
      session.sent ||
      session.shared !== (action === "withdraw") ||
      session.controller.signal.aborted
    )
      return;
    if (Date.now() >= deadline) {
      session.controller.abort();
      setPhase("expired");
      return;
    }
    session.sent = true;
    setPhase(action === "withdraw" ? "withdrawing" : "busy");
    let result: Phase = "error";
    try {
      const confirmed = receiptSchema.safeParse(
        await onDecision({ expectedOwnerId, grantId, ticket, action }, session.controller.signal),
      );
      if (
        confirmed.success &&
        confirmed.data.expectedOwnerId === expectedOwnerId &&
        confirmed.data.grantId === grantId &&
        confirmed.data.ticket === ticket &&
        confirmed.data.action === action
      )
        result = action === "share" ? "shared" : action === "withdraw" ? "withdrawn" : "declined";
    } catch {
      // Never display raw service errors, which may contain private details.
    }
    if (session.controller.signal.aborted || live.current !== session) return;
    setPhase(Date.now() >= deadline ? "expired" : result);
  }

  if (!valid || phase === "invalid" || phase === "error")
    return <p role="alert">{phase === "error" ? common.error : common.invalid}</p>;
  if (phase === "expired" || (active && Date.now() >= deadline))
    return <p role="alert">{t.expired}</p>;
  if (phase === "withdrawn" || phase === "declined") return <p role="status">{t[phase]}</p>;
  const pending = phase === "busy" || phase === "withdrawing";
  const fields = [
    [common.account, email],
    [common.app, c.clientName],
    [common.clientId, c.clientId],
    [common.project, c.name],
    [common.projectId, c.projectId],
    [t.collection, t[c.collection] + " (" + c.collection + ")"],
    [t.recordId, r.id],
    [t.permission, c.scope],
  ];
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  });
  return (
    <section
      lang={locale}
      aria-labelledby={title}
      className="w-full min-w-0 max-w-lg space-y-5 rounded-xl border border-border bg-card p-5 text-sm [overflow-wrap:anywhere] sm:p-7"
    >
      <header className="space-y-1">
        <h2 id={title} className="font-display text-2xl">
          {t.title}
        </h2>
        <p>{t.limit}</p>
      </header>
      <dl className="space-y-3 rounded-lg bg-muted/50 p-4">
        {fields.map(([label, value]) => (
          <div key={label} className="grid min-w-0 gap-1 sm:grid-cols-[40%_1fr] sm:gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 whitespace-pre-wrap font-medium">
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      {!shared && <p className="border-l-2 border-primary pl-3 font-medium">{t.warning}</p>}
      <div className="space-y-2">
        <h3 className="font-semibold">{t.recordTitle}</h3>
        <div dir="auto" className="whitespace-pre-wrap rounded-md border p-3">
          {r.title}
        </div>
        {r.markdown !== undefined && (
          <>
            <h3 id={body} className="font-semibold">
              {t.markdown}
            </h3>
            {r.markdown === "" ? (
              <p>{t.empty}</p>
            ) : (
              <div
                role="region"
                tabIndex={0}
                aria-labelledby={body}
                dir="auto"
                className="max-h-80 overflow-y-auto whitespace-pre-wrap rounded-md border p-3 font-mono text-xs focus-visible:ring-2 focus-visible:ring-ring"
              >
                {r.markdown}
              </div>
            )}
          </>
        )}
      </div>
      <dl className="grid gap-3 border-t pt-4 sm:grid-cols-2">
        {[
          [common.expires, c.grantUntil],
          ...(!shared ? [[common.deadline, c.decideUntil]] : []),
        ].map(([label, iso]) => (
          <div key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd>
              <time className="font-medium tabular-nums" dateTime={iso}>
                {date.format(Date.parse(iso))} UTC
              </time>
            </dd>
          </div>
        ))}
      </dl>
      <p role="status" aria-atomic="true" className="empty:hidden">
        {pending ? common.busy : shared ? t.shared : null}
      </p>
      {shared ? (
        <Button
          type="button"
          className={buttonClass}
          variant="outline"
          disabled={pending}
          onClick={() => decide("withdraw")}
        >
          {t.withdraw}
        </Button>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2" aria-busy={pending}>
          <Button
            type="button"
            className={buttonClass}
            variant="outline"
            disabled={pending}
            onClick={() => decide("decline")}
          >
            {t.decline}
          </Button>
          <Button
            type="button"
            className={buttonClass}
            disabled={pending}
            onClick={() => decide("share")}
          >
            {t.share}
          </Button>
        </div>
      )}
    </section>
  );
}
