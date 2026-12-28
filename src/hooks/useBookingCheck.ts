import { useEffect, useMemo, useState } from "react";
import {
  getState,
  getWorkspaceSaveContext,
  hasUnsavedWorkspaceChanges,
  useStore,
} from "@/lib/store";
import {
  bookingStatusSchema,
  type BookingStatus,
  type BookingStatusInput,
} from "@/lib/booking-status";
import { inspectBookingStatusFn } from "@/lib/booking-status.functions";
import { savedAssetKey } from "@/lib/schedule-snapshot";
import { instantKey } from "@/lib/schedule-instant";
import type { ContentAsset } from "@/lib/types";

type Prior = NonNullable<BookingStatusInput["previous"]>;
type Result = BookingStatus | "unknown" | "checking" | "unsaved";
export const CHECK_TIMEOUT = 15_000;
const EXPIRES = 5 * 60_000;

export function bookingState(result: Result) {
  if (typeof result === "string") return result;
  // A new booking wins even if its predecessor has the same timestamp.
  if (!result.active && result.previous === "cancelled") return "cancelled";
  return result.mirror;
}

export function bookingControls(result: Result, asset: ContentAsset) {
  const valid = typeof result !== "string";
  const empty = valid && !result.active && result.mirror === "empty";
  const row = valid && result.active;
  const cancel =
    !!row &&
    row.status !== "publishing" &&
    row.status === asset.scheduledPublishStatus &&
    instantKey(row.publishAt) !== null &&
    instantKey(row.publishAt) === instantKey(asset.scheduledPublishAt ?? "") &&
    (asset.scheduledPublishQueueId === undefined || asset.scheduledPublishQueueId === row.id) &&
    (asset.scheduledPublishedUpdate === undefined ||
      asset.scheduledPublishedUpdate.queueId === row.id) &&
    (result.mirror === "matched" || result.mirror === "legacy" || result.mirror === "conflict");
  // A changed live update may no longer be valid to resume. Still let the
  // owner cancel the exact matching slot via the normal independent preflight.
  return { manual: empty, schedule: empty || (cancel && result.mirror !== "conflict"), cancel };
}

// Read a snapshot only. Never apply a workspace bundle or restore intent here.
// Every write remains subject to its own fresh server-side preconditions.
export function useBookingCheck(
  asset: ContentAsset,
  owner: string | undefined,
  visible: boolean,
  saved: boolean,
  acting: boolean,
) {
  const epoch = getWorkspaceSaveContext().epoch;
  const rev = useStore((s) => s.rev);
  const scope = useMemo(
    () => ({ owner, epoch, projectId: asset.projectId, id: asset.id }),
    [owner, epoch, asset.projectId, asset.id],
  );
  const [last, setLast] = useState<{ scope: typeof scope; prior: Prior } | null>(null);
  const prior = last?.scope === scope ? last.prior : undefined;
  const [nonce, bump] = useState(0);
  const [hidden, setHidden] = useState(false);
  const [snapshot, setSnapshot] = useState<{ request: object; result: Result }>();
  const request = useMemo(
    () => ({ scope, rev, asset, visible, saved, acting, hidden, nonce, prior }),
    [scope, rev, asset, visible, saved, acting, hidden, nonce, prior],
  );
  const check = () => bump((n) => n + 1);

  useEffect(() => {
    if (!visible) return;
    // A normal pageshow or initial focus can arrive after the initial read
    // starts. Only invalidate on return from a real suspension or lost focus.
    let suspended = document.hidden;
    let blurred = false;
    function leave() {
      blurred = true;
    }
    function hide() {
      suspended = true;
      setHidden(true);
    }
    function wake() {
      if (document.hidden) return;
      if (suspended || blurred) check();
      suspended = false;
      blurred = false;
      setHidden(false);
    }
    function visibility() {
      if (document.hidden) hide();
      else wake();
    }
    window.addEventListener("blur", leave);
    window.addEventListener("focus", wake);
    window.addEventListener("pageshow", wake);
    window.addEventListener("pagehide", hide);
    document.addEventListener("visibilitychange", visibility);
    setHidden(document.hidden);
    return () => {
      window.removeEventListener("blur", leave);
      window.removeEventListener("focus", wake);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("pagehide", hide);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [visible]);

  useEffect(() => {
    if (!request.visible || !request.saved || request.acting || request.hidden || document.hidden)
      return;
    const { scope, rev, asset, prior } = request;
    const { owner, epoch, projectId, id } = scope;
    let active = true;
    function current() {
      const session = getWorkspaceSaveContext();
      const state = getState();
      return (
        active &&
        !!owner &&
        session.epoch === epoch &&
        session.hydrated &&
        session.userId === owner &&
        state.activeProjectId === projectId &&
        state.rev === rev &&
        state.content.includes(asset) &&
        !hasUnsavedWorkspaceChanges() &&
        !document.hidden
      );
    }
    const timeout = setTimeout(() => {
      active = false;
      setSnapshot({ request, result: "unknown" });
    }, CHECK_TIMEOUT);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        if (!current()) throw new Error();
        const key = await savedAssetKey(asset);
        if (!current()) throw new Error();
        const raw = await inspectBookingStatusFn({
          data: {
            projectId,
            assetId: id,
            rev,
            savedAssetKey: key,
            ...(prior ? { previous: prior } : {}),
          },
        });
        const result = bookingStatusSchema.parse(raw);
        if (!current() || (result.previous !== "unknown" && !prior)) throw new Error();
        setSnapshot({ request, result });
        expiry = setTimeout(() => setSnapshot({ request, result: "unknown" }), EXPIRES);
      } catch {
        if (active) setSnapshot({ request, result: "unknown" });
      } finally {
        clearTimeout(timeout);
      }
    }
    void read();
    return () => {
      active = false;
      clearTimeout(timeout);
      clearTimeout(expiry);
    };
  }, [request]);

  const result: Result = !saved
    ? "unsaved"
    : !visible || acting || hidden
      ? "unknown"
      : snapshot?.request === request
        ? snapshot.result
        : "checking";
  return {
    result,
    state: bookingState(result),
    controls: bookingControls(result, asset),
    check,
    remember: (prior: Prior) => setLast({ scope, prior }),
    forget: () => setLast(null),
  };
}
