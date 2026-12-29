import { useNavigate } from "@tanstack/react-router";
import { assetTypeForContentType } from "@/lib/asset-type-for-content";
import { useState } from "react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { FilePlus2, Loader2, Sparkles } from "lucide-react";
import { useAuth } from "@/lib/auth";
import { useCreation } from "@/lib/use-creation";
import { creationCopy } from "@/i18n/create-action";
import { getState, getWorkspaceSaveContext, useStore } from "@/lib/store";
import { generateContentForOpportunity, createBlankDraftForOpportunity } from "@/lib/mock-ai";
import type { AssetType, ContentType, Opportunity } from "@/lib/types";
import { useT, useAppLanguage } from "@/i18n";

const ASSET_TYPE_OPTIONS: readonly AssetType[] = [
  "brief",
  "article",
  "servicePage",
  "landingPage",
  "faq",
  "comparison",
  "gbpPost",
  "meta",
  "socialPack",
];

/**
 * P1-6 (2026-07-25): the type used to hard-reset to "brief" on every open —
 * users who didn't re-check generated the wrong asset type. The default now
 * derives from the OPPORTUNITY's content type, falling back to the last type
 * the user picked in this session, and the confirm button names the type.
 */
export function defaultAssetTypeFor(
  contentType: ContentType | string | undefined,
  lastChoice: AssetType | null,
): AssetType {
  return assetTypeForContentType(contentType, lastChoice);
}

let lastChosenType: { scope: string; type: AssetType } | null = null;

type Props = { opportunityId: string | null; open: boolean; onOpenChange: (open: boolean) => void };
function selected(s: ReturnType<typeof getState>, owner: string, opportunityId: string | null) {
  if (
    !opportunityId ||
    !s.hydrated ||
    s.userId !== owner ||
    !s.activeProjectId ||
    s.projects.filter((p) => p.id === s.activeProjectId).length !== 1
  )
    return;
  const rows = s.opportunities.filter((o) => o.id === opportunityId);
  if (rows.length === 1 && rows[0].projectId === s.activeProjectId) return rows[0];
}
export function CreateContentDialog({ opportunityId, open, onOpenChange }: Props) {
  const { user, session, loading, isCurrentSession } = useAuth();
  const owner = user?.id;
  const expires = session?.expires_at ?? 0;
  const { epoch } = getWorkspaceSaveContext();
  const opp = useStore((s) => (open && owner ? selected(s, owner, opportunityId) : undefined));
  if (
    !open ||
    !opp ||
    !owner ||
    user?.is_anonymous ||
    loading ||
    session?.user.id !== owner ||
    session.user.is_anonymous ||
    !Number.isSafeInteger(expires)
  )
    return null;
  const current = () => {
    const context = getWorkspaceSaveContext();
    if (
      !context.hydrated ||
      context.userId !== owner ||
      context.epoch !== epoch ||
      !isCurrentSession() ||
      expires * 1000 <= Date.now()
    )
      return false;
    const now = selected(getState(), owner, opportunityId);
    return (
      now?.projectId === opp.projectId &&
      now.language === opp.language &&
      now.contentType === opp.contentType &&
      now.title === opp.title
    );
  };
  if (!current()) return null;
  const scope = JSON.stringify([owner, epoch, opp.projectId]);
  return (
    <Creation
      key={JSON.stringify([scope, expires, opp.id, opp.language, opp.contentType, opp.title])}
      {...{ scope, opp, current, onOpenChange }}
    />
  );
}

function Creation({
  scope,
  opp,
  current,
  onOpenChange,
}: {
  scope: string;
  opp: Opportunity;
  current: () => boolean;
  onOpenChange: Props["onOpenChange"];
}) {
  const t = useT(),
    copy = creationCopy[useAppLanguage()];
  const navigate = useNavigate();
  const [assetType, setAssetType] = useState<AssetType>(() =>
    defaultAssetTypeFor(
      opp.contentType,
      lastChosenType?.scope === scope ? lastChosenType.type : null,
    ),
  );
  const { status, activate, checkRecent, retryOpen, clear, locked } = useCreation({
    current,
    create: async (kind) => {
      const draft = await (
        kind === "generate" ? generateContentForOpportunity : createBlankDraftForOpportunity
      )(opp.id, assetType);
      if (
        !draft ||
        draft.projectId !== opp.projectId ||
        draft.opportunityId !== opp.id ||
        draft.assetType !== assetType
      )
        throw new Error("unconfirmed_draft");
      return draft;
    },
    open: async (id) => {
      await navigate({ to: "/app/editor", search: { id } as never });
    },
    recent: async () => {
      await navigate({ to: "/app/generations", search: { project: opp.projectId } });
    },
    done: (kind) => {
      onOpenChange(false);
      if (kind !== "recent")
        toast.success(
          t(kind === "blank" ? "editorScreen.create.blankCreated" : "editorScreen.create.created"),
        );
    },
  });
  const busy =
    status.phase === "creating" || status.phase === "opening" || status.phase === "checking"
      ? status.kind
      : null;
  const retain = status.phase === "open_failed";
  const error = retain
    ? copy.created
    : status.phase === "failed"
      ? copy.blank
      : status.phase === "uncertain"
        ? copy.uncertain
        : null;
  function chooseType(type: AssetType) {
    if (!current() || !ASSET_TYPE_OPTIONS.includes(type) || !clear()) return;
    lastChosenType = { scope, type };
    setAssetType(type);
  }

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!locked.current && !busy) onOpenChange(o);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="font-display">{t("editorScreen.create.title")}</DialogTitle>
          <DialogDescription>
            <span className="text-foreground/85 break-words">{opp.title}</span>
            <br />
            <span className="text-xs uppercase tracking-[0.14em] text-muted-foreground">
              {opp.status}
              {opp.source
                ? ` · ${t("editorScreen.create.source", { source: opp.source })}`
                : ""} · {opp.language}
            </span>
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <label className="text-xs uppercase tracking-[0.16em] text-muted-foreground">
            {t("editorScreen.create.type")}
          </label>
          <Select
            value={assetType}
            onValueChange={(v) => chooseType(v as AssetType)}
            disabled={!!busy || retain}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ASSET_TYPE_OPTIONS.map((type) => (
                <SelectItem key={type} value={type}>
                  {t(`editorScreen.assetType.${type}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {opp?.language ? (
            <p className="text-xs text-muted-foreground">
              {t("editorScreen.create.language", { language: opp.language })}
            </p>
          ) : null}
        </div>

        {error ? (
          <div
            role="alert"
            className="rounded-md border border-red-500/40 bg-red-500/5 px-3 py-2 text-xs text-foreground/85"
          >
            {error}
            {status.phase === "uncertain" && (
              <Button
                className="mt-2 block h-auto w-full whitespace-normal"
                variant="outline"
                onClick={() => void checkRecent()}
              >
                {copy.recent}
              </Button>
            )}
          </div>
        ) : null}

        <DialogFooter className="flex-wrap gap-2 [&_button]:h-auto [&_button]:max-w-full [&_button]:whitespace-normal">
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={!!busy}>
            {t("common.cancel")}
          </Button>
          {retain ? (
            <Button onClick={() => void retryOpen()}>{copy.open}</Button>
          ) : (
            <>
              <Button variant="outline" onClick={() => void activate("blank")} disabled={!!busy}>
                {busy === "blank" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <FilePlus2 className="h-4 w-4" />
                )}
                {t("editorScreen.create.startBlank")}
              </Button>
              <Button onClick={() => void activate("generate")} disabled={!!busy}>
                {busy === "generate" ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Sparkles className="h-4 w-4" />
                )}
                {busy === "generate"
                  ? t("editorScreen.create.generating")
                  : t("editorScreen.create.generate", {
                      type: t(`editorScreen.assetType.${assetType}`),
                    })}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
