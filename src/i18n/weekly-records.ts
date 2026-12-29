import type { OnboardingLanguage } from "@/lib/types";

const en = {
  title: "Weekly records",
  round: "Week",
  time: "Planned times are shown in Stockholm time. Unrecorded questions include future weeks. Only a question you marked as missed counts as missed.",
  saved: "Saved",
  erased: "Deleted",
  open: "Unrecorded",
  unavailable:
    "The records could not be matched to the approved weekly schedule. Only the overall counts are shown.",
};
export const weeklyRecordCopy: Record<OnboardingLanguage, typeof en> = {
  en,
  pl: {
    title: "Zapisy według tygodnia",
    round: "Tydzień",
    time: "Planowane terminy podano według czasu w Sztokholmie. Pytania bez zapisu obejmują też przyszłe tygodnie. Pominięte pytania wymagają osobnego oznaczenia.",
    saved: "Zapisane",
    erased: "Usunięte",
    open: "Bez zapisu",
    unavailable:
      "Nie udało się przypisać zapisów do zatwierdzonego harmonogramu tygodniowego. Widać tylko łączne liczby.",
  },
  sv: {
    title: "Registreringar per vecka",
    round: "Vecka",
    time: "Planerade tider visas i Stockholmstid. Frågor utan registrering omfattar även kommande veckor. Bara frågor som du har markerat som missade räknas som missade.",
    saved: "Sparade",
    erased: "Raderade",
    open: "Utan registrering",
    unavailable:
      "Det gick inte att koppla registreringarna till det godkända veckoschemat. Bara totalsiffrorna visas.",
  },
  da: {
    title: "Registreringer pr. uge",
    round: "Uge",
    time: "De planlagte tidspunkter vises i Stockholm-tid. Spørgsmål uden registrering omfatter også kommende uger. Et spørgsmål tæller først som misset, når du har markeret det sådan.",
    saved: "Gemte",
    erased: "Slettede",
    open: "Uden registrering",
    unavailable:
      "Registreringerne kunne ikke knyttes til den godkendte ugeplan. Kun de samlede tal vises.",
  },
};
