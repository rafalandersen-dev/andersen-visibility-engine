import { describe, expect, it } from "vitest";
import { factReviewCopy } from "@/i18n/fact-review";
import { factAt, type BusinessFact } from "./citation-finding";
import type { CitationBusinessFactSummary as Version } from "./citation-business-fact";
import {
  factDraftToRecord,
  instantFromUtcInput,
  newFactDraft,
  validAt,
} from "./citation-business-fact-ui";
import { compareFactTime, exactFactTime } from "./citation-fact-time";
import { inspectFact, resolveFactAttempt, sameFact } from "./citation-fact-review";

const id = (n: number) => "abe70000-0000-4000-8000-" + String(n).padStart(12, "0");
const from = "2026-07-01T00:00:00.123001Z",
  until = "2026-07-01T00:00:00.123002Z";
const fact: BusinessFact = {
  factId: id(1),
  kind: "price",
  value: "500 SEK",
  confirmedAt: from,
  confirmedBy: id(10),
  validFrom: from,
  validUntil: until,
};
const row = (n: number, record: BusinessFact): Version => ({
  version: n,
  id: id(20 + n),
  supersedesId: n > 1 ? id(20 + n - 1) : null,
  predecessorDeleted: false,
  record,
  createdAt: from,
});
const a = row(1, { ...fact, validFrom: "2026-01-01T00:00:00Z", validUntil: null });
const b = row(2, { ...a.record, value: "550 SEK" });
const c = row(3, fact);
const proposal = { expectedVersion: 2, expectedHeadId: b.id, fact };
const attempt = { proposal, receipt: c };

describe("precise, dated business facts", () => {
  it("preserves a short, positive interval from input to fact selection", () => {
    const result = factDraftToRecord(
      { ...newFactDraft(fact.factId), value: fact.value, validFrom: from, validUntil: until },
      fact.confirmedBy,
      from,
    );
    expect(result).toEqual({ ok: true, fact });
    expect(validAt(fact, from)).toBe(true);
    expect(validAt(fact, until)).toBe(false);
    expect(validAt(fact, "2026-07-01T00:00:00.123000Z")).toBe(false);
    expect(factAt([fact], "price", from)).toEqual(fact);
    expect(factAt([fact], "price", until)).toBeNull();
    expect(exactFactTime(from)).toBe("2026-07-01 00:00:00.123001 UTC");
    expect(exactFactTime(until)).not.toBe(exactFactTime(from));
  });
  it("preserves a stored offset and fraction if the browser omits zero seconds", () => {
    const offset = "2026-07-01T02:00:00.123001+02:00";
    expect(instantFromUtcInput("2026-07-01T00:00", offset)).toBe(offset);
    expect(instantFromUtcInput("2026-07-01T00:01", offset)).toBe("2026-07-01T00:01:00Z");
    expect(exactFactTime(offset)).toBe(exactFactTime(from));
    expect(sameFact({ ...fact, confirmedAt: until, validFrom: offset }, fact)).toBe(true);
  });
  it.each([
    "no",
    "2026-01-01T00:00:00.0000001Z",
    "2026-02-29T12:00:00Z",
    "2026-02-01T02:03:04+22:30",
  ])("rejects an ambiguous date %s", (v) => {
    expect(compareFactTime(v, v)).toBeNull();
    expect(validAt({ ...fact, validUntil: null }, v)).toBe(false);
    expect(sameFact({ ...fact, validFrom: v }, { ...fact, validFrom: v })).toBe(false);
  });
  it("allows a real new interval while rejecting a historical or unchanged one", () => {
    expect(inspectFact(proposal, [a, b]).status).toBe("ready");
    expect(inspectFact({ ...proposal, fact: b.record }, [a, b]).status).toBe("unchanged");
    expect(inspectFact({ ...proposal, fact: a.record }, [b, a]).status).toBe("historical");
    expect(
      inspectFact(
        { ...proposal, fact: { ...a.record, validFrom: "2026-01-01T00:00:00.000001Z" } },
        [b, a],
      ).status,
    ).toBe("ready");
    expect(inspectFact(proposal, [{ ...b, id: id(99) }]).status).toBe("conflict");
    expect(inspectFact(proposal, []).status).toBe("conflict");
  });
  it("distinguishes an exact receipt from a matching read after a lost reply", () => {
    expect(resolveFactAttempt(attempt, [b, c, a])).toBe("saved");
    expect(resolveFactAttempt({ ...attempt, receipt: null }, [c, b])).toBe("observed");
    expect(resolveFactAttempt(attempt, [a, b])).toBe("unconfirmed");
    expect(resolveFactAttempt(attempt, [a, b, c, row(4, b.record)])).toBe("historical");
    expect(resolveFactAttempt(attempt, [c])).toBe("conflict");
    expect(resolveFactAttempt(attempt, [a, { ...b, id: id(99) }, c])).toBe("conflict");
  });
  it("requires the first record of a new logical fact and ignores unrelated chains", () => {
    const create = {
      proposal: { expectedVersion: 0, expectedHeadId: null, fact: a.record },
      receipt: a,
    };
    const other = { ...b, record: { ...fact, factId: id(990) } };
    expect(inspectFact(create.proposal, [other]).status).toBe("ready");
    expect(resolveFactAttempt(create, [other, a])).toBe("saved");
    expect(resolveFactAttempt(create, [other])).toBe("unconfirmed");
    expect(resolveFactAttempt(create, [other, a, b])).toBe("historical");
  });
  it.each([
    { id: id(999) },
    { version: 4 },
    { supersedesId: a.id },
    { predecessorDeleted: true },
    ...[
      { value: "600 SEK" },
      { confirmedBy: id(11) },
      { confirmedAt: until },
      { validFrom: until },
      { validUntil: null },
      { factId: id(44) },
      { kind: "hours" as const },
    ].map((p) => ({ record: { ...fact, ...p } })),
  ])("checks receipt identity and meaning %#", (delta) => {
    expect(resolveFactAttempt({ ...attempt, receipt: { ...c, ...delta } }, [a, b, c])).toBe(
      "conflict",
    );
  });
  it.each([
    [a, b, b, c],
    [a, { ...b, id: c.id }, c],
    [a, b, { ...c, record: { ...fact, confirmedBy: id(12) } }],
  ])("fails closed on ambiguous reads %#", (...rows) => {
    expect(resolveFactAttempt(attempt, rows)).toBe("unconfirmed");
  });
  it.each(Object.entries(factReviewCopy))(
    "supplies complete operator guidance in %s",
    (_, copy) => {
      expect(Object.keys(copy).sort()).toEqual(Object.keys(factReviewCopy.en).sort());
      expect(Object.values(copy).every((value) => value.length > 4)).toBe(true);
    },
  );
});
