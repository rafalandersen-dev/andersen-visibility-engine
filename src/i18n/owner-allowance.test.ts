import { expect, it } from "vitest";
import { planCopy, planBaseLabel } from "./owner-allowance";
import { PLAN_LIMITS, PLAN_IDS } from "@/lib/billing";

const languages = [
  ["en", /tracked/i, /shared spending limit/i, /base allowance/i],
  ["pl", /rejestr/i, /wspóln/i, /bazow/i],
  ["sv", /registr/i, /gemensam/i, /grund/i],
  ["da", /registrer/i, /fælles/i, /grund/i],
] as const;
it.each(languages)(
  "keeps owner metering and shared limits visible in %s",
  (lang, tracking, shared) => {
    const description = planCopy[lang].owner;
    expect(description).toMatch(/AI/i);
    expect(description).toMatch(tracking);
    expect(description).toMatch(shared);
    expect(description).not.toMatch(
      /unlimited|no billing|bypass|obegräns|ingen fakturering|nieograniczon|brak rozliczeń|ubegrænse|omgår/i,
    );
    expect(description).not.toMatch(/[0-9$€]/);
  },
);
it.each(languages)(
  "labels the base plan rather than a remaining balance in %s",
  (lang, _tracking, _shared, base) => {
    const label = planCopy[lang].base;
    expect(label).toMatch(base);
    expect(label.match(/{[^}]*}/g)).toEqual(["{n}"]);
    for (const plan of PLAN_IDS) {
      const value = PLAN_LIMITS[plan].monthlyContentGenerations;
      expect(planBaseLabel(lang, plan).match(/\d+/g)).toEqual([String(value)]);
    }
  },
);
