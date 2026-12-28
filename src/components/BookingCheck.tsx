import type { useBookingCheck } from "@/hooks/useBookingCheck";
import { bookingCopy } from "@/i18n/booking-check";
import { formatDateTimeLocal } from "@/lib/format";
import type { OnboardingLanguage } from "@/lib/types";

type Props = {
  booking: ReturnType<typeof useBookingCheck>;
  locale: OnboardingLanguage;
  busy: boolean;
};
export function BookingCheck({ booking, locale, busy }: Props) {
  const copy = bookingCopy[locale];
  const { result, state } = booking;
  const row = typeof result === "string" ? null : result.active;
  const conflict =
    typeof result !== "string" && (result.mirror === "missing" || result.mirror === "conflict");
  const warning = conflict || state === "unknown";
  return (
    <section
      className={
        "mb-3 rounded-lg border px-3 py-3 text-sm " +
        (warning ? "border-amber-500/40 bg-amber-500/5" : "border-border bg-secondary/30")
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-booking-status={state}
          className="min-w-0 flex-1 basis-56 space-y-1"
        >
          {row && (
            <p className="font-medium">
              {copy[row.status]} ·{" "}
              <time dateTime={row.publishAt}>{formatDateTimeLocal(row.publishAt, locale)}</time> ·{" "}
              {Intl.DateTimeFormat().resolvedOptions().timeZone}
            </p>
          )}
          {typeof result === "string" ? (
            <p>{busy ? copy.checking : copy[result]}</p>
          ) : (
            <>
              {state === "cancelled" ? (
                <p>{copy.cancelled}</p>
              ) : state === "empty" ? (
                <p>{copy.empty}</p>
              ) : null}
              {conflict ? (
                <p>{copy.conflict}</p>
              ) : booking.controls.cancel ? (
                <p>{copy.active}</p>
              ) : null}
              {state === "legacy" && <p>{copy.legacy}</p>}
            </>
          )}
        </div>
        <button
          type="button"
          className="flow-link"
          data-booking-check=""
          disabled={busy || state === "unsaved"}
          onClick={booking.check}
        >
          {copy.check}
        </button>
      </div>
    </section>
  );
}
