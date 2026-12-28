import { useId, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { projectAccessChooserCopy } from "@/i18n/project-access-chooser";
import { projectAccessReviewCopy } from "@/i18n/project-access-review";
import { ProjectAccessReview, type ProjectAccessReviewProps } from "./ProjectAccessReview";
import { Button } from "./ui/button";
import { Input } from "./ui/input";

export interface ProjectAccessProject {
  id: string;
  name: string;
}

export interface ProjectAccessPreparation {
  expectedOwnerId: string;
  projectId: string;
  clientId: string;
  req: string;
}

export interface PreparedProjectAccess {
  candidate: NonNullable<ProjectAccessReviewProps["candidate"]>;
  clientName: string;
  expectedOwnerId: string;
  reviewVersion: string;
  req: string;
}

type Controls = Pick<ProjectAccessReviewProps, "locale" | "onDecision"> & {
  onPrepare: (
    selection: ProjectAccessPreparation,
    signal: AbortSignal,
  ) => Promise<PreparedProjectAccess | null>;
};

export interface ProjectAccessChooserProps extends Controls {
  currentUserId: string | null;
  email?: string | null;
  expectedOwnerId: string;
  clientId: string;
  req: string;
  projects: readonly ProjectAccessProject[];
}

const uuid = z.string().uuid();
const project = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    name: z
      .string()
      .min(1)
      .max(200)
      .refine((v) => v.trim() === v && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(v)),
  })
  .strict();
const request = z
  .object({
    currentUserId: uuid,
    expectedOwnerId: uuid,
    email: z.string().max(254).email(),
    clientId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    req: uuid,
    projects: z
      .array(project)
      .refine((rows) => new Set(rows.map((p) => p.id)).size === rows.length),
  })
  .strict();

/** An authenticated parent supplies this owner's choices and both server callbacks. */
export function ProjectAccessChooser(props: ProjectAccessChooserProps) {
  return <Request key={props.req} {...props} />;
}

function Request({ locale, onPrepare, onDecision, ...input }: ProjectAccessChooserProps) {
  const [started, setStarted] = useState<{ identity: string; signal: AbortSignal } | null>(null);
  const parsed = request.safeParse(input);
  const known = typeof locale === "string" && Object.hasOwn(projectAccessChooserCopy, locale);
  const labels = known ? projectAccessReviewCopy[locale] : projectAccessReviewCopy.en;
  if (
    !known ||
    !parsed.success ||
    parsed.data.currentUserId !== parsed.data.expectedOwnerId ||
    typeof onPrepare !== "function" ||
    typeof onDecision !== "function"
  )
    return <p role="alert">{labels.invalid}</p>;

  // Before submission any change clears the selection. After submission require a
  // new request, even if the original account or project list later comes back.
  const identity = JSON.stringify(parsed.data);
  if (started && (started.identity !== identity || started.signal.aborted))
    return <p role="alert">{projectAccessChooserCopy[locale].changed}</p>;
  if (!parsed.data.projects.length)
    return <p role="status">{projectAccessChooserCopy[locale].empty}</p>;
  return (
    <Selection
      key={identity}
      request={parsed.data}
      locale={locale}
      onPrepare={onPrepare}
      onDecision={onDecision}
      onStart={(signal) => setStarted({ identity, signal })}
    />
  );
}

function Selection({
  request: input,
  locale,
  onPrepare,
  onDecision,
  onStart,
}: Controls & {
  request: z.infer<typeof request>;
  onStart: (signal: AbortSignal) => void;
}) {
  const { currentUserId, email, expectedOwnerId, clientId, req, projects } = input;
  const labels = projectAccessReviewCopy[locale];
  const t = projectAccessChooserCopy[locale];
  const title = useId();
  const group = useId();
  const [selected, setSelected] = useState<string | null>(null);
  const [result, setResult] = useState<
    "ready" | "busy" | "changed" | "error" | PreparedProjectAccess
  >("ready");
  const live = useRef<{
    controller: AbortController;
    sent: boolean;
    selected: string | null;
  } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    live.current = { controller, sent: false, selected: null };
    return () => {
      live.current = null;
      controller.abort();
    };
  }, []);

  const choice = projects.find((p) => p.id === selected);
  async function prepare() {
    const session = live.current;
    if (!session || session.sent || !choice || choice.id !== session.selected) return;
    session.sent = true;
    const { signal } = session.controller;
    onStart(signal);
    setResult("busy");
    try {
      const prepared = await onPrepare(
        { expectedOwnerId, projectId: choice.id, clientId, req },
        signal,
      );
      if (signal.aborted || live.current !== session) return;
      if (!prepared) return setResult("error");
      const candidate = { ...prepared.candidate };
      if (
        prepared.expectedOwnerId !== expectedOwnerId ||
        prepared.req !== req ||
        candidate.projectId !== choice.id ||
        candidate.name !== choice.name ||
        candidate.clientId !== clientId
      )
        return setResult("changed");
      // The review component validates the remaining display fields, permission
      // list and deadlines. Do not spread an arbitrary callback response into props.
      setResult({
        candidate,
        clientName: prepared.clientName,
        reviewVersion: prepared.reviewVersion,
        expectedOwnerId,
        req,
      });
    } catch {
      if (!signal.aborted && live.current === session) setResult("error");
    }
  }

  if (typeof result === "object")
    return (
      <ProjectAccessReview
        {...result}
        currentUserId={currentUserId}
        email={email}
        locale={locale}
        onDecision={onDecision}
      />
    );
  if (result === "changed" || result === "error") return <p role="alert">{t[result]}</p>;
  const busy = result === "busy";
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
        <p>{t.hint}</p>
      </header>
      <dl className="space-y-3 rounded-lg bg-muted/50 p-4">
        {[
          [labels.account, email],
          [labels.clientId, clientId],
        ].map(([label, value]) => (
          <div key={label} className="grid min-w-0 gap-1 sm:grid-cols-[40%_1fr] sm:gap-3">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 font-medium">
              <bdi>{value}</bdi>
            </dd>
          </div>
        ))}
      </dl>
      <fieldset className="min-w-0 space-y-2" disabled={busy}>
        <legend className="font-semibold">{t.projects}</legend>
        {projects.map(({ id, name }) => (
          <label
            key={id}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 has-[:checked]:border-primary focus-within:ring-2 focus-within:ring-ring"
          >
            <Input
              type="radio"
              name={group}
              value={id}
              checked={selected === id}
              className="h-4 w-4 shrink-0 rounded-full p-0 accent-primary shadow-none"
              onChange={() => {
                if (!live.current || live.current.sent) return;
                live.current.selected = id;
                setSelected(id);
              }}
            />
            <span className="min-w-0">
              <bdi className="block font-medium">{name}</bdi>
              <span className="text-xs text-muted-foreground">
                {labels.projectId} <bdi>{id}</bdi>
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <Button
        type="button"
        className="h-auto min-h-11 w-full whitespace-normal"
        disabled={!choice || busy}
        onClick={prepare}
      >
        {t.review}
      </Button>
      <p role="status" aria-atomic="true" className="empty:hidden">
        {busy && t.busy}
      </p>
    </section>
  );
}
