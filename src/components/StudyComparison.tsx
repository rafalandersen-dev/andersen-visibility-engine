import { useState, useRef, useEffect, useLayoutEffect, useId } from "react";
import { z } from "zod";
import { useAppLanguage } from "@/i18n";
import { useAuth } from "@/lib/auth";
import { getActiveProjectRevision, getState, getWorkspaceSaveContext, useStore } from "@/lib/store";
import { downloadSessionGuard } from "@/lib/producer-session";
import { discoveryCoverage, type DiscoverySnapshot } from "@/lib/discovery-coverage";
import { canonicalUuid } from "@/lib/pg-uuid";
import { comparisonText } from "@/i18n/study-comparison";
import { readStudyPairsFn } from "@/lib/study-pairs.functions";
import { StudyPairsReport } from "./StudyPairsReport";
import { Button } from "./ui/button";

const layout = typeof window === "undefined" ? useEffect : useLayoutEffect;
const response = z
  .object({
    panelId: z.string().uuid(),
    panelVersion: z.number().int().positive(),
    report: z
      .object({
        accounted: z.number().int().min(0).max(40),
        eligibleAnswers: z.number().int().min(0).max(40),
        verifiedChanges: z.number().int().min(0).max(200),
        independentlyVerifiedChanges: z.number().int().min(0).max(200).nullable(),
        pairs: z
          .array(
            z
              .object({
                questionId: z.string(),
                baseline: z.boolean(),
                followUp: z.boolean(),
                elapsedMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
              })
              .strict(),
          )
          .max(10),
        missing: z
          .array(z.object({ questionId: z.string(), reason: z.string().min(1).max(100) }).strict())
          .max(10),
      })
      .strict(),
  })
  .strict();
type Report = z.infer<typeof response>["report"];
type Props = {
  ownerId: string;
  projectId: string;
  panelId: string;
  panelVersion: number;
  snapshot: DiscoverySnapshot;
};

function active({ ownerId, projectId }: Props, epoch: number, revision: number) {
  const ctx = getWorkspaceSaveContext(),
    workspace = getState();
  return (
    ctx.hydrated &&
    ctx.epoch === epoch &&
    ctx.userId === ownerId &&
    workspace.hydrated &&
    workspace.userId === ownerId &&
    workspace.activeProjectId === projectId &&
    workspace.projects.filter((p) => p.id === projectId).length === 1 &&
    getActiveProjectRevision() === revision
  );
}

export function StudyComparison(props: Props) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const expires = session?.expires_at;
  const epoch = useStore(() => getWorkspaceSaveContext().epoch);
  const revision = useStore(() => getActiveProjectRevision());
  const ready = useStore(
    (s) =>
      s.hydrated &&
      s.userId === props.ownerId &&
      s.activeProjectId === props.projectId &&
      s.projects.filter((p) => p.id === props.projectId).length === 1,
  );
  if (
    !ready ||
    loading ||
    !expires ||
    !Number.isSafeInteger(expires) ||
    expires * 1000 <= Date.now() ||
    user?.id !== props.ownerId ||
    session?.user?.id !== props.ownerId ||
    !active(props, epoch, revision)
  )
    return null;
  const { ownerId, panelId, panelVersion, projectId, snapshot } = props;
  const coverage = discoveryCoverage(snapshot, { ownerId, panelId, panelVersion });
  const panel = snapshot.panels.find(
    (p) => canonicalUuid(p.panelId) === canonicalUuid(panelId) && p.version === panelVersion,
  );
  if (
    !coverage?.coverageComplete ||
    !panel?.schedule ||
    panel.kind !== "discovery" ||
    panel.questions.length !== 10
  )
    return null;
  const ids = panel.questions.map((q) => q.id);
  const key = JSON.stringify([
    ownerId,
    projectId,
    panelId,
    panelVersion,
    epoch,
    revision,
    expires,
    ids,
    coverage,
  ]);
  return (
    <Bound
      key={key}
      scope={props}
      epoch={epoch}
      revision={revision}
      expires={expires}
      current={isCurrentSession}
      questions={ids}
      accounted={coverage.observed + coverage.knownErasedMinimum}
      complete={coverage.outcomes.complete}
    />
  );
}

function Bound({
  scope,
  epoch,
  revision,
  expires,
  current,
  questions,
  accounted,
  complete,
}: {
  scope: Props;
  epoch: number;
  revision: number;
  expires: number;
  current: () => boolean;
  questions: string[];
  accounted: number;
  complete: number;
}) {
  const language = useAppLanguage(),
    copy = comparisonText[language];
  const id = useId();
  const [display, setDisplay] = useState<"loading" | "error" | Report | null>(null);
  const serial = useRef(0);
  const running = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = () => {
    ++serial.current;
    running.current = false;
    clearTimeout(timer.current);
  };
  const hide = () => {
    clear();
    setDisplay(null);
  };
  layout(() => {
    const onHide = () => {
      if (document.hidden) hide();
    };
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      clear();
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, []);
  const valid = () =>
    !document.hidden && expires * 1000 > Date.now() && active(scope, epoch, revision);
  async function toggle() {
    if (running.current || display !== null) {
      hide();
      return;
    }
    const guard = downloadSessionGuard(current);
    if (!guard() || !valid()) {
      setDisplay("error");
      return;
    }
    const request = ++serial.current;
    const deadline = Math.min(Date.now() + 30000, expires * 1000);
    running.current = true;
    setDisplay("loading");
    timer.current = setTimeout(
      () => {
        if (request === serial.current) {
          clear();
          setDisplay("error");
        }
      },
      Math.max(0, deadline - Date.now()),
    );
    try {
      const { ownerId, projectId, panelId, panelVersion } = scope;
      const raw = await readStudyPairsFn({
        data: { expectedOwnerId: ownerId, projectId, panelId, panelVersion },
      });
      if (request !== serial.current) return;
      const parsed = response.parse(raw);
      const r = parsed.report;
      const ids = [...r.pairs, ...r.missing].map((q) => q.questionId);
      if (
        !guard() ||
        !valid() ||
        Date.now() >= deadline ||
        canonicalUuid(parsed.panelId) !== canonicalUuid(panelId) ||
        parsed.panelVersion !== panelVersion ||
        ids.length !== 10 ||
        new Set(ids).size !== 10 ||
        !questions.every((q) => ids.includes(q)) ||
        r.accounted !== accounted ||
        r.eligibleAnswers > complete ||
        r.eligibleAnswers > r.accounted ||
        r.pairs.length * 2 > r.eligibleAnswers ||
        (r.independentlyVerifiedChanges !== null &&
          r.independentlyVerifiedChanges > r.verifiedChanges) ||
        (r.pairs.length > 0 && r.verifiedChanges < 2)
      )
        throw Error();
      clear();
      setDisplay(r);
      timer.current = setTimeout(hide, Math.min(300000, Math.max(0, expires * 1000 - Date.now())));
    } catch {
      if (request !== serial.current) return;
      clear();
      setDisplay("error");
    }
  }
  return (
    <div className="space-y-2 pt-2">
      <Button
        type="button"
        className="max-w-full h-auto min-h-11 whitespace-normal"
        variant="outline"
        aria-expanded={display !== null}
        aria-controls={id}
        onClick={toggle}
        data-study-open
      >
        {display !== null ? copy.close : copy.open}
      </Button>
      <div id={id} aria-live="polite">
        {display === "loading" ? (
          <p role="status">{copy.loading}</p>
        ) : display === "error" ? (
          <p role="alert" data-study-error>
            {copy.unavailable}
          </p>
        ) : display ? (
          <StudyPairsReport result={display} language={language} />
        ) : null}
      </div>
    </div>
  );
}
