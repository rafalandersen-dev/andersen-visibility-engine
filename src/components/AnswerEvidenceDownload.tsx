import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { useAppLanguage } from "@/i18n";
import { evidenceTrace } from "@/i18n/evidence-trace";
import { useAuth } from "@/lib/auth";
import { downloadSessionGuard } from "@/lib/producer-session";
import { getState, getActiveProjectRevision, getWorkspaceSaveContext, useStore } from "@/lib/store";
import { createFreshExport } from "@/lib/fresh-export";
import { readAnswerEvidenceFn } from "@/lib/answer-evidence.functions";
import {
  evidenceProjectId,
  evidencePromptRowSchema,
  evidenceRowSchema,
} from "@/lib/answer-evidence";
import { Button } from "./ui/button";

const schema = z
  .object({
    prompts: z.array(evidencePromptRowSchema).max(200),
    answers: z.array(evidenceRowSchema).max(100),
  })
  .strict();
type Snapshot = z.infer<typeof schema>;
type Props = {
  ownerId: string;
  projectId: string;
  snapshot: Snapshot | undefined;
  disabled: boolean;
  label: string;
  className: string;
  onBusyChange?: (busy: boolean) => void;
};
type Authenticated = Props & {
  expires: number;
  snapshot: Snapshot;
  isCurrentSession: () => boolean;
};
type Active = Authenticated & { epoch: number; revision: number };
const layout = typeof window === "undefined" ? useEffect : useLayoutEffect;

function unavailable({ className, label }: Props) {
  return (
    <Button className={className} type="button" variant="outline" data-answer-export disabled>
      {label}
    </Button>
  );
}

export function AnswerEvidenceDownload(props: Props) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const expires = session?.expires_at;
  if (
    loading ||
    !user ||
    user.id !== props.ownerId ||
    !session ||
    session.user.id !== props.ownerId ||
    !expires ||
    !Number.isSafeInteger(expires) ||
    expires * 1000 <= Date.now() ||
    !props.snapshot ||
    !evidenceProjectId.safeParse(props.projectId).success
  )
    return unavailable(props);
  return (
    <Scoped
      {...props}
      snapshot={props.snapshot}
      expires={expires}
      isCurrentSession={isCurrentSession}
    />
  );
}

function Scoped(props: Authenticated) {
  const epoch = useStore(() => getWorkspaceSaveContext().epoch);
  const revision = useStore(() => getActiveProjectRevision());
  const ready = useStore(
    (s) =>
      s.hydrated &&
      s.userId === props.ownerId &&
      s.activeProjectId === props.projectId &&
      s.projects.filter((p) => p.id === props.projectId).length === 1,
  );
  if (!ready) return unavailable(props);
  return (
    <Bound
      key={JSON.stringify([props.ownerId, props.projectId, epoch, revision, props.expires])}
      {...props}
      epoch={epoch}
      revision={revision}
    />
  );
}

function valid({ ownerId, projectId, epoch, revision, expires }: Active) {
  const context = getWorkspaceSaveContext();
  const state = getState();
  return (
    context.hydrated &&
    context.userId === ownerId &&
    context.epoch === epoch &&
    getActiveProjectRevision() === revision &&
    state.hydrated &&
    state.userId === ownerId &&
    state.activeProjectId === projectId &&
    state.projects.filter((row) => row.id === projectId).length === 1 &&
    expires * 1000 > Date.now() &&
    !document.hidden &&
    (typeof navigator === "undefined" || navigator.onLine !== false)
  );
}

function saveFile(projectId: string, data: Snapshot, current: () => boolean) {
  if (!current()) throw Error();
  const payload = {
    format: "milo-owner-answer-evidence-v1",
    projectId,
    verified: false,
    exportedAt: new Date().toISOString(),
    prompts: data.prompts,
    answers: data.answers,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = `milo-answer-evidence-${projectId}.json`;
    link.hidden = true;
    document.body.appendChild(link);
    if (!current()) throw Error();
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    link.remove();
  }
}

function Bound(props: Active) {
  const { snapshot, projectId, ownerId, disabled, className, label, onBusyChange } = props;
  const copy = evidenceTrace[useAppLanguage()];
  const client = useQueryClient();
  const [controller] = useState(() => createFreshExport<Snapshot>());
  const [notice, setNotice] = useState<"downloadBusy" | "downloadChanged" | "downloadError" | null>(
    null,
  );
  const serial = useRef(0);
  const running = useRef(false);
  layout(() => {
    function stop() {
      serial.current++;
      controller.cancel();
      if (running.current) onBusyChange?.(false);
      running.current = false;
    }
    function hide() {
      stop();
      setNotice(null);
    }
    function visibility() {
      if (document.hidden) hide();
    }
    setNotice(null);
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      stop();
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [controller, snapshot, disabled, onBusyChange]);
  async function begin() {
    if (disabled || running.current) return;
    const sessionActive = downloadSessionGuard(props.isCurrentSession);
    const id = ++serial.current;
    const key = ["answer-evidence", ownerId, projectId];
    const start = client.getQueryState(key);
    const current = () => {
      const q = client.getQueryState(key);
      return (
        id === serial.current &&
        sessionActive() &&
        valid(props) &&
        !!start &&
        !!q &&
        q.status === "success" &&
        q.fetchStatus === "idle" &&
        q.isInvalidated === false &&
        q.data === snapshot &&
        q.dataUpdatedAt === start.dataUpdatedAt &&
        q.dataUpdateCount === start.dataUpdateCount
      );
    };
    running.current = true;
    onBusyChange?.(true);
    setNotice("downloadBusy");
    const result = await controller.run({
      current,
      read: async () =>
        schema.parse(await readAnswerEvidenceFn({ data: { expectedOwnerId: ownerId, projectId } })),
      matches: (fresh) => JSON.stringify(fresh) === JSON.stringify(schema.parse(snapshot)),
      save: (fresh, stillCurrent) => saveFile(projectId, fresh, stillCurrent),
    });
    if (id !== serial.current) return;
    running.current = false;
    onBusyChange?.(false);
    setNotice(
      result === "changed" ? "downloadChanged" : result === "failed" ? "downloadError" : null,
    );
  }
  return (
    <>
      <Button
        className={className}
        type="button"
        variant="outline"
        data-answer-export
        disabled={disabled || notice === "downloadBusy"}
        onClick={() => void begin()}
      >
        {label}
      </Button>
      {notice && (
        <p
          role={notice === "downloadBusy" ? "status" : "alert"}
          className="w-full text-sm text-muted-foreground"
        >
          {copy[notice]}
        </p>
      )}
    </>
  );
}
