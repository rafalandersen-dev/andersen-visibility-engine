import { manualCaptureCopy } from "../manual-capture";

/**
 * Staged-only completion of the `manualCapture` namespace (CG-03C).
 *
 * WHAT THIS IS. Manual capture added one new runtime namespace with proper
 * English, Polish, Swedish and Danish text. The twenty staged locales are
 * composed solely from their batch copies, and each must still cover every
 * current English interface key. This batch resolves exactly the
 * `manualCapture` keys to their **reviewed English source values**,
 * explicitly as fallback pending translation and interface acceptance.
 *
 * WHAT IT IS NOT. It translates nothing and certifies no translation, review or
 * readiness. It is not a general fallback: it contains only `manualCapture`
 * keys, so every other namespace still fails loudly if it drifts from English.
 * No existing staged value or source fingerprint changes, the four runtime
 * catalogs are untouched, and no staged locale enters the runtime registry.
 */
export const STAGED_MANUAL_CAPTURE_FALLBACK_NOTE =
  "manualCapture messages added by CG-03C resolve to reviewed English source as fallback, " +
  "pending translation and interface acceptance.";

/** Reviewed English `manualCapture` source fingerprint; recomputed by the staged suites. */
export const STAGED_MANUAL_CAPTURE_SOURCE_HASH =
  "4730fb3fcc89e2d3581f2f505e99c6599cd6c746eadee5f34e0a4d04308afd9a";

/** The one staged batch: a frozen null-prototype copy of the English source. */
export function stagedManualCapture(): Readonly<Record<string, string>> {
  return Object.freeze(
    Object.assign(Object.create(null) as Record<string, string>, manualCaptureCopy.en),
  );
}
