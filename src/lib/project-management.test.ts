import { afterEach, describe, expect, it, vi } from "vitest";
import type { Scalar } from "./project-access.server";
import * as records from "./project-record.server";
import {
  projectManagementService,
  type ProjectConnection,
  type ProjectConnectionsQuery,
  type ProjectTicket,
  type ProjectTicketsQuery,
} from "./project-management.server";

const id = (n: number) => "aaaa0000-0000-4000-8000-" + String(n).padStart(12, "0");
const owner = id(1),
  other = id(2),
  grantId = id(3),
  ticket = id(4);
const query: ProjectConnectionsQuery = { expectedOwnerId: owner, after: null, limit: 2 };
const inspect: ProjectTicketsQuery = { ...query, grantId };
const connection: ProjectConnection = {
  grantId,
  projectId: "winter",
  name: "Winter Garden",
  clientId: "test_app",
  clientName: "Example App",
  scope: "milo.projects.read milo.content.read milo.authority.read offline_access",
  grantUntil: "2001-01-01T10:00:00+01:00",
};
const choice: ProjectTicket = {
  ticket,
  collection: "content",
  key: "draft-1",
  decideUntil: "2001-01-01T08:30:00Z",
  approved: true,
};
const connections = { ownerId: owner, after: null, connections: [connection], next: null };
const tickets = { ownerId: owner, after: null, grantId, tickets: [choice], next: null };
const revoke = { expectedOwnerId: owner, grantId, action: "revoke" } as const;
const withdraw = { expectedOwnerId: owner, grantId, ticket, action: "withdraw" } as const;
const requests = [
  ["connections", query, connections],
  ["tickets", inspect, tickets],
  ["decide", revoke, true],
  ["decide", withdraw, true],
] as const;
afterEach(() => {
  vi.restoreAllMocks();
});

describe("owner-only project management", () => {
  it("keeps open, expired approvals manageable and paginates without broad reads", async () => {
    const second = { ...connection, grantId: id(5) };
    const rows = [connection, second];
    const one = vi
      .fn<Scalar>()
      .mockResolvedValueOnce({ ...connections, connections: rows, next: id(5) })
      .mockResolvedValueOnce({
        ...connections,
        after: id(5),
        connections: [{ ...connection, grantId: id(6) }],
      })
      .mockResolvedValueOnce({ ...connections, after: id(6), connections: [] });
    const service = projectManagementService(one);
    expect(await service.connections(owner, query)).toEqual({
      expectedOwnerId: owner,
      after: null,
      connections: rows,
      next: id(5),
    });
    expect(await service.connections(owner, { ...query, after: id(5) })).toEqual({
      expectedOwnerId: owner,
      after: id(5),
      connections: [{ ...connection, grantId: id(6) }],
      next: null,
    });
    expect(await service.connections(owner, { ...query, after: id(6) })).toEqual({
      expectedOwnerId: owner,
      after: id(6),
      connections: [],
      next: null,
    });
    expect(one.mock.calls).toEqual(
      [null, id(5), id(6)].map((after) => [
        "SELECT pilot_bound.connections($1,$2,$3)",
        [owner, after, 2],
      ]),
    );
  });

  it("keeps pending and approved decisions separate, including identical keys in different collections", async () => {
    const rows = [
      choice,
      { ...choice, ticket: id(6), collection: "opportunities", approved: false },
    ];
    const more = [{ ...choice, ticket: id(7), collection: "authorityOpportunities" }];
    const one = vi
      .fn<Scalar>()
      .mockResolvedValueOnce({ ...tickets, tickets: rows, next: id(6) })
      .mockResolvedValueOnce({ ...tickets, after: id(6), tickets: more });
    const service = projectManagementService(one);
    expect(await service.tickets(owner, inspect)).toEqual({
      expectedOwnerId: owner,
      after: null,
      grantId,
      tickets: rows,
      next: id(6),
    });
    expect(await service.tickets(owner, { ...inspect, after: id(6) })).toEqual({
      expectedOwnerId: owner,
      after: id(6),
      grantId,
      tickets: more,
      next: null,
    });
    expect(one.mock.calls).toEqual(
      [null, id(6)].map((after) => [
        "SELECT pilot_bound.tickets($1,$2,$3,$4)",
        [owner, grantId, after, 2],
      ]),
    );
  });

  it.each(requests)(
    "rejects an absent or mismatched owner and extra fields before %s %#",
    async (method, input) => {
      const one = vi.fn<Scalar>();
      const service = projectManagementService(one);
      for (const bad of [
        null,
        {},
        { ...input, expectedOwnerId: other },
        { ...input, ownerId: owner },
        { ...input, accessToken: "private" },
        { ...input, projectId: "winter" },
      ])
        expect(await service[method](owner, bad)).toBeNull();
      expect(await service[method](other, input)).toBeNull();
      expect(await service[method]("bad", { ...input, expectedOwnerId: "bad" })).toBeNull();
      expect(one).not.toHaveBeenCalled();
    },
  );

  it.each(requests)(
    "suppresses %s %# before dispatch or after cancellation, including late receipts",
    async (method, input, raw) => {
      const one = vi.fn<Scalar>().mockResolvedValue(raw);
      const service = projectManagementService(one);
      const controller = new AbortController();
      const pending = service[method](owner, input, controller.signal);
      controller.abort();
      expect(await pending).toBeNull();
      expect(await service[method](owner, input, controller.signal)).toBeNull();
      expect(one).toHaveBeenCalledTimes(1);
    },
  );

  it.each(requests)(
    "withholds %s %# on store failure without any automatic retry",
    async (method, input) => {
      const one = vi.fn<Scalar>().mockRejectedValue(new Error("synthetic private service detail"));
      expect(await projectManagementService(one)[method](owner, input)).toBeNull();
      expect(one).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses malformed cursors, page sizes, targets and attempts to add access", async () => {
    const one = vi.fn<Scalar>();
    const service = projectManagementService(one);
    for (const bad of [
      { after: "" },
      { after: id(1).toUpperCase() },
      { after: undefined },
      { limit: 0 },
      { limit: 1.5 },
      { limit: 51 },
      { limit: "1" },
      { limit: NaN },
      { limit: null },
    ]) {
      expect(await service.connections(owner, { ...query, ...bad })).toBeNull();
      expect(await service.tickets(owner, { ...inspect, ...bad })).toBeNull();
    }
    expect(await service.tickets(owner, { ...inspect, grantId: "bad" })).toBeNull();
    for (const bad of [
      { ...withdraw, action: "share" },
      { ...withdraw, action: "decline" },
      { ...withdraw, action: "revoke" },
      { ...withdraw, ticket: undefined },
      { ...withdraw, ticket: "bad" },
      { ...revoke, grantId: null },
      { ...revoke, action: "disconnect" },
      { ...revoke, include: true },
    ])
      expect(await service.decide(owner, bad)).toBeNull();
    expect(one).not.toHaveBeenCalled();
  });

  it("rejects foreign, repeated, reversed and inconsistent connection pages", async () => {
    const row = (n: number) => ({ ...connection, grantId: id(n) });
    for (const bad of [
      null,
      false,
      [],
      { ...connections, ownerId: other },
      { ...connections, after: id(6) },
      { ...connections, token: "private" },
      { ...connections, next: grantId },
      { ...connections, connections: [], next: grantId },
      { ...connections, connections: [row(4), row(3)] },
      { ...connections, connections: [row(4), row(4)] },
      { ...connections, connections: [row(4), row(5), row(6)] },
      { ...connections, connections: [row(4), row(5)], next: id(8) },
      ...[
        { grantId: "bad" },
        { projectId: "bad project" },
        { clientId: "bad app" },
        { clientName: "fake\u202eapp" },
        { name: " " },
        { name: "A".repeat(201) },
        { scope: "milo.content.read" },
        { scope: "milo.projects.read milo.insights.read" },
        { scope: "milo.projects.read milo.content.write" },
        { scope: "milo.projects.read milo.projects.read" },
        { scope: "milo.projects.read  offline_access" },
        { grantUntil: "no limit" },
        { grantUntil: "2026-01-01" },
        { active: true },
        { clientSecret: "private" },
      ].map((value) => ({ ...connections, connections: [{ ...connection, ...value }] })),
    ])
      expect(await projectManagementService(async () => bad).connections(owner, query)).toBeNull();
    for (const after of [grantId, id(8)])
      expect(
        await projectManagementService(async () => ({ ...connections, after })).connections(owner, {
          ...query,
          after,
        }),
      ).toBeNull();
  });

  it("rejects wrong grant, stale cursor, duplicate identity and unreviewed ticket data", async () => {
    for (const bad of [
      null,
      { ...tickets, ownerId: other },
      { ...tickets, grantId: id(5) },
      { ...tickets, after: id(3) },
      { ...tickets, next: ticket },
      { ...tickets, accessHash: "private" },
      { ...tickets, tickets: [choice, { ...choice, ticket: id(6) }] },
      { ...tickets, tickets: [choice, { ...choice, key: "fresh" }] },
      { ...tickets, tickets: [choice, { ...choice, key: "fresh", ticket: id(3) }] },
      ...[
        { ticket: "bad" },
        { approved: 1 },
        { collection: "services" },
        { collection: "audits" },
        { key: "*" },
        { key: "a".repeat(65) },
        { decideUntil: "never" },
        { title: "private" },
        { markdown: "private" },
      ].map((value) => ({ ...tickets, tickets: [{ ...choice, ...value }] })),
    ])
      expect(await projectManagementService(async () => bad).tickets(owner, inspect)).toBeNull();
  });

  it("returns only exact receipts after confirmed record-service actions", async () => {
    const one = vi.fn<Scalar>().mockResolvedValue(true);
    const service = projectManagementService(one);
    expect(await service.decide(owner, withdraw)).toEqual(withdraw);
    expect(await service.decide(owner, revoke)).toEqual(revoke);
    expect(one.mock.calls).toEqual([
      ["SELECT pilot_bound.withdraw($1,$2,$3)", [owner, grantId, ticket]],
      ["SELECT pilot_bound.revoke($1,$2)", [owner, grantId]],
    ]);
    for (const raw of [null, false, 1, "true", withdraw, revoke]) {
      one.mockResolvedValue(raw);
      expect(await service.decide(owner, withdraw)).toBeNull();
      expect(await service.decide(owner, revoke)).toBeNull();
    }
  });

  it("does not accept an unrelated or overbroad service receipt", async () => {
    const one = vi.fn<Scalar>();
    const delegate = records.projectRecordService(one);
    const revokeCall = vi.spyOn(delegate, "revoke");
    const decideCall = vi.spyOn(delegate, "decide");
    vi.spyOn(records, "projectRecordService").mockReturnValue(delegate);
    const service = projectManagementService(one);
    for (const wrong of [{ expectedOwnerId: other }, { grantId: id(8) }, { secret: "private" }]) {
      revokeCall.mockResolvedValue({ expectedOwnerId: owner, grantId, ...wrong });
      decideCall.mockResolvedValue({ ...withdraw, ...wrong });
      expect(await service.decide(owner, revoke)).toBeNull();
      expect(await service.decide(owner, withdraw)).toBeNull();
    }
    decideCall.mockResolvedValue({ ...withdraw, ticket: id(5) });
    expect(await service.decide(owner, withdraw)).toBeNull();
    decideCall.mockResolvedValue({ ...withdraw, action: "share" });
    expect(await service.decide(owner, withdraw)).toBeNull();
    expect(one).not.toHaveBeenCalled();
  });
});
