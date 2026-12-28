import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleMcpMessage, mcpToolNames, buildMcpAuditEvent } from "./mcp.server";

const read = vi.hoisted(() => vi.fn());
vi.mock("./workspace.server", () => ({ readWorkspaceRow: read }));
const first = { id: "p1", name: "One", businessName: "SYNTHETIC_ONE" };
const second = { id: "p2", name: "Two", businessName: "SYNTHETIC_TWO" };
const draft = { id: "post", projectId: first.id, markdown: "SYNTHETIC_BODY" };
const sample = (projects: unknown[], content: unknown[] = [draft]) =>
  read.mockResolvedValue({ data: { projects, content } });
const grant = {
  userId: "owner",
  scopes: ["milo.projects.read", "milo.content.read", "milo.insights.read", "milo.authority.read"],
};
function msg(name: string, args: unknown) {
  return { method: "tools/call", id: 2, params: { name, arguments: args } };
}
const run = (name: string, args?: unknown) => handleMcpMessage(grant, msg(name, args));
const denied = { error: { code: -32002 } };
const output = (res: unknown) =>
  JSON.parse((res as { result: { content: { text: string }[] } }).result.content[0].text);
beforeEach(() => {
  read.mockReset();
  sample([first]);
});
describe("project selection on existing MCP reads", () => {
  it("selects the sole project on omission, never as a replacement for a different id", async () => {
    expect(output(await run("get_project_brief"))).toMatchObject({ id: first.id });
    const other = await run("get_project_brief", { projectId: second.id });
    expect(JSON.stringify(other)).not.toContain(first.businessName);
    expect(JSON.stringify(other)).toContain("Project not found");
    expect(other).toMatchObject({ result: { isError: true } });
    expect(
      buildMcpAuditEvent(msg("get_project_brief", { projectId: second.id }), other)?.detail,
    ).toEqual({ method: "tools/call", tool: "get_project_brief", ok: false });
  });
  it("validates explicit selection across all nine reads, including legacy tokens", async () => {
    for (const scopes of [grant.scopes, null])
      for (const name of mcpToolNames()) {
        for (const projectId of [null, undefined, 0, false, ["p1"], {}, "", " ", " p1", "p1 "]) {
          const response = await handleMcpMessage(
            { ...grant, scopes },
            msg(name, { projectId, contentId: "post" }),
          );
          expect(response).toMatchObject({ error: { code: -32602 } });
          expect(JSON.stringify(response)).not.toContain("SYNTHETIC");
        }
      }
    expect(read).not.toHaveBeenCalled();
    const bad = msg("list_projects", { projectId: 0 });
    expect(buildMcpAuditEvent(bad, await handleMcpMessage(grant, bad))).toEqual({
      event: "mcp_call",
      detail: { method: "tools/call", tool: "list_projects", ok: false },
    });
  });
  it("does not default malformed arguments to account-wide listing", async () => {
    for (const args of [null, 0, "p1", []])
      expect(await run("list_projects", args)).toMatchObject({ error: { code: -32602 } });
    expect(read).not.toHaveBeenCalled();
  });
  it("lists all projects only when unfiltered and requires an exact single match for a filter", async () => {
    sample([first, second]);
    expect(output(await run("list_projects", {}))).toHaveLength(2);
    expect(output(await run("list_projects", { projectId: first.id }))).toMatchObject([
      { id: "p1" },
    ]);
    expect(output(await run("list_projects", { projectId: "unavailable" }))).toEqual([]);
    expect(output(await run("get_project_brief", {}))).toHaveProperty("error");
    sample([first, { ...first, businessName: "Duplicate" }]);
    expect(output(await run("get_project_brief", { projectId: first.id }))).toHaveProperty("error");
    expect(output(await run("list_projects", { projectId: first.id }))).toEqual([]);
  });
  it("supports content by id with an optional matching project and denies mismatches, orphans or ambiguity", async () => {
    sample([first, second]);
    expect(output(await run("get_content", { contentId: draft.id }))).toMatchObject({
      markdown: draft.markdown,
    });
    expect(
      output(await run("get_content", { contentId: draft.id, projectId: first.id })),
    ).toMatchObject({ markdown: draft.markdown });
    expect(
      output(await run("get_content", { contentId: draft.id, projectId: second.id })),
    ).toHaveProperty("error");
    for (const [projects, content] of [
      [[second], [draft]],
      [[first, first], [draft]],
      [[first], [draft, draft]],
      [
        [first, second],
        [draft, { ...draft, projectId: second.id }],
      ],
      [[first], [{ ...draft, projectId: "" }]],
    ]) {
      sample(projects, content);
      const res = await run("get_content", { contentId: draft.id });
      expect(JSON.stringify(res)).not.toContain(draft.markdown);
      expect(res).toMatchObject({ result: { isError: true } });
    }
  });
  it("keeps denied actions outside the workspace read and audit payload", async () => {
    const m = msg("get_content", { projectId: "p1", contentId: "SYNTHETIC" });
    const res = await handleMcpMessage({ ...grant, scopes: ["milo.projects.read"] }, m);
    expect(res).toMatchObject(denied);
    expect(read).not.toHaveBeenCalled();
    expect(buildMcpAuditEvent(m, res)).toEqual({
      event: "mcp_denied",
      detail: { tool: "get_content", requiredScope: "milo.content.read" },
    });
  });
});
