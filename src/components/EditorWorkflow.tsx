import { useState, type ReactNode } from "react";
import {
  ArrowRight,
  CaretDown,
  MagnifyingGlass,
  PauseCircle,
  CheckCircle,
} from "@phosphor-icons/react";
import { useT } from "@/i18n";
import type { ContentAsset } from "@/lib/types";
import type { PublicationApprovalState } from "@/components/PublicationApprovalStatus";
import type { EditorPrimaryAction } from "@/lib/editor-primary-action";
import { SampleBadge } from "@/components/SampleBadge";

export type EditorPanel = "write" | "review" | "publish";
import { needsReview } from "@/lib/editor-primary-action";
export function ContentLibrary({
  assets,
  selectedId,
  onSelect,
}: {
  assets: ContentAsset[];
  selectedId?: string;
  onSelect: (id: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [review, setReview] = useState(false);
  const count = assets.filter(needsReview).length;
  const filtered = assets.filter(
    (a) =>
      (!review || needsReview(a)) &&
      a.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  return (
    <aside className="article-library">
      <button
        className="library-toggle"
        onClick={() => setOpen(!open)}
        aria-controls="article-list"
        aria-expanded={open}
      >
        {t("editor.assets")} · {assets.length}
        <CaretDown size={16} />
      </button>
      <div id="article-list" data-open={open}>
        <label>
          <MagnifyingGlass size={17} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("flow.search")}
            placeholder={t("flow.search")}
          />
        </label>
        <div className="library-filters">
          {[false, true].map((flag) => (
            <button
              key={String(flag)}
              aria-pressed={review === flag}
              onClick={() => setReview(flag)}
            >
              {t(flag ? "flow.inbox" : "flow.library")}
              <span>{flag ? count : assets.length}</span>
            </button>
          ))}
        </div>
        <ul>
          {filtered.map((a) => (
            <li key={a.id}>
              <button
                onClick={() => {
                  if (a.id !== selectedId) onSelect(a.id);
                  setOpen(false);
                }}
                aria-current={a.id === selectedId ? "true" : undefined}
              >
                <span>
                  {a.title} <SampleBadge id={a.id} />
                </span>
                <small>
                  {a.scheduledPublishStatus === "review_required"
                    ? t("flow.actionHold")
                    : t("status." + a.status)}
                  {a.language ? " · " + a.language : ""}
                </small>
              </button>
            </li>
          ))}
        </ul>
        {!filtered.length && (
          <p role="status">{t(assets.length ? "flow.empty" : "editorScreen.empty")}</p>
        )}
      </div>
    </aside>
  );
}

export function WorkflowBar({
  panel,
  onPanel,
  primary,
  busy,
  onSave,
  onSubmit,
  held,
}: {
  panel: EditorPanel;
  onPanel: (p: EditorPanel) => void;
  primary: EditorPrimaryAction;
  busy: boolean;
  onSave: () => void;
  onSubmit: () => void;
  held: boolean;
}) {
  const t = useT();
  const save = primary === "save",
    submit = primary === "markInReview";
  const destination = primary === "reviewPublication" ? "publish" : "review";
  return (
    <div className="flow-line article-steps">
      <div className="flow-switch">
        {(["write", "review", "publish"] as const).map((p) => (
          <button
            key={p}
            type="button"
            aria-controls={p === "publish" ? "publication-controls" : "article-" + p}
            aria-pressed={p === panel}
            onClick={() => onPanel(p)}
          >
            {t("flow." + p)}
            {held && p === "publish" && (
              <PauseCircle weight="fill" aria-label={t("flow.actionHold")} size={16} />
            )}
          </button>
        ))}
      </div>
      {save || submit || destination !== panel ? (
        <button
          type="button"
          className="flow-main"
          disabled={busy}
          onClick={save ? onSave : submit ? onSubmit : () => onPanel(destination)}
        >
          {t(
            save
              ? "common.save"
              : submit
                ? "editor.action.markInReview"
                : destination === "review"
                  ? "flow.reviewFirst"
                  : "editor.action.reviewPublication",
          )}
          {!save && <ArrowRight size={15} />}
        </button>
      ) : null}
    </div>
  );
}

export function ReviewProof({
  panel,
  approval,
  editorialReady = true,
  dirty,
  confirmed,
  busy,
  onDecide,
  onPanel,
  children,
}: {
  panel: EditorPanel;
  approval: PublicationApprovalState;
  editorialReady?: boolean;
  dirty: boolean;
  confirmed: boolean;
  busy: boolean;
  onDecide: (approve: boolean) => void;
  onPanel: (p: EditorPanel) => void;
  children: ReactNode;
}) {
  const t = useT();
  const current = approval === "current" && !dirty && confirmed;
  const verified = current && editorialReady;
  return (
    <div
      id="article-proof"
      tabIndex={-1}
      className="article-proof"
      data-approved={verified}
      hidden={panel === "write"}
    >
      <div>
        {verified && (
          <strong>
            <CheckCircle size={17} weight="fill" />
            {t("flow.receipt")}
          </strong>
        )}
        {children}
        {current && !verified && <p>{t("flow.returned")}</p>}
        {!verified && <p>{t(panel === "publish" ? "flow.wait" : "flow.version")}</p>}
      </div>
      {panel === "review" ? (
        <>
          {current && !verified && (
            <button className="flow-link" disabled={busy} onClick={() => onDecide(false)}>
              {t("flow.withdraw")}
            </button>
          )}
          <button
            className={verified ? "flow-link" : "flow-main"}
            disabled={busy || dirty || !confirmed || (!current && approval !== "needed")}
            onClick={() => onDecide(!verified)}
          >
            {t(verified ? "flow.withdraw" : "flow.confirm")}
          </button>
        </>
      ) : (
        <button className="flow-link" onClick={() => onPanel("review")}>
          {t("flow.toReview")}
        </button>
      )}
    </div>
  );
}
