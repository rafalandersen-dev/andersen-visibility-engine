import { PUBLIC_AUDIT_CATEGORY_KEYS, type PublicAiVisibilityAudit } from "./public-audit";

/** The endpoint did not provide a usable audit error response. The UI offers
 * project setup instead of encouraging an immediate retry of this request. */
export class PublicAuditUnavailableError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = "PublicAuditUnavailableError";
  }
}

export interface PublicAuditHttpInput {
  url: string;
  language?: string;
  botProof: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isScore(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function isStatus(value: unknown): boolean {
  return value === "strong" || value === "okay" || value === "needsWork";
}

function isSignals(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    ["title", "metaDescription", "h1", "detectedBusinessName"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["headings", "detectedServices", "detectedLocations"].every(
      (key) => value[key] === undefined || isStringArray(value[key]),
    ) &&
    ["hasFaqSignals", "hasContactSignals", "hasTrustSignals"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    )
  );
}

/** Validate the wire contract before rendering. Do not normalize missing results
 * here: doing so would invent scores or evidence after a broken response. */
function isAudit(value: unknown): value is PublicAiVisibilityAudit {
  if (!isRecord(value)) return false;
  const categories = value.categories;
  return (
    ["id", "url", "normalizedUrl", "auditedAt", "summary", "disclaimer"].every(
      (key) => typeof value[key] === "string",
    ) &&
    isScore(value.overall) &&
    isStatus(value.status) &&
    isRecord(categories) &&
    PUBLIC_AUDIT_CATEGORY_KEYS.every((key) => {
      const category = categories[key];
      return (
        isRecord(category) &&
        isScore(category.score) &&
        isStatus(category.status) &&
        typeof category.explanation === "string" &&
        isStringArray(category.suggestions)
      );
    }) &&
    ["topIssues", "quickWins", "recommendedActions"].every((key) => isStringArray(value[key])) &&
    (value.extractedSignals === undefined || isSignals(value.extractedSignals))
  );
}

const endpointUnavailable = () =>
  new PublicAuditUnavailableError(
    "The free audit service is currently unavailable. You can return later or continue to project setup.",
  );

export async function runPublicAudit(
  input: PublicAuditHttpInput,
  fetchImpl: typeof fetch = fetch,
): Promise<PublicAiVisibilityAudit> {
  const configuredUrl = import.meta.env.VITE_PUBLIC_AUDIT_API_URL as string | undefined;
  const configuredPath = configuredUrl?.trim();
  const endpoint =
    configuredPath && /^\/[a-z\d][a-z\d/_-]*$/i.test(configuredPath)
      ? configuredPath
      : "/api/public-audit";
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 60_000);
  let response: Response;
  let payload: unknown;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      credentials: "omit",
      mode: "same-origin",
      redirect: "error",
      signal: controller.signal,
    });
    payload = await response.json().catch(() => undefined);
    if (controller.signal.aborted) throw endpointUnavailable();
  } catch {
    throw endpointUnavailable();
  } finally {
    clearTimeout(deadline);
  }
  const errorEnvelope =
    payload && typeof payload === "object" && "error" in payload ? payload.error : undefined;
  const publicMessage =
    errorEnvelope &&
    typeof errorEnvelope === "object" &&
    "message" in errorEnvelope &&
    typeof errorEnvelope.message === "string" &&
    errorEnvelope.message.trim()
      ? errorEnvelope.message
      : undefined;
  if (!response.ok) {
    // These statuses without a usable envelope do not establish a root cause.
    const notWired = [404, 501, 502, 503].includes(response.status) && !publicMessage;
    if (notWired) throw endpointUnavailable();
    const message =
      publicMessage ?? "The audit is temporarily unavailable. Please try again later.";
    throw new Error(message);
  }
  if (!isAudit(payload)) {
    throw new PublicAuditUnavailableError(
      "The audit returned an invalid response. Please try again later.",
    );
  }
  return payload;
}

declare global {
  interface Window {
    turnstile?: {
      render: (
        element: HTMLElement,
        options: {
          sitekey: string;
          action: string;
          theme: "auto";
          callback: (token: string) => void;
          "expired-callback": () => void;
          "timeout-callback": () => void;
          "error-callback": () => void;
        },
      ) => string;
      remove: (widgetId: string) => void;
    };
  }
}

/** A failed widget offers a manual retry. Late callbacks must never reactivate a stale proof. */
export function mountAuditCheck(
  element: HTMLElement,
  siteKey: string,
  onToken: (token: string | null) => void,
) {
  let active = true;
  let widgetId: string | undefined;
  let script: HTMLScriptElement | null = null;
  const fail = () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
    if (!window.turnstile) script?.remove();
    onToken(null);
  };
  let timer = setTimeout(fail, 15_000);
  const render = () => {
    if (!active) return;
    clearTimeout(timer);
    if (!window.turnstile) return fail();
    timer = setTimeout(fail, 120_000);
    try {
      widgetId = window.turnstile.render(element, {
        sitekey: siteKey,
        action: "public_audit",
        theme: "auto",
        callback: (token) => {
          if (!active) return;
          clearTimeout(timer);
          if (!token) return fail();
          onToken(token);
        },
        "expired-callback": fail,
        "error-callback": fail,
        "timeout-callback": fail,
      });
    } catch {
      fail();
    }
  };

  if (window.turnstile) {
    render();
  } else {
    const scriptId = "milo-turnstile-script";
    script = document.getElementById(scriptId) as HTMLScriptElement | null;
    const existing = Boolean(script);
    if (!script) {
      script = document.createElement("script");
      script.id = scriptId;
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.defer = true;
    }
    script.addEventListener("load", render, { once: true });
    script.addEventListener("error", fail, { once: true });
    if (!existing) document.head.appendChild(script);
  }

  return () => {
    active = false;
    clearTimeout(timer);
    script?.removeEventListener("load", render);
    script?.removeEventListener("error", fail);
    if (widgetId && window.turnstile) window.turnstile.remove(widgetId);
  };
}
