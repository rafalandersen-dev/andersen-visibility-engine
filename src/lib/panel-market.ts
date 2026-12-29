// Use the declared market alone. Neither language, device location nor billing
// country identifies the population a question is intended to measure.
type Binding = "match" | "conflict" | "unverified";

const aliases = new Map<string, string>();
// Keep the two-letter vocabulary deterministic across browser and server.
// An arbitrary two-letter label (e.g. EN or ZZ) is not a country.
const codes = `
  ad ae af ag ai al am ao aq ar as at au aw ax az
  ba bb bd be bf bg bh bi bj bl bm bn bo bq br bs bt bv bw by bz
  ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz
  de dj dk dm do dz ec ee eg eh er es et fi fj fk fm fo fr
  ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy
  hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp
  ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly
  ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx my mz
  na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py
  qa re ro rs ru rw sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st sv sx sy sz
  tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug um us uy uz
  va vc ve vg vi vn vu wf ws ye yt za zm zw
`;
for (const code of codes.trim().split(/\s+/)) aliases.set(code, code);

const names = {
  us: [
    "usa",
    "u.s.",
    "u.s.a.",
    "united states",
    "united states of america",
    "stany zjednoczone",
    "stany zjednoczone ameryki",
    "förenta staterna",
    "amerikas förenta stater",
    "amerikas forenede stater",
    "de forenede stater",
  ],
  gb: [
    "uk",
    "u.k.",
    "gbr",
    "united kingdom",
    "great britain",
    "wielka brytania",
    "zjednoczone królestwo",
    "storbritannien",
    "förenade kungariket",
    "det forenede kongerige",
  ],
  se: ["swe", "sweden", "sverige", "szwecja"],
  dk: ["dnk", "denmark", "danmark", "dania"],
  pl: ["pol", "poland", "polska", "polen"],
  no: ["nor", "norway", "norge", "noreg", "norwegia"],
  eu: [
    "eu",
    "ue",
    "european union",
    "unia europejska",
    "europeiska unionen",
    "den europæiske union",
  ],
};
for (const [code, labels] of Object.entries(names))
  for (const label of labels) aliases.set(label, code);

function parseMarket(label: string | undefined) {
  if (!label) return null;
  // Only a separate dash introduces the optional local scope. Never treat
  // a locale tag, a list of countries or a substring as a market prefix.
  const parts = label
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .split(/ [—–-] /);
  const code = aliases.get(parts[0]);
  if (!code || parts.length > 2) return null;
  const locality = parts[1];
  if (
    locality &&
    (!/^[\p{L}\p{M} .'’/-]+$/u.test(locality) ||
      locality.split("/").some((part) => !/\p{L}/u.test(part) || aliases.has(part.trim())))
  )
    return null;
  return { code, locality };
}

/** Compatibility of two declarations, not proof of the respondent's location.
 * Keep original labels untouched in the saved question and the panel. */
export function marketBinding(
  promptMarket: string | undefined,
  panelMarket: string | undefined,
): Binding {
  const a = parseMarket(promptMarket);
  const b = parseMarket(panelMarket);
  if (!a || !b) return "unverified";
  if (a.code !== b.code) {
    // EU is a region. Never infer that a narrower country is the same audience.
    if (a.code === "eu" || b.code === "eu") {
      const country = a.code === "eu" ? b.code : a.code;
      return ["us", "gb", "no"].includes(country) ? "conflict" : "unverified";
    }
    return "conflict";
  }
  if (a.locality && b.locality && a.locality !== b.locality) return "unverified";
  return "match";
}
