import { publicationUpdateCopy } from "@/i18n/publication-update";
import type { OnboardingLanguage } from "@/lib/types";

export function PublicationUpdateNotice({ locale }: { locale: OnboardingLanguage }) {
  const copy = publicationUpdateCopy[locale];
  return (
    <div
      data-publication-update-notice=""
      role="status"
      className="mb-3 space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-3 text-sm"
    >
      <p className="font-semibold">{copy.title}</p>
      <p>{copy.reminder}</p>
    </div>
  );
}
