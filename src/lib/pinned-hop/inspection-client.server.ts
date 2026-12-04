import { isIP } from "node:net";
import type { PinnedResource } from "../homepage-fetch.server";
import type { PinnedHopConfig } from "./client.server";
import { pinnedHopConfigFromEnv } from "./readiness.server";
import {
  inspectionResponse,
  INSPECTION_MAX_RESPONSE,
  INSPECTION_SERVICE,
  INSPECTION_ORIGIN,
  type InspectionResource,
} from "./inspection-protocol";
import {
  HOP_LABELS,
  readLimited,
  HOP_MIN_MS,
  HOP_MAX_MS,
  HOP_SIGNATURE_HEADER,
  challengeResponseSchema,
  fromBase64,
  importHopKey,
  randomHex16,
  signHop,
  utf8,
  verifyHop,
  type HopLabel,
} from "./protocol";

export function inspectionConfig(origin: string) {
  if (origin !== INSPECTION_ORIGIN) return null;
  const config = pinnedHopConfigFromEnv();
  return config?.endpoint.replace(/\/+$/, "") === INSPECTION_SERVICE ? config : null;
}

// Called only after robots authorization, durable reservation, DNS and address promotion.
// Startup readiness has its own budget and is never performed inside admission.
export async function readAdmittedInspection(
  config: PinnedHopConfig,
  resource: InspectionResource,
  address: string,
  signal: AbortSignal,
  deadline: number,
  pending: (inFlight: boolean) => void,
): Promise<PinnedResource | null> {
  const now = config.now ?? (() => performance.now());
  const onTime = () => {
    signal.throwIfAborted();
    if (now() >= deadline) throw new Error("timeout");
  };
  const key = typeof config.key === "string" ? await importHopKey(config.key) : config.key;
  const post = async (
    path: string,
    value: unknown,
    label: HopLabel,
    responseLabel: HopLabel,
    cap: number,
    beforeSend?: () => void,
  ) => {
    const body = utf8(JSON.stringify(value));
    const signature = await signHop(key, label, body);
    onTime();
    beforeSend?.();
    const response = await (config.fetchImpl ?? fetch)(
      config.endpoint.replace(/\/+$/, "") + "/v1/milo-inspection/" + path,
      {
        method: "POST",
        headers: { "content-type": "application/json", [HOP_SIGNATURE_HEADER]: signature },
        redirect: "manual",
        cache: "no-store",
        credentials: "omit",
        signal,
        body,
      },
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("transport_unavailable");
    }
    const bytes = await readLimited(response, cap, signal);
    if (!(await verifyHop(key, responseLabel, bytes, response.headers.get(HOP_SIGNATURE_HEADER))))
      throw new Error("response_invalid");
    onTime();
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  };
  const clientNonce = randomHex16();
  const issued = challengeResponseSchema.parse(
    await post(
      "challenge",
      { v: 1, purpose: "milo-inspection", clientNonce },
      HOP_LABELS.inspectionChallengeRequest,
      HOP_LABELS.inspectionChallengeResponse,
      1024,
    ),
  );
  if (issued.clientNonce !== clientNonce) throw new Error("response_invalid");
  // Leave signing and return margins inside the original eight-second read budget.
  const maxMs = Math.min(HOP_MAX_MS, Math.floor(deadline - now() - 1000));
  if (maxMs < HOP_MIN_MS) throw new Error("timeout");
  const requestId = crypto.randomUUID();
  const result = inspectionResponse.parse(
    await post(
      "read",
      {
        v: 1,
        purpose: "milo-inspection",
        hop: 0,
        requestId,
        resource,
        address,
        family: isIP(address),
        maxMs,
        expiresAt: Date.now() + maxMs,
        incarnation: issued.incarnation,
        nonce: issued.nonce,
      },
      HOP_LABELS.inspectionRequest,
      HOP_LABELS.inspectionResponse,
      INSPECTION_MAX_RESPONSE,
      () => {
        if (deadline - now() < maxMs + 750) throw new Error("timeout");
        pending(true);
      },
    ),
  );
  if (
    result.requestId !== requestId ||
    result.nonce !== issued.nonce ||
    result.resource !== resource
  )
    throw new Error("response_invalid");
  onTime();
  pending(false); // The authenticated service has finished this exact read.
  const evidence = result.evidence;
  if (!evidence || (evidence.status >= 300 && evidence.status < 400)) return null;
  const headers: Record<string, string> = {};
  if (evidence.media) headers["content-type"] = evidence.media;
  if (evidence.ranged) headers["content-range"] = "present";
  if (evidence.directives.length) headers["x-robots-tag"] = evidence.directives.join(", ");
  return {
    url: INSPECTION_ORIGIN + resource,
    headers,
    status: evidence.status,
    contentAccepted: Boolean(evidence.media),
    body: fromBase64(evidence.bodyB64),
    truncated: evidence.partial,
    observedAt: new Date().toISOString(),
  };
}
