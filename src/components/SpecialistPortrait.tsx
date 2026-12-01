import type { SpecialistRole } from "@/lib/specialist-team";

/** Editorial specialist portraits. Decorative: the adjacent role supplies the accessible name. */
export function SpecialistPortrait({ role }: { role: SpecialistRole }) {
  return (
    <img
      src={`/specialists/${role}.webp`}
      alt=""
      width={192}
      height={192}
      loading="lazy"
      decoding="async"
      className="h-16 w-16 shrink-0 rounded-2xl object-cover"
    />
  );
}
