import type { OnboardingLanguage } from "@/lib/types";
type Copy = {
  inspect: string;
  heldCount: (n: number) => string;
  held: string;
  verify: string;
  original: (at: string) => string;
  late: string;
  empty: string;
};
export const scheduleReview: Record<OnboardingLanguage, Copy> = {
  en: {
    inspect: "Inspect latest project records",
    heldCount: (n) => "Schedules on hold · " + n,
    held: "Publication on hold",
    verify:
      "Check the destination and publication history before scheduling again. If you cannot confirm what happened, leave the schedule on hold.",
    original: (at) => "Original time · " + at,
    late: "The original time has passed.",
    empty: "No publication holds or approval requests on this page.",
  },
  pl: {
    inspect: "Sprawdź najnowsze dane projektu",
    heldCount: (n) => "Wstrzymane terminy · " + n,
    held: "Publikacja wstrzymana",
    verify:
      "Przed ponownym zaplanowaniem sprawdź stronę docelową i historię publikacji. Jeśli nie możesz potwierdzić wyniku, pozostaw publikację wstrzymaną.",
    original: (at) => "Pierwotny termin · " + at,
    late: "Pierwotny termin minął.",
    empty: "Na tej stronie nie ma wstrzymanych publikacji ani próśb o zatwierdzenie.",
  },
  sv: {
    inspect: "Granska projektets senaste uppgifter",
    heldCount: (n) => "Pausade publiceringar · " + n,
    held: "Publiceringen är pausad",
    verify:
      "Kontrollera målsidan och publiceringshistoriken innan du schemalägger igen. Låt publiceringen vara pausad om du inte kan bekräfta resultatet.",
    original: (at) => "Ursprunglig tid · " + at,
    late: "Den ursprungliga tiden har passerat.",
    empty: "Inga pausade publiceringar eller förfrågningar om godkännande på den här sidan.",
  },
  da: {
    inspect: "Se projektets seneste oplysninger",
    heldCount: (n) => "Udgivelser på pause · " + n,
    held: "Udgivelsen er sat på pause",
    verify:
      "Tjek destinationssiden og udgivelseshistorikken, før du planlægger igen. Lad udgivelsen være på pause, hvis du ikke kan bekræfte resultatet.",
    original: (at) => "Oprindeligt tidspunkt · " + at,
    late: "Det oprindelige tidspunkt er passeret.",
    empty: "Ingen udgivelser på pause eller anmodninger om godkendelse på denne side.",
  },
};
