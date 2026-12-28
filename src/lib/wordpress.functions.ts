/**
 * WordPress Connector v1 — server-side publishing via the WordPress REST API
 * with an Application Password (Basic auth). All calls are server-only so the
 * application password is never sent from or exposed to the browser network tab,
 * and it is never logged (only the host + post id are logged).
 */
import { createServerFn } from "@tanstack/react-start";
import { requireSupabaseAuth } from "@/integrations/supabase/auth-middleware";
import { z } from "zod";
import {
  ambiguousTransportFailure,
  classifyHttpFailure,
  PUBLICATION_UNCONFIRMED,
  PublishTransportError,
} from "./publish-outcome";
import { markdownToHtml, slugifyForPublish, unresolvedInternalLinks } from "./markdown";
import type { Project, WordPressPublishResult } from "./types";

/** Refuse to publish while any in-body internal link is unresolved (link-safety P0). */
function assertResolvedLinks(contentMarkdown: string, knownInternalPaths: string[]): void {
  const unresolved = unresolvedInternalLinks(contentMarkdown, new Set(knownInternalPaths));
  if (unresolved.length) {
    throw new PublishTransportError(
      `This article has ${unresolved.length} unverified internal link${
        unresolved.length === 1 ? "" : "s"
      } (${unresolved.join(", ")}). Resolve them in the editor before publishing.`,
      false,
    );
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const asString = (v: unknown): string => (typeof v === "string" ? v : "");
const asNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** UTF-8 safe base64 (works in worker/edge runtimes without Buffer). */
function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function wpBase(siteUrl: string): URL {
  let u = (siteUrl || "").trim();
  if (!u) throw new Error("Add your WordPress site URL in Project Setup.");
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    throw new Error("The WordPress site URL is not valid.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("The WordPress site URL must start with http:// or https://.");
  }
  return parsed;
}

const FRIENDLY_CONNECT =
  "Could not connect to WordPress. Check the site URL and application password.";

/** Make an authenticated WordPress REST request. Never logs credentials. */
async function wpRequest(
  base: URL,
  username: string,
  appPassword: string,
  path: string,
  method: "GET" | "POST",
  body?: unknown,
): Promise<unknown> {
  if (!username.trim() || !appPassword.trim()) {
    throw new Error("Add your WordPress username and application password in Project Setup.");
  }
  const endpoint = `${base.origin}${base.pathname.replace(/\/+$/, "")}/wp-json/wp/v2${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12_000);
  const publishing = method === "POST" && isRecord(body) && body.status === "publish";
  let res: Response;
  let raw: string;
  try {
    res = await fetch(endpoint, {
      method,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${b64(`${username.trim()}:${appPassword}`)}`,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // The response body can stall even after the headers arrive.
    raw = await res.text();
  } catch {
    // Network error or 12s abort: WordPress may or may not have processed it.
    // Never retryable — a retry without a postId would CREATE a second post.
    throw ambiguousTransportFailure(publishing ? PUBLICATION_UNCONFIRMED : FRIENDLY_CONNECT);
  } finally {
    clearTimeout(timer);
  }

  console.info("[wordpress.functions] request", {
    host: base.host,
    path,
    method,
    status: res.status,
  });

  if (publishing && res.ok && res.status !== 200 && res.status !== 201)
    throw ambiguousTransportFailure(PUBLICATION_UNCONFIRMED);
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : undefined;
  } catch {
    parsed = undefined;
  }

  if (res.status === 401 || res.status === 403) {
    throw classifyHttpFailure(
      res.status,
      "WordPress rejected the credentials. Check the username and application password and that the user can publish.",
    );
  }
  if (res.status === 404) {
    throw classifyHttpFailure(
      res.status,
      "WordPress REST API not found at this site URL. Check the URL and that the REST API is enabled.",
    );
  }
  if (!res.ok) {
    throw classifyHttpFailure(res.status, `WordPress returned an error (status ${res.status}).`);
  }
  return parsed;
}

/**
 * Save (or rotate) the WordPress application password. The password goes into
 * the service-role-only secret store — never back into the workspace data the
 * browser hydrates (P0-3 pattern, same as savePublishSecretFn). Empty input is
 * a no-op so the Setup form can re-save settings without knowing the current
 * password.
 */
export const saveWordPressAppPasswordFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({ projectId: z.string().min(1), applicationPassword: z.string().max(500) })
      .parse(input),
  )
  .handler(async ({ data, context }) => {
    const password = data.applicationPassword.trim();
    if (!password) return { passwordSet: false };
    const { storeProjectSecret } = await import("./publish-secret.server");
    await storeProjectSecret(
      context.userId as string,
      data.projectId,
      "wordpressAppPassword",
      password,
    );
    return { passwordSet: true };
  });

/**
 * The saved application password for one of the caller's own projects —
 * store-first with legacy workspace fallback. Used by the connection test when
 * the browser has no password to send (it never receives a saved one).
 */
async function savedWpPassword(userId: string, projectId: string): Promise<string> {
  const { readWorkspaceRow } = await import("./workspace.server");
  const { resolveWordPressAppPassword } = await import("./publish-secret.server");
  const row = await readWorkspaceRow(userId);
  const projects = (row?.data.projects as Project[] | undefined) ?? [];
  const project = projects.find((p) => p.id === projectId);
  return resolveWordPressAppPassword(userId, { id: projectId, wordpress: project?.wordpress });
}

export const testWordPressConnectionFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) =>
    z
      .object({
        siteUrl: z.string(),
        username: z.string(),
        // Empty when testing an already-saved password: the browser never
        // receives it, so the server resolves it from the store instead. A
        // typed value tests THAT value (the pre-save test flow).
        applicationPassword: z.string().default(""),
        projectId: z.string().default(""),
      })
      .parse(input),
  )
  .handler(async ({ data, context }): Promise<WordPressPublishResult> => {
    try {
      const base = wpBase(data.siteUrl);
      const applicationPassword =
        data.applicationPassword.trim() ||
        (data.projectId ? await savedWpPassword(context.userId as string, data.projectId) : "");
      const me = await wpRequest(
        base,
        data.username,
        applicationPassword,
        "/users/me?context=edit",
        "GET",
      );
      const name = isRecord(me) ? asString(me.name) || asString(me.slug) : "";
      return { success: true, message: name ? `Connected as ${name}.` : "Connected to WordPress." };
    } catch (e) {
      // Preserve the transport classification: only a proven-nothing-created
      // failure may be retried by the scheduled runner.
      return {
        success: false,
        error: e instanceof Error ? e.message : FRIENDLY_CONNECT,
        retryable: e instanceof PublishTransportError ? e.retryable : false,
      };
    }
  });

export const ContentInput = z.object({
  // Connector identity — the manual RPC handlers ignore the request's content and
  // credentials, re-reading + re-deriving everything from the caller's own asset
  // (connector-guard.server.ts). Optional/defaulted so the cron transport, which
  // calls publishWordPressLiveDirect with derived args, stays unaffected.
  projectId: z.string().default(""),
  assetId: z.string().default(""),
  siteUrl: z.string(),
  username: z.string(),
  applicationPassword: z.string(),
  postType: z.enum(["post", "page"]).default("post"),
  postId: z.number().optional(),
  title: z.string().default(""),
  contentMarkdown: z.string().default(""),
  // Deterministic Article/FAQPage JSON-LD <script>, appended to the post content
  // at publish (P0.5). Empty string when there's nothing to emit.
  jsonLd: z.string().default(""),
  // Internal paths known to resolve on the site — relative in-body links publish
  // as active links only if in this set (P0.4). Others render as plain text.
  knownInternalPaths: z.array(z.string()).default([]),
  slug: z.string().default(""),
  excerpt: z.string().default(""),
});

function restType(postType: "post" | "page"): string {
  return postType === "page" ? "pages" : "posts";
}
function editUrlFor(base: URL, id: number): string {
  return `${base.origin}${base.pathname.replace(/\/+$/, "")}/wp-admin/post.php?post=${id}&action=edit`;
}

/**
 * Send content to WordPress as a DRAFT. Plain function — no auth middleware — so
 * the RPC wrapper below (after it has re-derived + authorised the args) and any
 * future server caller can share it. Mirrors publishWordPressLiveDirect.
 */
export async function sendWordPressDraftDirect(
  data: z.infer<typeof ContentInput> & { assembledHtml?: string },
): Promise<WordPressPublishResult> {
  {
    try {
      const base = wpBase(data.siteUrl);
      assertResolvedLinks(data.contentMarkdown, data.knownInternalPaths);
      const html =
        (data.assembledHtml ??
          markdownToHtml(data.contentMarkdown, {
            knownInternalPaths: new Set(data.knownInternalPaths),
          })) + data.jsonLd;
      const type = restType(data.postType);
      let result: unknown;
      if (data.postId) {
        // Update existing item; do NOT change its publish status or slug.
        result = await wpRequest(
          base,
          data.username,
          data.applicationPassword,
          `/${type}/${data.postId}`,
          "POST",
          {
            title: data.title,
            content: html,
            ...(data.excerpt ? { excerpt: data.excerpt } : {}),
          },
        );
      } else {
        result = await wpRequest(
          base,
          data.username,
          data.applicationPassword,
          `/${type}`,
          "POST",
          {
            title: data.title,
            content: html,
            status: "draft",
            slug: slugifyForPublish(data.slug || data.title),
            ...(data.excerpt ? { excerpt: data.excerpt } : {}),
          },
        );
      }
      const r = isRecord(result) ? result : {};
      const postId = asNumber(r.id);
      return {
        success: true,
        postId,
        postType: data.postType,
        status: "draft",
        editUrl: postId ? editUrlFor(base, postId) : undefined,
        liveUrl: asString(r.link) || undefined,
        message: "WordPress accepted the content as a draft.",
      };
    } catch (e) {
      // Preserve the transport classification: only a proven-nothing-created
      // failure may be retried by the scheduled runner.
      return {
        success: false,
        error: e instanceof Error ? e.message : FRIENDLY_CONNECT,
        retryable: e instanceof PublishTransportError ? e.retryable : false,
      };
    }
  }
}

/**
 * Manual "send to WordPress draft" RPC. Re-reads + re-derives the content,
 * credentials and connector identity from the caller's own stored asset and runs
 * the SAME publishing checklist as the editor and cron — a hand-rolled call to
 * this endpoint cannot bypass a hard blocker (review fix C). The request's content
 * and credential fields are ignored; a chosen slug must match the saved version.
 */
export const sendContentToWordPressDraftFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => ContentInput.parse(input))
  .handler(async ({ data, context }): Promise<WordPressPublishResult> => {
    let args: z.infer<typeof ContentInput>;
    try {
      const { serverWpArgs } = await import("./connector-guard.server");
      args = await serverWpArgs(context.userId as string, data.projectId, data.assetId, data.slug);
    } catch (e) {
      return {
        success: false,
        error: e instanceof Error ? e.message : FRIENDLY_CONNECT,
        retryable: false,
      };
    }
    const { assertManualQueueClear } = await import("./publication-queue-guard.server");
    await assertManualQueueClear(context.userId, data);
    return sendWordPressDraftDirect(args);
  });

/**
 * Publish (or update) a WordPress post live. Plain function — no auth
 * middleware — so both the browser server fn below and the scheduled-publish
 * cron runner can call it.
 *
 * NOTE: idempotent ONLY when `data.postId` is supplied. Without it this CREATES
 * a new post, which is why interrupted scheduled runs are never blindly retried.
 */
export async function publishWordPressLiveDirect(
  data: z.infer<typeof ContentInput> & { assembledHtml?: string },
): Promise<WordPressPublishResult> {
  {
    try {
      const base = wpBase(data.siteUrl);
      assertResolvedLinks(data.contentMarkdown, data.knownInternalPaths);
      const html =
        (data.assembledHtml ??
          markdownToHtml(data.contentMarkdown, {
            knownInternalPaths: new Set(data.knownInternalPaths),
          })) + data.jsonLd;
      const type = restType(data.postType);
      let result: unknown;
      if (data.postId) {
        result = await wpRequest(
          base,
          data.username,
          data.applicationPassword,
          `/${type}/${data.postId}`,
          "POST",
          {
            title: data.title,
            content: html,
            status: "publish",
            ...(data.excerpt ? { excerpt: data.excerpt } : {}),
          },
        );
      } else {
        // No existing item — create and publish in one call.
        result = await wpRequest(
          base,
          data.username,
          data.applicationPassword,
          `/${type}`,
          "POST",
          {
            title: data.title,
            content: html,
            status: "publish",
            slug: slugifyForPublish(data.slug || data.title),
            ...(data.excerpt ? { excerpt: data.excerpt } : {}),
          },
        );
      }
      const r = isRecord(result) ? result : {};
      const postId = asNumber(r.id);
      // A login page or a draft response cannot confirm the requested live post.
      if (
        !postId ||
        !Number.isSafeInteger(postId) ||
        postId < 1 ||
        (data.postId !== undefined && postId !== data.postId) ||
        r.status !== "publish"
      )
        throw ambiguousTransportFailure(PUBLICATION_UNCONFIRMED);
      const liveUrl = asString(r.link);
      return {
        success: true,
        postId,
        postType: data.postType,
        status: "publish",
        editUrl: postId ? editUrlFor(base, postId) : undefined,
        liveUrl: liveUrl || undefined,
        message: "WordPress published the content live.",
      };
    } catch (e) {
      // Preserve the transport classification: only a proven-nothing-created
      // failure may be retried by the scheduled runner.
      return {
        success: false,
        error: e instanceof Error ? e.message : FRIENDLY_CONNECT,
        retryable: e instanceof PublishTransportError ? e.retryable : false,
      };
    }
  }
}

/**
 * Manual "publish to WordPress live" RPC. Re-derives + authorises the args from
 * the caller's own asset and enforces the full checklist server-side (review fix
 * C) before the live transport runs. The request body is not trusted.
 */
export const publishWordPressContentFn = createServerFn({ method: "POST" })
  .middleware([requireSupabaseAuth])
  .inputValidator((input: unknown) => ContentInput.parse(input))
  .handler(async ({ data, context }): Promise<WordPressPublishResult> => {
    let plan: Awaited<ReturnType<typeof import("./connector-guard.server").serverWpPublication>>;
    try {
      const { serverWpPublication } = await import("./connector-guard.server");
      plan = await serverWpPublication(context.userId as string, data.projectId, data.assetId);
    } catch (e) {
      return {
        success: false,
        error: e instanceof Error ? e.message : FRIENDLY_CONNECT,
        retryable: false,
      };
    }
    const { assertManualQueueClear } = await import("./publication-queue-guard.server");
    await assertManualQueueClear(context.userId, data);
    try {
      const { withManualPublicationEvidence } = await import("./publication-evidence.server");
      return await withManualPublicationEvidence({
        ownerId: context.userId,
        ...plan,
        // Performer provenance (candidate 20260928120000, Codex R4): the server-authenticated interactive
        // session — never the connector owner or a client payload value.
        actor: { actorId: context.userId, initiator: "interactive" },
        publish: () => publishWordPressLiveDirect(plan.args),
        outcome: (r) => ({
          success: r.success,
          retryable: r.retryable,
          liveUrl: r.liveUrl,
          externalId: r.postId ? String(r.postId) : undefined,
        }),
      });
    } catch (e) {
      return {
        success: false,
        error: e instanceof Error ? e.message : FRIENDLY_CONNECT,
        retryable: e instanceof PublishTransportError ? e.retryable : false,
      };
    }
  });
