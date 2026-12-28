import { z } from "zod";
import { weeklySummarySchema } from "./weekly-executor";

// Reading a schedule must not load the generation and publishing runners.
type Scope = { ownerId: string; projectId: string };
export async function weeklyStorageRpc(name: string, args: Record<string, unknown> = {}) {
  const { supabaseAdmin } = await import("@/integrations/supabase/client.server");
  const db = supabaseAdmin as unknown as {
    rpc(
      name: string,
      args: Record<string, unknown>,
    ): PromiseLike<{ data: unknown; error: unknown }>;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      db.rpc(name, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("weekly_storage_unavailable")), 10000);
      }),
    ]);
    if (result.error) throw new Error("weekly_storage_unavailable");
    return result.data;
  } finally {
    clearTimeout(timer);
  }
}
export async function readWeeklySummary(scope: Scope, period: string) {
  const raw = await weeklyStorageRpc("read_weekly_preparation_summary", {
    p_user: scope.ownerId,
    p_project: scope.projectId,
    p_period: period,
  });
  return z
    .object({ summary: weeklySummarySchema, updatedAt: z.string().datetime({ offset: true }) })
    .nullable()
    .parse(raw);
}
