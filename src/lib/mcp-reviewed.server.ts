import { z } from "zod";

// Only the purpose-specific reader can supply this projection. No access to
// readWorkspaceRow, project defaults, the active project, or mutable client state.
export const keyId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const clientId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const reviewedScopes = z
  .array(
    z.enum(["milo.projects.read", "milo.content.read", "milo.authority.read", "offline_access"]),
  )
  .min(1)
  .max(4)
  .refine((a) => a.includes("milo.projects.read") && new Set(a).size === a.length);
export const reviewedBinding = z
  .object({
    userId: z.string().uuid(),
    clientId,
    projectId: keyId,
    projectGrantId: z.string().uuid(),
    scopes: reviewedScopes,
  })
  .strict();

export interface ProjectReadRequest {
  ownerId: string;
  clientId: string;
  projectId: string;
  grantId: string;
  tool: string;
  scope: string;
  contentId?: string;
}
export type ProjectReader = (request: ProjectReadRequest) => Promise<unknown>;

const empty = z.array(z.never()).length(0);
const names = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => !!s.trim());
const project = z.object({ id: keyId, name: names }).strict();
const item = z
  .object({
    id: keyId,
    projectId: keyId,
    title: z
      .string()
      .min(1)
      .max(4000)
      .refine((s) => !!s.trim()),
  })
  .strict();
const content = item.extend({ markdown: z.string().max(100000).optional() });
const shape = z
  .object({
    projects: z.array(project).length(1),
    services: empty,
    content: z.array(content).max(50),
    opportunities: z.array(item).max(50),
    audits: empty,
    authorityOpportunities: z.array(item).max(50),
  })
  .strict();

const tools = [
  ["list_projects", "projects", "Show the selected project's ID and name."],
  [
    "list_opportunities",
    "opportunities",
    "List the opportunities individually approved for this app.",
  ],
  ["list_content", "content", "List IDs and titles of content individually approved for this app."],
  ["get_content", "content", "Read one approved title and its reviewed text, if included."],
  [
    "list_authority_opportunities",
    "authorityOpportunities",
    "List approved authority opportunities.",
  ],
] as const;
const args = z.object({ projectId: keyId.optional() }).strict();
const contentArgs = args.extend({ contentId: keyId });
const idInput = { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" };
type Entry = { id?: string | number | null; method?: string; params?: Record<string, unknown> };

export async function reviewedDispatch(
  binding: unknown,
  msg: Entry,
  reader: ProjectReader | undefined,
  required: Readonly<Record<string, string>>,
) {
  const response = { jsonrpc: "2.0", id: msg.id ?? null };
  const deny = () => ({
    ...response,
    error: { code: -32002, message: "Insufficient scope for this tool." },
  });
  const parsed = reviewedBinding.safeParse(binding);
  if (!parsed.success || !reader) return deny();
  const b = parsed.data;
  const permitted = tools.filter(([name]) => b.scopes.some((s) => s === required[name]));
  const list = msg.method === "tools/list";
  const name = list ? "list_projects" : msg.params?.name;
  const def = permitted.find(([id]) => name === id);
  if (!def || (!list && msg.method !== "tools/call")) return deny();
  const [tool, collection] = def;
  const input = list ? {} : msg.params?.arguments;
  const valid = (tool === "get_content" ? contentArgs : args).safeParse(
    input === undefined ? {} : input,
  );
  if (
    !valid.success ||
    (valid.data.projectId !== undefined && valid.data.projectId !== b.projectId)
  )
    return deny();
  const contentId = "contentId" in valid.data ? (valid.data.contentId as string) : undefined;
  try {
    const raw = await reader({
      ownerId: b.userId,
      clientId: b.clientId,
      grantId: b.projectGrantId,
      projectId: b.projectId,
      tool,
      scope: required[tool],
      ...(contentId ? { contentId } : {}),
    });
    const parsedSnapshot = shape.safeParse(raw);
    if (!parsedSnapshot.success) return deny();
    const snapshot = parsedSnapshot.data;
    if (
      snapshot.projects[0].id !== b.projectId ||
      new TextEncoder().encode(JSON.stringify(snapshot)).length > 131072
    )
      return deny();
    for (const key of ["content", "opportunities", "authorityOpportunities"] as const) {
      const rows = snapshot[key];
      if (key !== collection && rows.length) return deny();
      if (
        rows.some((row) => row.projectId !== b.projectId) ||
        new Set(rows.map((row) => row.id)).size !== rows.length
      )
        return deny();
    }
    if (tool !== "get_content" && snapshot.content.some((row) => "markdown" in row)) return deny();
    if (contentId && (snapshot.content.length !== 1 || snapshot.content[0].id !== contentId))
      return deny();
    if (list) {
      const exposed = permitted.map(([id, , description]) => ({
        name: id,
        description,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            projectId: idInput,
            ...(id === "get_content" ? { contentId: idInput } : {}),
          },
          required: id === "get_content" ? ["contentId"] : [],
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      }));
      return { ...response, result: { tools: exposed } };
    }
    const value = contentId ? snapshot.content[0] : snapshot[collection];
    return { ...response, result: { content: [{ type: "text", text: JSON.stringify(value) }] } };
  } catch {
    // Includes lock conflicts, inaccessible rows and unavailable stores.
    return deny();
  }
}
