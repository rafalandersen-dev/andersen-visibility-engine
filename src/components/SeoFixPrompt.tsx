import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { seoFixLanguage, seoFixText } from "@/i18n/seo-fix-prompt";

/**
 * One copy action for a ready-made fix prompt. The outcome is remembered together with the exact prompt it
 * belongs to, so a different finding or language never shows an earlier "copied" or fallback text.
 */
export function SeoFixPrompt({ prompt, language }: { prompt: string | null; language: string }) {
  const [result, setResult] = useState<{ prompt: string; copied: boolean } | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const current = prompt !== null && result?.prompt === prompt ? result : null;
  const manual = current !== null && !current.copied;
  useEffect(() => {
    if (manual) {
      field.current?.focus();
      field.current?.select();
    }
  }, [manual, prompt]);
  if (!prompt) return null;
  async function copy() {
    let copied = false;
    try {
      await navigator.clipboard.writeText(prompt!);
      copied = true;
    } catch {
      /* Denied or unavailable: the text is shown below for manual selection. */
    }
    setResult({ prompt: prompt!, copied });
  }
  return (
    <div className="mt-2 w-full space-y-2">
      <Button type="button" size="sm" variant="outline" onClick={() => void copy()}>
        {seoFixText(language, "copy")}
      </Button>
      <p role="status" className="text-xs empty:hidden">
        {current?.copied ? <span aria-hidden="true">✓ </span> : null}
        {current ? seoFixText(language, current.copied ? "copied" : "manual") : null}
      </p>
      {manual && (
        <textarea
          ref={field}
          readOnly
          rows={10}
          lang={seoFixLanguage(language)}
          aria-label={seoFixText(language, "textLabel")}
          value={prompt}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full rounded-md border border-input bg-background p-2 font-mono text-xs"
        />
      )}
    </div>
  );
}
