import { createClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";
import type { Database } from "@/integrations/supabase/types";
import { projectRpc } from "./project-rpc.server";

const sql = "SELECT pilot_bound.resolve($1)";
const arg = "b".repeat(64);
const message = "Project operation unavailable";
function fixture(reply: () => Promise<Response>) {
  const transport = vi.fn(reply);
  const sdk = createClient<Database>("https://project-fixture.invalid", "local-fixture", {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: transport },
  });
  const control = new AbortController();
  return { one: projectRpc(sdk, control.signal), transport, control };
}
describe("service-only project RPC transport", () => {
  it("only sends parameters for the exact operations and signatures in the project services", async () => {
    const { one, transport } = fixture(async () => Response.json(null));
    for (const other of [
      sql + " ",
      "SELECT pilot_bound.disconnect($1,$2)",
      "SELECT pilot_bound.owner_context($1)",
      "resolve",
      "SELECT pilot_bound.resolve($2)",
      "SELECT public.consume_refresh_token($1)",
      "constructor",
    ]) {
      await expect(one(other, other.includes("disconnect") ? [arg, arg] : [arg])).rejects.toThrow(
        message,
      );
    }
    for (const args of [[], [arg, arg], [null], [undefined], [{ toJSON: () => arg }], new Array(1)])
      await expect(one(sql, args)).rejects.toThrow(message);
    await expect(one("SELECT pilot_bound.connections($1,$2,$3)", [arg, null, 51])).rejects.toThrow(
      message,
    );
    await expect(
      one("SELECT pilot_bound.decide($1,$2,$3,$4)", [arg, arg, arg, "true"]),
    ).rejects.toThrow(message);
    expect(transport).not.toHaveBeenCalled();
  });
  it("keeps a confirmed SQL null distinct from an unavailable service", async () => {
    const { one, transport } = fixture(async () => Response.json(null));
    expect(await one(sql, [arg])).toBeNull();
    expect(transport).toHaveBeenCalledTimes(1);
  });
  it("does not start an aborted request", async () => {
    const { one, control, transport } = fixture(async () => Response.json(true));
    control.abort();
    await expect(one(sql, [arg])).rejects.toThrow(message);
    expect(transport).not.toHaveBeenCalled();
  });
  it("discards a late reply even if the transport ignored cancellation", async () => {
    const { one, control, transport } = fixture(async () => {
      control.abort();
      return Response.json(true);
    });
    await expect(one(sql, [arg])).rejects.toThrow(message);
    expect(transport).toHaveBeenCalledTimes(1);
  });
  for (const failure of ["network", "status", "empty", "invalid"]) {
    it(
      "does not retry or disclose details when the transaction result is uncertain (" +
        failure +
        ")",
      async () => {
        const { one, transport } = fixture(async () => {
          if (failure === "network") throw Error("provider " + arg);
          if (failure === "status") return Response.json({ message: arg }, { status: 503 });
          if (failure === "empty") return new Response(null, { status: 204 });
          return new Response("invalid " + arg);
        });
        const result = one("SELECT pilot_bound.revoke($1,$2)", [arg, arg]);
        await expect(result).rejects.toEqual(new Error(message));
        expect(transport).toHaveBeenCalledTimes(1);
      },
    );
  }
});
