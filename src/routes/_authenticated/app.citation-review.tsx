import { StudyComparison } from "@/components/StudyComparison";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { z } from "zod";
import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/ui/button";
import { CitationReviewPanel } from "@/components/CitationReviewPanel";
import { DiscoveryCoverageDownload } from "@/components/DiscoveryCoverageDownload";
import { CitationPanelProtocolPanel } from "@/components/CitationPanelProtocolPanel";
import { CitationBusinessFactsPanel } from "@/components/CitationBusinessFactsPanel";
import { CitationFindingAuthor } from "@/components/CitationFindingAuthor";
import { CitationForwardPanel } from "@/components/CitationForwardPanel";
import { CitationInspectionPanel } from "@/components/CitationInspectionPanel";
import { NativeGoogleIntakePanel } from "@/components/NativeGoogleIntakePanel";
import { useAuth } from "@/lib/auth";
import { getWorkspaceSaveContext, useStore } from "@/lib/store";
import { useT } from "@/i18n";
import { reviewerLinkContext } from "@/lib/citation-review-ui";

export const Route = createFileRoute("/_authenticated/app/citation-review")({
  // A reviewer opens a specific assigned finding via an owner-shared deep link carrying the FULL owner +
  // project + finding context (the reviewer need not own a project). With no params the owner manages their
  // own active project. A partial/malformed reviewer link is rejected — never a silent fallback to the
  // reviewer's own project. (A reviewer self-discovery inbox awaits a later additive endpoint — see
  // evidence/citation-review-ui-2026-09-21.md.)
  validateSearch: z.object({
    owner: z.string().optional(),
    project: z.string().optional(),
    finding: z.string().optional(),
    /** An assigned inspector's deep link to one improvement ROW (candidate 20260928120000). */
    inspection: z.string().optional(),
  }),
  head: () => ({ meta: [{ title: "Citation review — Milo Growth" }] }),
  component: CitationReviewRoute,
});

function CitationReviewRoute() {
  const t = useT();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const link = reviewerLinkContext(search);
  const activeProject = useStore((s) => s.projects.find((p) => p.id === s.activeProjectId));
  // Re-render on any workspace session change so the gate/key below reflect the live session.
  useStore((s) => s.userId);
  useStore((s) => s.hydrated);
  const { user } = useAuth();
  const ctx = getWorkspaceSaveContext();
  // A STABLE, hydrated session whose live workspace userId matches the signed-in actor; `null` otherwise.
  // Native author/grant/reviewer surfaces mount only for a stable session and are KEYED by the epoch, so a
  // same-actor re-login, hydration loss or actor switch retires their pending reads/writes/consent and
  // forces a fresh authorized read — a late old-identity response can neither expose nor dispatch (UI1).
  const sessionEpoch = user && ctx.hydrated && ctx.userId === user.id ? ctx.epoch : null;

  // Reviewer mode: use the OWNER's project id from the validated link, not the reviewer's own project.
  if (link.mode === "reviewer") {
    return (
      <AppShell title={t("citationReview.title")} description={t("citationReview.subtitle")}>
        {sessionEpoch !== null ? (
          <CitationReviewPanel
            key={`rev:${sessionEpoch}`}
            projectId={link.context.projectId}
            reviewerContext={{
              ownerId: link.context.ownerId,
              findingRowId: link.context.findingRowId,
            }}
          />
        ) : null}
      </AppShell>
    );
  }

  // Inspector mode (candidate 20260928120000): an assigned team inspector opens ONE improvement row through the
  // owner-shared link; the server decides authority from the live team policy + the explicit assignment.
  if (link.mode === "inspector") {
    return (
      <AppShell
        title={t("citationChange.inspect.title")}
        description={t("citationChange.inspect.intro")}
      >
        {user ? (
          <CitationInspectionPanel
            ownerId={link.context.ownerId}
            projectId={link.context.projectId}
            improvementRowId={link.context.improvementRowId}
            actorId={user.id}
          />
        ) : null}
      </AppShell>
    );
  }

  if (link.mode === "invalid") {
    return (
      <AppShell title={t("citationReview.title")} description={t("citationReview.subtitle")}>
        <div className="rounded-lg border border-dashed border-destructive/40 p-8 text-center text-sm text-destructive">
          {t("citationReview.link.invalid")}
        </div>
      </AppShell>
    );
  }

  // Owner mode: manage the current active project's findings + assignments.
  if (!activeProject) {
    return (
      <AppShell title={t("citationReview.title")} description={t("citationReview.subtitle")}>
        <div className="rounded-lg border border-dashed border-border p-12 text-center">
          <div className="font-display text-lg">{t("analytics.setupFirst")}</div>
          <Button className="mt-4" onClick={() => navigate({ to: "/app/setup" })}>
            {t("nav.setup")}
          </Button>
        </div>
      </AppShell>
    );
  }
  // Owner authoring stage (26 September 2026): panel draft/lock, dated facts and finding authoring sit above
  // the released findings list + grant flow, all on the owner's own project and identity. The subtree is KEYED
  // by owner+project: the AppShell project picker swaps the active project in place (no route change), so a
  // switch remounts every authoring form — a draft, a reviewed payload or a pending save started under project A
  // is never displayed or submitted under project B (each form additionally binds its own state to the identity).
  return (
    <AppShell title={t("citationReview.title")} description={t("citationReview.subtitle")}>
      {user && sessionEpoch !== null ? (
        <div className="space-y-6 mb-6" key={`${user.id}:${activeProject.id}:${sessionEpoch}`}>
          <CitationPanelProtocolPanel
            renderDiscoveryExport={(panel, snapshot) => (
              <>
                {" "}
                <DiscoveryCoverageDownload
                  ownerId={user.id}
                  projectId={activeProject.id}
                  panelId={panel.panelId}
                  panelVersion={panel.version}
                  snapshot={snapshot}
                />{" "}
                <StudyComparison
                  ownerId={user.id}
                  projectId={activeProject.id}
                  panelId={panel.panelId}
                  panelVersion={panel.version}
                  snapshot={snapshot}
                />
              </>
            )}
            projectId={activeProject.id}
            ownerId={user.id}
            seed={{
              clientName: activeProject.businessName || activeProject.name,
              market: activeProject.market ?? activeProject.mainLocation ?? "",
              language: activeProject.appLanguage ?? "en",
            }}
          />
          <CitationBusinessFactsPanel projectId={activeProject.id} ownerId={user.id} />
          <NativeGoogleIntakePanel projectId={activeProject.id} />
          <CitationFindingAuthor projectId={activeProject.id} ownerId={user.id} />
          {/* Forward workflow (27 September 2026): finding version → Plan task → manual Studio draft → the
              existing approval/publication → improvement binding → owner inspection. Navigation goes to the
              existing Studio and Plan routes; nothing here publishes or approves. */}
          <CitationForwardPanel
            projectId={activeProject.id}
            ownerId={user.id}
            language={activeProject.primaryLanguage}
            onOpenStudio={(assetId) => navigate({ to: "/app/editor", search: { id: assetId } })}
            onOpenPlan={(taskId) => navigate({ to: "/app/plan", search: { selected: taskId } })}
          />
        </div>
      ) : null}
      {sessionEpoch !== null ? (
        <CitationReviewPanel key={`own:${sessionEpoch}`} projectId={activeProject.id} />
      ) : null}
    </AppShell>
  );
}
