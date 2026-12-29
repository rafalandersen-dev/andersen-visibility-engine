import { useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { useAppLanguage, useT } from "@/i18n";
import { knowledgeRestoreCopy } from "@/i18n/knowledge-restore";
import type { KnowledgeRestore } from "@/lib/knowledge-restore";

export function KnowledgeRestorePreview({
  review,
  busy,
  onCancel,
  onConfirm,
}: {
  review: KnowledgeRestore;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  const copy = knowledgeRestoreCopy[useAppLanguage()];
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  const { current, target, source } = review;
  const accepted = target.status === "accepted";
  const rows: [string, string, string | number | undefined, string | number | undefined][] = [
    ["revision", copy.version, current.revision, current.revision + 1],
    ["key", copy.key, current.key, target.key],
    [
      "category",
      t("knowledge.ui.category"),
      t(`knowledge.category.${current.category}`),
      t(`knowledge.category.${target.category}`),
    ],
    ["value", copy.value, current.value, target.value],
    [
      "appliesTo",
      t("knowledge.ui.useFor"),
      t(`knowledge.ui.${current.appliesTo}`),
      t(`knowledge.ui.${target.appliesTo}`),
    ],
    ["source", copy.source, source.label, source.label],
    ["sourceRevision", copy.sourceRevision, current.sourceRevision, target.sourceRevision],
    ["locator", copy.locator, current.locator, target.locator],
    ["excerpt", copy.excerpt, current.excerpt, target.excerpt],
    ["validUntil", copy.validUntil, current.validUntil, target.validUntil],
    [
      "status",
      copy.status,
      t(`knowledge.status.${current.status}`),
      t(`knowledge.status.${target.status}`),
    ],
    ["updatedAt", copy.updatedAt, current.updatedAt, copy.savedAt],
    [
      "reviewedAt",
      copy.reviewedAt,
      current.reviewedAt,
      accepted ? copy.savedAt : target.reviewedAt,
    ],
  ];
  return (
    <section
      data-knowledge-restore
      aria-busy={busy}
      className="min-w-0 space-y-3 rounded-md border p-3 text-sm [overflow-wrap:anywhere]"
    >
      <h4 className="font-semibold" ref={heading} tabIndex={-1}>
        {copy.title}
      </h4>
      <p>
        {copy.from} {target.revision} · {target.updatedAt}
      </p>
      <p>{copy.effect}</p>
      <dl className="divide-y">
        {rows.map(([field, label, before, after]) => (
          <div key={field} data-knowledge-field={field} className="space-y-1 py-2">
            <dt className="font-medium">
              {label}
              {before !== after && (
                <span className="ml-2 text-xs text-muted-foreground">{copy.changed}</span>
              )}
            </dt>
            <dd className="grid min-w-0 gap-2 sm:grid-cols-2">
              <div data-knowledge-before className="min-w-0">
                <span className="block text-xs text-muted-foreground">{copy.before}</span>
                <bdi className="whitespace-pre-wrap">{before ?? copy.none}</bdi>
              </div>
              <div data-knowledge-after className="min-w-0">
                <span className="block text-xs text-muted-foreground">{copy.after}</span>
                <bdi className="whitespace-pre-wrap">{after ?? copy.none}</bdi>
              </div>
            </dd>
          </div>
        ))}
      </dl>
      {accepted && <p className="font-medium">{copy.accept}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          className="h-auto whitespace-normal"
          variant="outline"
          data-knowledge-cancel
          disabled={busy}
          onClick={onCancel}
        >
          {copy.cancel}
        </Button>
        <Button
          type="button"
          className="h-auto whitespace-normal"
          data-knowledge-confirm
          disabled={busy}
          onClick={onConfirm}
        >
          {accepted ? copy.confirmAccepted : copy.confirm}
        </Button>
      </div>
    </section>
  );
}
