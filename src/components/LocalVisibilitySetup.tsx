import { useState } from "react";
import type { EvidenceCohort, EvidenceRow } from "@/lib/answer-evidence";
import { readLocalScope } from "@/lib/local-visibility-input";
import type { LocalVisibilityScope } from "@/lib/local-visibility";
import { localSetupLabels, localVisibilityLabels } from "@/i18n/local-visibility";
import { LocalVisibilityReview } from "./LocalVisibilityReview";
import { Button } from "./ui/button";

type Props = {
  ownerId: string;
  projectId: string;
  cohort: EvidenceCohort;
  rows: EvidenceRow[];
  start: string;
  end: string;
  locale: string;
};
const field = "mt-1 block w-full min-h-11 rounded-md border bg-background p-2 text-sm";
const action = "min-h-11 h-auto whitespace-normal break-words";

export function LocalVisibilitySetup(props: Props) {
  const { ownerId, projectId, cohort, start, end } = props;
  // A change of question, date range or actor ends the entire temporary review, including drafts.
  return <Setup key={JSON.stringify([ownerId, projectId, cohort.key, start, end])} {...props} />;
}

function Setup({ ownerId, projectId, cohort, rows, start, end, locale }: Props) {
  const [mode, setMode] = useState<"closed" | "criteria" | "review">("closed");
  const [scope, setScope] = useState<LocalVisibilityScope | null>(null);
  const [invalid, setInvalid] = useState(false);
  const [confirm, setConfirm] = useState<"criteria" | "closed" | null>(null);
  const prompt = cohort.sample.prompt;
  const labels = localVisibilityLabels(locale);
  const t = localSetupLabels(locale);
  function reset(next: "criteria" | "closed") {
    setConfirm(null);
    setInvalid(false);
    if (next === "closed") setScope(null);
    setMode(next);
  }
  if (mode === "closed")
    return (
      <Button
        type="button"
        className={action}
        variant="outline"
        onClick={() => setMode("criteria")}
      >
        {t.begin}
      </Button>
    );
  if (mode === "review" && scope)
    return (
      <div className="space-y-3">
        <LocalVisibilityReview
          scope={scope}
          rows={rows}
          start={start}
          end={end}
          cohortKey={cohort.key}
          labels={labels}
        />
        <div className="flex flex-wrap gap-2">
          {confirm ? (
            <div className="space-y-2" role="alert">
              <p>{t.confirm}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  className={action}
                  variant="outline"
                  onClick={() => setConfirm(null)}
                >
                  {t.resume}
                </Button>
                <Button
                  type="button"
                  className={action}
                  variant="destructive"
                  onClick={() => reset(confirm)}
                >
                  {confirm === "closed" ? t.exit : t.edit}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <Button
                type="button"
                className={action}
                variant="outline"
                onClick={() => setConfirm("criteria")}
              >
                {t.edit}
              </Button>
              <Button
                type="button"
                className={action}
                variant="outline"
                onClick={() => setConfirm("closed")}
              >
                {t.exit}
              </Button>
            </>
          )}
        </div>
      </div>
    );
  return (
    <form
      className="space-y-3 rounded-lg border p-3"
      onSubmit={(event) => {
        event.preventDefault();
        const result = readLocalScope(
          { ownerId, projectId, prompt },
          new FormData(event.currentTarget),
        );
        setInvalid(!result.success);
        if (result.success) {
          setScope(result.data);
          setMode("review");
        }
      }}
    >
      <fieldset className="space-y-3">
        <legend className="font-medium">{t.scope}</legend>
        <p className="break-words">
          {labels.business} · {prompt.data.brand} · {prompt.data.market} · {prompt.data.language}
        </p>
        <p className="text-muted-foreground">{labels.session}</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>
            {labels.service}
            <input
              className={field}
              required
              maxLength={120}
              name="service"
              defaultValue={scope?.service}
            />
          </label>
          <label>
            {labels.location}
            <input
              className={field}
              required
              maxLength={120}
              name="location"
              defaultValue={scope?.location}
            />
          </label>
        </div>
        <label className="block">
          {t.kind}
          <select className={field} name="kind" required defaultValue={scope?.kind ?? ""}>
            <option value="" disabled>
              {t.pickKind}
            </option>
            <option value="discovery">{labels.discovery}</option>
            <option value="brand">{labels.brand}</option>
          </select>
        </label>
        <label className="block">
          {t.aliasesHint}
          <textarea
            className={field}
            name="aliases"
            maxLength={1210}
            rows={2}
            defaultValue={scope?.aliases?.join("\n")}
          />
        </label>
      </fieldset>
      {invalid && <p role="alert">{t.invalid}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className={action}>
          {t.inspect}
        </Button>
        <Button type="button" className={action} variant="outline" onClick={() => reset("closed")}>
          {t.exit}
        </Button>
      </div>
    </form>
  );
}
