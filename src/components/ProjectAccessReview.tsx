import { useId, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { projectAccessReviewCopy } from "@/i18n/project-access-review";
import type { OnboardingLanguage } from "@/lib/types";
import { Button } from "./ui/button";

const reads = ["milo.projects.read", "milo.content.read", "milo.authority.read"] as const;
const allowed = new Set<string>([...reads, "offline_access"]);
const uuid = z.string().uuid();
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const instant = z
  .string()
  .datetime({ offset: true })
  .refine((value) => Number.isFinite(Date.parse(value)));
const candidateSchema = z
  .object({
    handle: uuid,
    projectId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    name: label,
    clientId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    scope: z
      .string()
      .max(128)
      .refine((value) => {
        const scopes = value.split(" ");
        return (
          scopes.includes("milo.projects.read") &&
          new Set(scopes).size === scopes.length &&
          scopes.every((scope) => allowed.has(scope))
        );
      }),
    expiresAt: instant,
    reviewUntil: instant,
  })
  .strict();

const reviewSchema = z
  .object({
    candidate: candidateSchema,
    expectedOwnerId: uuid,
    currentUserId: uuid,
    email: z.string().max(254).email(),
    req: uuid,
    reviewVersion: z.string().regex(/^[a-f0-9]{64}$/),
    clientName: label,
  })
  .strict();

type Review = z.infer<typeof reviewSchema>;
export type ProjectAccessDecision = Pick<Review, "req" | "expectedOwnerId" | "reviewVersion"> & {
  handle: string;
  decision: "allow" | "cancel";
};
type Controls = {
  locale: OnboardingLanguage;
  /** The parent must honor cancellation and recheck all bindings server-side. */
  onDecision: (
    decision: ProjectAccessDecision,
    signal: AbortSignal,
  ) => Promise<ProjectAccessDecision | null>;
};
export type ProjectAccessReviewProps = Controls & {
  candidate: Review["candidate"] | null;
  expectedOwnerId: string;
  currentUserId: string | null;
  email?: string | null;
  req: string;
  reviewVersion: string;
  clientName?: string | null;
};

/** Standalone review only. Never fetch, persist a grant, or follow a callback URL here. */
export function ProjectAccessReview({ locale, onDecision, ...input }: ProjectAccessReviewProps) {
  const validated = reviewSchema.safeParse(input);
  const knownLocale = typeof locale === "string" && Object.hasOwn(projectAccessReviewCopy, locale);
  const t = knownLocale ? projectAccessReviewCopy[locale] : projectAccessReviewCopy.en;
  if (
    !knownLocale ||
    !validated.success ||
    typeof onDecision !== "function" ||
    validated.data.expectedOwnerId !== validated.data.currentUserId
  )
    return <p role="alert">{t.invalid}</p>;
  const review = validated.data;
  const now = Date.now();
  const end = Date.parse(review.candidate.expiresAt);
  const deadline = Date.parse(review.candidate.reviewUntil);
  if (!Number.isFinite(now) || deadline > end || deadline > now + 600_000 || end > now + 86_400_000)
    return <p role="alert">{t.invalid}</p>;
  if (deadline <= now) return <p role="alert">{t.expired}</p>;
  return (
    <ReviewSession
      key={JSON.stringify(review)}
      review={review}
      locale={locale}
      onDecision={onDecision}
    />
  );
}

type Phase = "ready" | "busy" | "cancelled" | "allowed" | "expired" | "error";
const action = "h-auto min-h-11 w-full min-w-0 whitespace-normal break-words";
function ReviewSession({ review, locale, onDecision }: Controls & { review: Review }) {
  const { candidate, email, clientName, req, reviewVersion, expectedOwnerId } = review;
  const t = projectAccessReviewCopy[locale];
  const title = useId();
  const deadline = Date.parse(candidate.reviewUntil);
  const [phase, setPhase] = useState<Phase>("ready");
  const live = useRef<{
    controller: AbortController;
    timer: ReturnType<typeof setTimeout>;
    sent: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        controller.abort();
        setPhase("expired");
      },
      Math.max(0, deadline - Date.now()),
    );
    live.current = { controller, timer, sent: false };
    return () => {
      live.current = null;
      clearTimeout(timer);
      controller.abort();
    };
  }, [deadline]);

  async function decide(decision: ProjectAccessDecision["decision"]) {
    const session = live.current;
    if (!session || session.sent || session.controller.signal.aborted) return;
    if (Date.now() >= deadline) {
      clearTimeout(session.timer);
      session.controller.abort();
      setPhase("expired");
      return;
    }
    session.sent = true;
    setPhase("busy");
    let result: Phase = decision === "allow" ? "allowed" : "cancelled";
    try {
      const receipt = await onDecision(
        { decision, req, expectedOwnerId, reviewVersion, handle: candidate.handle },
        session.controller.signal,
      );
      if (
        !receipt ||
        receipt.decision !== decision ||
        receipt.handle !== candidate.handle ||
        receipt.expectedOwnerId !== expectedOwnerId ||
        receipt.reviewVersion !== reviewVersion ||
        receipt.req !== req
      )
        result = "error";
    } catch {
      result = "error";
    }
    if (session.controller.signal.aborted || live.current !== session) return;
    clearTimeout(session.timer);
    setPhase(Date.now() >= deadline ? "expired" : result);
  }

  if (phase === "expired" || phase === "error") return <p role="alert">{t[phase]}</p>;
  const fields = [
    [t.project, candidate.name],
    [t.projectId, candidate.projectId],
    [t.account, email],
    [t.app, clientName],
    [t.clientId, candidate.clientId],
  ];
  const scopes = candidate.scope.split(" ");
  const date = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone: "UTC",
  });
  return (
    <section
      aria-labelledby={title}
      lang={locale}
      className="w-full min-w-0 max-w-lg space-y-5 rounded-xl border border-border bg-card p-5 text-sm [overflow-wrap:anywhere] sm:p-7"
    >
      <header className="space-y-1">
        <h2 id={title} className="font-display text-2xl">
          {t.title}
        </h2>
        <p className="font-medium">{t.limit}</p>
      </header>
      <dl className="space-y-3 rounded-lg bg-muted/50 p-4">
        {fields.map(([label, value]) => (
          <div key={label} className="grid min-w-0 gap-1 sm:grid-cols-[40%_1fr] sm:gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 font-medium">
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      <div className="space-y-2">
        <h3 className="font-semibold">{t.reads}</h3>
        <ul className="list-disc space-y-1 pl-5">
          {reads
            .filter((scope) => scopes.includes(scope))
            .map((scope) => (
              <li key={scope}>
                {t[scope]} <code className="block text-xs text-muted-foreground">{scope}</code>
              </li>
            ))}
        </ul>
        <p>{t.records}</p>
        <p className="text-muted-foreground">{t.restricted}</p>
      </div>
      <div className="space-y-3 border-t pt-4">
        <p>{scopes.includes("offline_access") ? t.offline_access : t.online}</p>
        <dl className="grid gap-3 sm:grid-cols-2">
          {[
            [t.expires, candidate.expiresAt],
            [t.deadline, candidate.reviewUntil],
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
      </div>
      <div className="grid gap-2 sm:grid-cols-2" aria-busy={phase === "busy"}>
        <Button
          type="button"
          className={action}
          variant="outline"
          disabled={phase !== "ready"}
          onClick={() => decide("cancel")}
        >
          {t.cancel}
        </Button>
        <Button
          type="button"
          className={action}
          disabled={phase !== "ready"}
          onClick={() => decide("allow")}
        >
          {t.allow}
        </Button>
      </div>
      <p role="status" aria-atomic="true" className="empty:hidden">
        {phase !== "ready" && t[phase]}
      </p>
    </section>
  );
}
