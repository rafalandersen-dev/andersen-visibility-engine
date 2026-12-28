import { z } from "zod";
import { OAUTH_BASE_URL } from "./oauth.server";
import { projectConsentService, type Scalar } from "./project-access.server";
import { projectManagementService } from "./project-management.server";
import { projectRecordService } from "./project-record.server";
import { finishProjectRequest } from "./project-authorization.server";

const action = z.enum([
  "prepare",
  "finish",
  "preview",
  "record",
  "connections",
  "tickets",
  "manage",
]);
const ownerRequest = z.object({ expectedOwnerId: z.string().uuid() }).passthrough();

// The host supplies verified middleware context independently of the payload.
// This fixture does not install a handler or validate Supabase sessions itself.
type OwnerHost = {
  context: { userId: string } | null;
  request: Pick<Request, "method" | "headers" | "signal">;
  acceptingNewGrants: boolean;
  one: Scalar;
  audit: (event: {
    action: z.infer<typeof action>;
    result: "confirmed" | "unconfirmed";
  }) => Promise<void>;
};

export async function ownerOperation(operation: unknown, input: unknown, host: OwnerHost) {
  const { request, context, acceptingNewGrants } = host;
  const kind = action.safeParse(operation),
    base = ownerRequest.safeParse(input);
  const { headers, signal } = request;
  if (
    !kind.success ||
    !base.success ||
    !context ||
    signal.aborted ||
    request.method !== "POST" ||
    headers.get("origin") !== OAUTH_BASE_URL ||
    (headers.has("sec-fetch-site") && headers.get("sec-fetch-site") !== "same-origin") ||
    context.userId !== base.data.expectedOwnerId
  )
    return null;
  const name = kind.data,
    owner = context.userId;
  // Rolling back new connections must never take away the owner's controls.
  if (acceptingNewGrants !== true && !["connections", "tickets", "manage"].includes(name))
    return null;
  const one: Scalar = async (sql, params) => {
    if (signal.aborted || context.userId !== owner || params[0] !== owner)
      throw Error("Stale owner");
    return host.one(sql, params);
  };
  async function run() {
    switch (name) {
      case "prepare":
        return projectConsentService(one).prepare(
          owner,
          input,
          new Date(Date.now() + 86400000).toISOString(),
          signal,
        );
      case "finish":
        return finishProjectRequest(owner, input, one, signal);
      case "preview":
        return projectRecordService(one).preview(owner, input, signal);
      case "record":
        return projectRecordService(one).decide(owner, input, signal);
      case "connections":
        return projectManagementService(one).connections(owner, input, signal);
      case "tickets":
        return projectManagementService(one).tickets(owner, input, signal);
      case "manage":
        return projectManagementService(one).decide(owner, input, signal);
    }
  }
  // Never automatically replay a mutation on abort, audit failure or uncertainty.
  // A finish result contains a server-only returnTo and must never be serialized
  // as a client response. Only receipt belongs in the review component.
  try {
    const result = await run().catch(() => null);
    const valid = result != null && !signal.aborted && owner === context.userId;
    await host.audit({ action: name, result: valid ? "confirmed" : "unconfirmed" });
    return valid && !signal.aborted && owner === context.userId ? result : null;
  } catch {
    return null;
  }
}
