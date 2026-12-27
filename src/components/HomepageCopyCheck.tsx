import { useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { copyCheckText, type CopyCheckKey } from "@/i18n/homepage-copy-check";
import {
  COPY_CHECK_FIELD_MAX,
  COPY_CHECK_MAX,
  COPY_CHECK_MIN_WORDS,
  checkHomepageCopy,
  type CopyCheckResult,
  type CopyFix,
} from "@/lib/homepage-copy-check";
import type { OnboardingLanguage } from "@/lib/types";

/**
 * Checks PASTED homepage text in the browser. The text lives only in this component's state:
 * nothing is fetched, uploaded, stored or tracked, and no link is opened.
 */
export function HomepageCopyCheck({
  language,
  showTitle = true,
  taskAction,
}: {
  language: OnboardingLanguage;
  showTitle?: boolean;
  taskAction?: (id: CopyFix["id"]) => ReactNode;
}) {
  const c = (key: CopyCheckKey, vars?: Record<string, string>) =>
    copyCheckText(language, key, vars);
  const id = useId();
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [name, setName] = useState("");
  const [area, setArea] = useState("");
  const [result, setResult] = useState<CopyCheckResult | null>(null);
  const [copied, setCopied] = useState<{ id: string; ok: boolean } | null>(null);

  // Any edit clears the result, so a recommendation is never shown beside text it was not made from.
  const edit = (apply: () => void) => {
    apply();
    setResult(null);
    setCopied(null);
  };
  function check() {
    const next = checkHomepageCopy({ text, businessName: name, serviceArea: area });
    setResult(next);
    setCopied(null);
    if (!next.ok) textRef.current?.focus();
  }
  function reset() {
    edit(() => {
      setText("");
      setName("");
      setArea("");
    });
    textRef.current?.focus();
  }

  const task = (fix: CopyFix) =>
    [
      `${c("copyCheck.task.prefix")}: ${c(`copyCheck.fix.${fix.id}.title`, fix.vars)}`,
      c(`copyCheck.fix.${fix.id}.action`, fix.vars),
      fix.evidence ? `${c("copyCheck.evidence")}: "${fix.evidence}"` : "",
    ]
      .filter(Boolean)
      .join("\n");
  async function copyTask(fix: CopyFix) {
    try {
      await navigator.clipboard.writeText(task(fix));
      setCopied({ id: fix.id, ok: true });
    } catch {
      setCopied({ id: fix.id, ok: false });
    }
  }

  const error = result && !result.ok ? result.error : null;
  return (
    <section
      lang={language}
      className="max-w-3xl [overflow-wrap:anywhere] rounded-xl border border-border bg-card p-4 sm:p-6"
    >
      {showTitle ? <h2 className="font-display text-xl">{c("copyCheck.title")}</h2> : null}
      <p className="mt-1 text-sm text-muted-foreground">{c("copyCheck.intro")}</p>
      <p className="mt-2 rounded-md border border-border bg-secondary/40 px-3 py-2 text-xs text-muted-foreground">
        {c("copyCheck.limits")}
      </p>

      <div className="mt-4 space-y-4">
        <div>
          <Label htmlFor={`${id}-text`} className="text-xs font-medium text-muted-foreground">
            {c("copyCheck.text.label")}
          </Label>
          <Textarea
            id={`${id}-text`}
            ref={textRef}
            className="mt-1.5"
            rows={8}
            maxLength={COPY_CHECK_MAX}
            onPaste={(event) => {
              const field = event.currentTarget;
              const pasted = event.clipboardData.getData("text/plain");
              if (
                field.value.length - (field.selectionEnd - field.selectionStart) + pasted.length >
                COPY_CHECK_MAX
              ) {
                event.preventDefault();
                setCopied(null);
                setResult({ ok: false, error: "long" });
              }
            }}
            autoComplete="off"
            value={text}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-help${error ? ` ${id}-error` : ""}`}
            onChange={(e) => edit(() => setText(e.target.value))}
          />
          <p id={`${id}-help`} className="mt-1.5 text-xs text-muted-foreground">
            {c("copyCheck.text.help", {
              max: String(COPY_CHECK_MAX),
              min: String(COPY_CHECK_MIN_WORDS),
            })}{" "}
            {text.length}/{COPY_CHECK_MAX}
          </p>
          {error ? (
            <p id={`${id}-error`} role="alert" className="mt-1.5 text-sm text-destructive">
              {c(`copyCheck.error.${error}`, {
                max: String(COPY_CHECK_MAX),
                min: String(COPY_CHECK_MIN_WORDS),
              })}
            </p>
          ) : null}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <Label htmlFor={`${id}-name`} className="text-xs font-medium text-muted-foreground">
              {c("copyCheck.name.label")}
            </Label>
            <Input
              id={`${id}-name`}
              className="mt-1.5"
              maxLength={COPY_CHECK_FIELD_MAX}
              autoComplete="off"
              value={name}
              onChange={(e) => edit(() => setName(e.target.value))}
            />
          </div>
          <div>
            <Label htmlFor={`${id}-area`} className="text-xs font-medium text-muted-foreground">
              {c("copyCheck.area.label")}
            </Label>
            <Input
              id={`${id}-area`}
              className="mt-1.5"
              maxLength={COPY_CHECK_FIELD_MAX}
              autoComplete="off"
              value={area}
              aria-describedby={`${id}-area-help`}
              onChange={(e) => edit(() => setArea(e.target.value))}
            />
            <p id={`${id}-area-help`} className="mt-1.5 text-xs text-muted-foreground">
              {c("copyCheck.area.help")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={check}>
            {c("copyCheck.check")}
          </Button>
          <Button type="button" variant="ghost" disabled={!text && !name && !area} onClick={reset}>
            {c("copyCheck.reset")}
          </Button>
        </div>
      </div>

      <div aria-live="polite">
        {result?.ok ? (
          <div className="mt-6 space-y-5">
            <div>
              <h3 className="font-display text-lg">{c("copyCheck.results.title")}</h3>
              {result.fixes.length === 0 ? (
                <p className="mt-2 text-sm text-muted-foreground">{c("copyCheck.results.none")}</p>
              ) : (
                <ol className="mt-3 space-y-3">
                  {result.fixes.map((fix) => (
                    <li key={fix.id} className="rounded-lg border border-border p-4">
                      <div className="text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
                        {c(`copyCheck.priority.${fix.priority}`)}
                      </div>
                      <h4 className="mt-1 text-sm font-medium">
                        {c(`copyCheck.fix.${fix.id}.title`, fix.vars)}
                      </h4>
                      <p className="mt-1 text-sm text-muted-foreground">
                        {c(`copyCheck.fix.${fix.id}.action`, fix.vars)}
                      </p>
                      <p className="mt-2 text-xs text-muted-foreground">
                        {fix.evidence ? (
                          <>
                            {c("copyCheck.evidence")}:{" "}
                            <q className="break-words text-foreground/85">{fix.evidence}</q>
                          </>
                        ) : (
                          c("copyCheck.evidence.none")
                        )}
                      </p>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void copyTask(fix)}
                        >
                          {c("copyCheck.copy")}
                        </Button>
                        {taskAction?.(fix.id)}
                        {copied?.id === fix.id ? (
                          <span role="status" className="text-xs text-muted-foreground">
                            {c(copied.ok ? "copyCheck.copied" : "copyCheck.copyFailed")}
                          </span>
                        ) : null}
                      </div>
                      {copied?.id === fix.id && !copied.ok ? (
                        <pre className="mt-2 select-all whitespace-pre-wrap break-words rounded-md bg-secondary/40 p-2 text-xs">
                          {task(fix)}
                        </pre>
                      ) : null}
                    </li>
                  ))}
                </ol>
              )}
            </div>
            {result.present.length ? (
              <div>
                <h3 className="font-display text-lg">{c("copyCheck.present.title")}</h3>
                <ul className="mt-2 space-y-1.5 text-sm">
                  {result.present.map((item) => (
                    <li key={item.id}>
                      {c(`copyCheck.present.${item.id}`)}:{" "}
                      <q className="break-words text-muted-foreground">{item.evidence}</q>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
