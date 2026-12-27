import { useEffect, useState } from "react";
import { useAppLanguage } from "@/i18n";
import { getOwnerOperationsFn } from "@/lib/operations-monitor.functions";
import { Button } from "@/components/ui/button";

const labels = {
  en: [
    "AI costs",
    "Refresh",
    "Recorded spend",
    "Reserved",
    "Remaining",
    "Monthly limit",
    "No verified balance for this month.",
    "Requests with unconfirmed cost",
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
    "Zaksięgowane",
    "Zarezerwowane",
    "Pozostało",
    "Limit miesięczny",
    "Brak potwierdzonego salda na ten miesiąc.",
    "Zlecenia bez potwierdzonego kosztu",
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
    "Bokfört",
    "Reserverat",
    "Kvar",
    "Månadsgräns",
    "Inget bekräftat saldo för den här månaden.",
    "Anrop utan bekräftad kostnad",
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
    "Bogført",
    "Reserveret",
    "Tilbage",
    "Månedsgrænse",
    "Ingen bekræftet saldo for denne måned.",
    "Kald uden bekræftet pris",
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
    maximumFractionDigits: 4,
  });
  const balance = data?.summary;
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
                        {fmt.format(n / 1e6)}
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
