import { compareScope, settlement } from "@/lib/expense-scope";
import { useEffect, useState } from "react";
import { useAppLanguage } from "@/i18n";
import { getOwnerOperationsFn } from "@/lib/operations-monitor.functions";
import { taskLabels } from "@/i18n/operations-monitor";
import { Button } from "@/components/ui/button";

const labels = {
  en: [
    "AI costs",
    "Refresh",
    "Settled by request",
    "Reserved",
    "Remaining",
    "Monthly limit",
    "No verified balance for this month.",
    taskLabels.en.unknown,
    "Reservations count toward the limit. They are not confirmed charges. Hosting and payment fees are separate.",
    "Review budget",
    "Paused",
    "Live Stripe settings",
    "Configured",
    "Incomplete",
    "monthly price mappings. Verify a completed checkout separately.",
    "Data unavailable",
    "Checking…",
  ],
  pl: [
    "Koszty AI",
    "Odśwież",
    "Rozliczone za zlecenia",
    "Zarezerwowane",
    "Pozostało",
    "Limit miesięczny",
    "Brak potwierdzonego salda na ten miesiąc.",
    taskLabels.pl.unknown,
    "Rezerwacje zmniejszają dostępny limit. Nie są potwierdzonymi opłatami. Hosting i prowizje za płatności rozlicza się osobno.",
    "Sprawdź budżet",
    "Wstrzymano",
    "Ustawienia produkcyjne Stripe",
    "Skonfigurowano",
    "Niekompletne",
    "powiązań cen miesięcznych. Osobno sprawdź ukończoną płatność.",
    "Dane niedostępne",
    "Sprawdzam…",
  ],
  sv: [
    "AI-kostnader",
    "Uppdatera",
    "Avräknat per anrop",
    "Reserverat",
    "Kvar",
    "Månadsgräns",
    "Inget bekräftat saldo för den här månaden.",
    taskLabels.sv.unknown,
    "Reservationer räknas mot gränsen. De är inte bekräftade avgifter. Drift och betalavgifter redovisas separat.",
    "Kontrollera budgeten",
    "Pausad",
    "Stripe i produktionsläge",
    "Konfigurerat",
    "Ofullständigt",
    "kopplade månadspriser. Kontrollera genomförda betalningar separat.",
    "Data saknas",
    "Kontrollerar…",
  ],
  da: [
    "AI-omkostninger",
    "Opdater",
    "Afregnet pr. kald",
    "Reserveret",
    "Tilbage",
    "Månedsgrænse",
    "Ingen bekræftet saldo for denne måned.",
    taskLabels.da.unknown,
    "Reservationer tæller med i grænsen. De er ikke bekræftede opkrævninger. Drift og betalingsgebyrer vises separat.",
    "Kontrollér budgettet",
    "Sat på pause",
    "Stripe i produktion",
    "Konfigureret",
    "Ufuldstændig",
    "tilknyttede månedspriser. Kontrollér gennemførte betalinger separat.",
    "Data mangler",
    "Kontrollerer…",
  ],
} as const;
type Summary = Awaited<ReturnType<typeof getOwnerOperationsFn>>;
const comparisonLabels = {
  en: {
    inclusive: "inclusive",
    later: "Later OpenAI attempts excluded",
    other: "Other providers’ attempts excluded",
    round: "The provider total is rounded to cents.",
    attempts:
      "Attempts use the time Milo reserved the budget. The provider may record a different time.",
    partial: "Settled attempts",
  },
  pl: {
    inclusive: "włącznie",
    later: "Pominięte późniejsze próby OpenAI",
    other: "Pominięte próby innych dostawców",
    round: "Dostawca zaokrągla sumę do centów.",
    attempts: "Milo podaje czas rezerwacji budżetu. Dostawca może zarejestrować inny czas.",
    partial: "Rozliczone próby",
  },
  sv: {
    inclusive: "till och med sluttiden",
    later: "Senare OpenAI-försök utanför jämförelsen",
    other: "Försök hos andra leverantörer utanför jämförelsen",
    round: "Leverantörens belopp är avrundat till cent.",
    attempts: "Tiden avser när Milo reserverade beloppet. Leverantören kan ange en annan tid.",
    partial: "Avräknade försök",
  },
  da: {
    inclusive: "til og med sluttidspunktet",
    later: "Senere OpenAI-forsøg uden for sammenligningen",
    other: "Forsøg hos andre udbydere uden for sammenligningen",
    round: "Udbyderens beløb er afrundet til cent.",
    attempts:
      "Tidspunktet er det, hvor Milo reserverede beløbet. Udbyderen kan angive et andet tidspunkt.",
    partial: "Afregnede forsøg",
  },
};
const activityLabels = {
  en: {
    title: "Daily AI usage",
    reported: "OpenAI reported spend",
    compared: "Requests matched by day and model",
    held: "The provider total is rounded to cents. Milo keeps the reservation until each charge is confirmed individually.",
    balanced: "Requests and budget agree",
    mismatch: "Request totals differ from the budget. Refresh before comparing costs.",
    incomplete: "The complete request history is unavailable. Try refreshing.",
    success: "Successful requests",
    receipts: "With a unique provider reference and token counts",
    hint: "Compare these UTC dates with the provider’s bill. A successful request confirms usage only. The charge can still be unknown.",
    inputs: "Input tokens",
    outputs: "Output tokens",
    calls: "Requests",
  },
  pl: {
    title: "Dzienne użycie AI",
    reported: "Koszt według OpenAI",
    compared: "Zlecenia dopasowane według dnia i modelu",
    held: "Suma od dostawcy jest zaokrąglona do centów. Milo utrzymuje rezerwację do potwierdzenia kosztu każdego zlecenia.",
    balanced: "Suma zleceń zgadza się z budżetem",
    mismatch: "Suma zleceń różni się od budżetu. Odśwież dane przed porównaniem kosztów.",
    incomplete: "Pełna historia zleceń jest niedostępna. Odśwież dane.",
    success: "Udane zlecenia",
    receipts: "Z unikalnym identyfikatorem dostawcy i liczbą tokenów",
    hint: "Porównaj te daty UTC z rachunkiem dostawcy. Udane zlecenie potwierdza użycie. Jego koszt może być nadal nieznany.",
    inputs: "Tokeny wejściowe",
    outputs: "Tokeny wyjściowe",
    calls: "Zlecenia",
  },
  sv: {
    title: "AI-användning per dag",
    reported: "Kostnad enligt OpenAI",
    compared: "Anrop matchade per dag och modell",
    held: "Leverantörens belopp är avrundat till cent. Milo behåller reservationen tills kostnaden för varje anrop har bekräftats.",
    balanced: "Anropen stämmer med budgeten",
    mismatch: "Summan för anropen skiljer sig från budgeten. Uppdatera innan du jämför kostnader.",
    incomplete: "Hela historiken är inte tillgänglig. Försök uppdatera.",
    success: "Lyckade anrop",
    receipts: "Med unik leverantörsreferens och tokenantal",
    hint: "Jämför datumen i UTC med leverantörens faktura. Ett lyckat anrop bekräftar användningen. Kostnaden kan fortfarande vara okänd.",
    inputs: "Indatatoken",
    outputs: "Utdatatoken",
    calls: "Anrop",
  },
  da: {
    title: "Dagligt AI-forbrug",
    reported: "Omkostninger ifølge OpenAI",
    compared: "Kald matchet efter dag og model",
    held: "Udbyderens beløb er afrundet til cent. Milo beholder reservationen, indtil prisen på hvert kald er bekræftet.",
    balanced: "Kald og budget stemmer overens",
    mismatch: "Summen af kald afviger fra budgettet. Opdater, før du sammenligner omkostninger.",
    incomplete: "Den fulde historik er ikke tilgængelig. Prøv at opdatere.",
    success: "Vellykkede kald",
    receipts: "Med unik leverandørreference og antal tokens",
    hint: "Sammenlign datoerne i UTC med leverandørens faktura. Et vellykket kald bekræfter brugen. Prisen kan stadig være ukendt.",
    inputs: "Inputtokens",
    outputs: "Outputtokens",
    calls: "Kald",
  },
} as const;

function TaskActivity({
  tasks,
  lang,
  amount,
  n,
}: {
  tasks: NonNullable<Summary>["tasks"];
  lang: keyof typeof taskLabels;
  amount: Intl.NumberFormat;
  n: Intl.NumberFormat;
}) {
  const t = taskLabels[lang];
  if (!tasks) return <p className="mt-3 text-muted-foreground">{t.unavailable}</p>;
  if (!tasks.length) return <p className="mt-3 text-muted-foreground">{t.empty}</p>;
  return (
    <details className="mt-3 border-t border-border pt-3">
      <summary className="cursor-pointer rounded-sm font-medium focus-visible:outline focus-visible:outline-2">
        {t.title}
      </summary>
      <p className="mt-2 text-muted-foreground">{t.hint}</p>
      <ul className="divide-y divide-border">
        {tasks.map((task) => (
          <li key={task.category} className="py-3 last:pb-0 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h4 className="font-semibold">{t[task.category]}</h4>
              <span className="text-muted-foreground tabular-nums">
                {t.attempts} · {n.format(task.attempts)}
              </span>
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-3 md:grid-cols-4">
              {[
                [t.succeeded, task.succeeded],
                [t.failed, task.failed],
                [t.uncertain, task.uncertain],
                [t.pending, task.pending],
                [t.unknown, task.unknown],
                [t.settled, task.settled],
                [labels[lang][3], amount.format(task.reserved / 1e6)],
                [labels[lang][2], task.spent === null ? t.none : amount.format(task.spent / 1e6)],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="tabular-nums">
                    {typeof value === "number" ? n.format(value) : value}
                  </dd>
                </div>
              ))}
            </dl>
            {task.category === "website" && task.auditRetries && task.auditRetries.attempts > 0 && (
              <div className="mt-3 rounded-lg bg-muted px-3 py-2 text-sm">
                <h5 className="font-medium">{t.auditRetries}</h5>
                <p className="mt-1 text-xs text-muted-foreground">{t.auditRetryHint}</p>
                <dl className="mt-2 grid grid-cols-2 gap-3 md:grid-cols-4">
                  {[
                    [t.attempts, n.format(task.auditRetries.attempts)],
                    [t.settled, n.format(task.auditRetries.settled)],
                    [labels[lang][3], amount.format(task.auditRetries.reserved / 1e6)],
                    [
                      labels[lang][2],
                      task.auditRetries.spent === null
                        ? t.none
                        : amount.format(task.auditRetries.spent / 1e6),
                    ],
                  ].map(([label, value]) => (
                    <div className="min-w-0" key={label}>
                      <dt className="text-xs text-muted-foreground">{label}</dt>
                      <dd className="tabular-nums">{value}</dd>
                    </div>
                  ))}
                </dl>
              </div>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

export function ExpenseActivity({
  data,
  lang,
}: {
  data: NonNullable<Summary>;
  lang: keyof typeof activityLabels;
}) {
  const c = data.coverage;
  const scope = compareScope(c, data.statement, data.period);
  const bill = scope ? data.statement : null;
  const comparison = comparisonLabels[lang];
  function settledAmount(spent: number, requests?: number, settled?: number) {
    const status = settlement(c, spent, requests, settled);
    return status === "none"
      ? taskLabels[lang].none
      : status === "missing"
        ? labels[lang][15]
        : amount.format(spent / 1e6);
  }
  const l = activityLabels[lang];
  const amount = new Intl.NumberFormat(lang, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 6,
  });
  const n = new Intl.NumberFormat(lang);
  if (!c) return <p className="mt-3 text-muted-foreground">{l.incomplete}</p>;
  return (
    <div className="mt-4 rounded-xl border border-border px-4 py-3">
      {bill && scope && (
        <div className="mb-3 border-b border-border pb-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="font-semibold">{l.reported}</h3>
            <strong className="text-xl tabular-nums">{amount.format(bill.cents / 100)}</strong>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">
            {scope.from} – {scope.through} UTC ({comparison.inclusive}) · {l.compared} ·{" "}
            {bill.requests} / {scope.compared}
          </p>
          {(scope.laterOpenAI > 0 || scope.otherProviders > 0) && (
            <p className="mt-1 text-xs text-muted-foreground">
              {comparison.later} · {n.format(scope.laterOpenAI)}
              <br />
              {comparison.other} · {n.format(scope.otherProviders)}
            </p>
          )}
          <p className="mt-2 text-muted-foreground">
            {bill.reserved > 0 ? l.held : comparison.round}
          </p>
        </div>
      )}
      <p className="font-medium" role={c.balanced ? undefined : "alert"}>
        {c.balanced ? l.balanced : l.mismatch}
      </p>
      <dl className="mt-2 space-y-1">
        {[
          [comparison.partial, c.settled],
          [l.success, c.succeeded],
          [l.receipts, c.matched],
        ].map(([label, count]) => (
          <div className="flex items-start justify-between gap-3" key={label}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="shrink-0 font-medium tabular-nums">
              {count} / {c.requests}
            </dd>
          </div>
        ))}
      </dl>
      {c.balanced && <TaskActivity tasks={data.tasks} lang={lang} amount={amount} n={n} />}
      {c.days.length > 0 && (
        <details className="mt-3 border-t border-border pt-3">
          <summary className="cursor-pointer rounded-sm font-medium focus-visible:outline focus-visible:outline-2">
            {l.title} · UTC
          </summary>
          <p className="mt-2 text-muted-foreground">
            {l.hint} {comparison.attempts}
          </p>
          <ul className="divide-y divide-border">
            {c.days.map((row) => (
              <li
                key={JSON.stringify([row.day, row.provider, row.model])}
                className="py-3 last:pb-0"
              >
                <div className="flex flex-wrap justify-between gap-2">
                  <h4 className="break-words font-medium [overflow-wrap:anywhere]">
                    <time dateTime={row.day}>{row.day}</time> · {row.provider} · {row.model}
                  </h4>
                  {row.provider === "openai" &&
                    bill?.groups
                      .filter((g) => g.day === row.day && g.model === row.model)
                      .map((g) => (
                        <span className="tabular-nums text-xs" key={g.model}>
                          {l.reported} · {amount.format(g.cents / 100)} · {row.day}
                          {scope?.through.startsWith(row.day + " ")
                            ? ` 00:00 – ${scope.through.slice(11)} UTC (${comparison.inclusive})`
                            : " UTC"}
                        </span>
                      ))}
                </div>
                <dl className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
                  {[
                    [l.calls, row.requests],
                    [l.inputs, row.tokensComplete ? row.inputTokens : labels[lang][15]],
                    [l.outputs, row.tokensComplete ? row.outputTokens : labels[lang][15]],
                    [
                      labels[lang][3],
                      c.balanced ? amount.format(row.reserved / 1e6) : labels[lang][15],
                    ],
                    [
                      comparison.partial,
                      c.balanced
                        ? n.format(row.settled) + " / " + n.format(row.requests)
                        : labels[lang][15],
                    ],
                    [labels[lang][2], settledAmount(row.spent, row.requests, row.settled)],
                  ].map(([label, value]) => (
                    <div className="min-w-0" key={label}>
                      <dt className="break-words text-xs text-muted-foreground">{label}</dt>
                      <dd className="break-words tabular-nums">
                        {typeof value === "number" ? n.format(value) : value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function OwnerOperations() {
  const lang = useAppLanguage();
  const t = labels[lang];
  const [data, setData] = useState<Summary>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setData(undefined);
    getOwnerOperationsFn()
      .then((result) => {
        if (current) setData(result);
      })
      .catch(() => {
        if (current) setData(null);
      });
    return () => {
      current = false;
    };
  }, [revision]);
  const fmt = new Intl.NumberFormat(lang, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
  const balance = data?.summary;
  const priced = balance ? settlement(data?.coverage ?? null, balance.spent) : "missing";
  return (
    <section
      className="mb-6 rounded-2xl border border-border bg-card p-5"
      aria-busy={data === undefined}
    >
      <div className="flex items-center justify-between flex-wrap gap-3">
        <h2 className="text-lg font-semibold">
          {t[0]} {data && <span className="text-sm text-muted-foreground">{data.period} UTC</span>}
        </h2>
        <Button
          size="sm"
          variant="outline"
          disabled={data === undefined}
          onClick={() => setRevision((n) => n + 1)}
        >
          {t[1]}
        </Button>
      </div>
      <div className="mt-4 text-sm" aria-live="polite">
        {data ? (
          <>
            {balance ? (
              <>
                <dl className="grid gap-3 grid-cols-2 lg:grid-cols-4">
                  {[balance.spent, balance.reserved, balance.remaining, balance.cap].map((n, i) => (
                    <div key={i} className="min-w-0">
                      <dt className="text-muted-foreground">{t[2 + i]}</dt>
                      <dd className="mt-1 text-lg font-semibold tabular-nums break-words">
                        {i === 0 && priced !== "priced"
                          ? priced === "none"
                            ? taskLabels[lang].none
                            : t[15]
                          : fmt.format(n / 1e6)}
                      </dd>
                    </div>
                  ))}
                </dl>
                <progress
                  className="mt-3 w-full accent-primary"
                  max={balance.cap}
                  value={Math.min(balance.spent + balance.reserved, balance.cap)}
                  aria-label={t[5]}
                />
                {balance.warning && (
                  <p role="alert" className="font-semibold text-amber-800">
                    {balance.paused ? t[10] : t[9]}
                  </p>
                )}
              </>
            ) : (
              <p>{t[6]}</p>
            )}
            <p className="mt-3 font-medium">
              {t[7]} · {data.unconfirmed ?? t[15]}
            </p>
            <p className="mt-1 text-muted-foreground">{t[8]}</p>
            {balance && <ExpenseActivity data={data} lang={lang} />}
            <div className="mt-4 border-t pt-4">
              <h3 className="font-semibold">
                {t[11]} ·{" "}
                {data.checkout.ready && data.checkout.mapped === data.checkout.total
                  ? t[12]
                  : t[13]}
              </h3>
              <p className="mt-1 text-muted-foreground">
                {data.checkout.mapped}/{data.checkout.total} {t[14]}
              </p>
            </div>
          </>
        ) : (
          <p>{data === undefined ? t[16] : t[15]}</p>
        )}
      </div>
    </section>
  );
}
