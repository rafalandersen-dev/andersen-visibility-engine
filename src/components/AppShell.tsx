import { confirmEditorProjectSwitch } from "@/hooks/useEditorExitGuard";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useId, useMemo, useState, useRef, type ReactNode } from "react";
import {
  Bell,
  Briefcase,
  CalendarDots,
  CaretDown,
  Binoculars,
  ChartLineUp,
  ChatCircleDots,
  CreditCard,
  Crown,
  FileText,
  Flask,
  Gauge,
  GearSix,
  House,
  LinkSimple,
  ListBullets,
  Medal,
  Package,
  PaperPlaneTilt,
  PencilSimple,
  PlugsConnected,
  Plus,
  Rocket,
  SignOut,
  Storefront,
  Tray,
  UsersThree,
  Clock,
  ClockCounterClockwise,
  CheckCircle,
} from "@phosphor-icons/react";
import {
  useStore,
  setActiveProject,
  useWorkspaceSaveStatus,
  getWorkspaceSaveStatus,
  getWorkspaceSaveContext,
  saveWorkspaceNow,
} from "@/lib/store";
import { useAuth } from "@/lib/auth";
import { hasUnconfirmedWorkspaceChanges } from "@/lib/workspace-save-status";
import { createSignOutFlow, type SignOutFlowState } from "@/lib/sign-out-flow";
import {
  acquireClosingLease,
  getPendingProducerWork,
  isSessionAuthPending,
  usePendingProducerWork,
  useSessionAuthPending,
} from "@/lib/producer-session";
import { WorkspaceSaveStatusBar } from "@/components/WorkspaceSaveStatus";
import { SignOutDialog } from "@/components/SignOutDialog";
import { useAppLanguage, useT, getUiLocaleOverride, setUiLocaleOverride } from "@/i18n";
import { getPlanLimitsFor, isActivePaid, MAX_PROJECTS_PER_USER } from "@/lib/billing";
import { countPendingForBadge } from "@/lib/pending-actions.ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

// One set of destinations for the desktop rail, drawer and compact tabs.
// Keep secondary URLs and route-specific controls intact.
const PRIMARY = [
  { to: "/app/today", key: "shell.nav.home", icon: House, paths: ["/app/today", "/app/actions"] },
  {
    to: "/app/plan",
    key: "shell.nav.plan",
    icon: CalendarDots,
    paths: [
      "/app/plan",
      "/app/calendar",
      "/app/opportunities",
      "/app/outreach",
      "/app/link-marketplace",
    ],
  },
  {
    to: "/app/editor",
    key: "shell.nav.content",
    icon: FileText,
    paths: ["/app/editor", "/app/ai-evaluation", "/app/generations"],
  },
  {
    to: "/app/analytics",
    key: "workspace.results",
    icon: ChartLineUp,
    paths: [
      "/app/analytics",
      "/app/report",
      "/app/audit",
      "/app/competitors",
      "/app/authority",
      "/app/backlinks",
      "/app/ai-visibility",
      "/app/citation-review",
    ],
  },
] as const;

const LINKS = {
  "/app/plan": [
    ["plan.list", "/app/plan", ListBullets, "list"],
    ["plan.board", "/app/plan", ListBullets, "board"],
    ["shell.nav.discover", "/app/plan", Binoculars, "discover"],
    ["shell.nav.outreach", "/app/outreach", PaperPlaneTilt],
    ["shell.nav.marketplace", "/app/link-marketplace", Storefront],
  ],
  "/app/editor": [
    ["shell.nav.contentLibrary", "/app/editor", FileText],
    ["generationResults.title", "/app/generations", Tray],
    ["shell.nav.aiEvaluation", "/app/ai-evaluation", Flask],
  ],
  "/app/analytics": [
    ["shell.nav.premiumAnalytics", "/app/analytics", ChartLineUp],
    ["shell.nav.onpage", "/app/audit", Gauge],
    ["shell.nav.aiReadiness", "/app/ai-visibility", Binoculars],
    ["shell.nav.competitors", "/app/competitors", UsersThree],
    ["shell.nav.authority", "/app/authority", Medal],
    ["shell.nav.linkIntelligence", "/app/backlinks", LinkSimple],
    ["shell.nav.monthlyReport", "/app/report", FileText],
  ],
  team: [
    ["team.title", "/app/specialists", UsersThree],
    ["chat.account.title", "/app/conversations", ChatCircleDots],
  ],
  settings: [
    ["shell.nav.projectSetup", "/app/setup", PencilSimple],
    ["shell.nav.services", "/app/services", Package],
    ["shell.nav.connectedApps", "/app/connect", PlugsConnected],
    ["collaboration.title", "/app/collaborators", UsersThree],
    ["shell.nav.billing", "/app/billing", CreditCard],
    ["shell.nav.launchChecklist", "/app/launch-checklist", Rocket],
    ["shell.nav.betaValidation", "/app/beta-validation", Flask],
  ],
} as const;

type NavGroup = keyof typeof LINKS;
type NavLink = (typeof LINKS)[NavGroup][number];

function PrimaryNav({
  pathname,
  t,
  onNavigate,
  compact = false,
}: {
  pathname: string;
  t: (key: string) => string;
  onNavigate?: () => void;
  compact?: boolean;
}) {
  return (
    <nav
      className={compact ? "workspace-tabs print:hidden" : "workspace-primary"}
      aria-label={t("shell.primaryNav")}
    >
      {PRIMARY.map(({ to, key, icon: Icon, paths }) => (
        <Link
          key={to}
          to={to}
          search={to === "/app/plan" ? { view: "calendar" } : {}}
          activeOptions={{ exact: true }}
          onClick={onNavigate}
          data-section-active={paths.some((path) => path === pathname) || undefined}
        >
          <Icon aria-hidden size={20} />
          <span>{t(key)}</span>
        </Link>
      ))}
    </nav>
  );
}

export function AppShell({
  title,
  eyebrow,
  description,
  actions,
  children,
  flush = false,
  projectPicker,
  projectContextName,
  sharedProject,
  appearance = "default",
}: {
  title: string;
  eyebrow?: ReactNode;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
  projectPicker?: ReactNode;
  projectContextName?: string;
  sharedProject?: { ownerId: string; projectId: string };
  /** "conversation": the warm, compact first-use skin of the Milo conversation home
   * (title row only; eyebrow/description render only when passed). Every other
   * screen keeps the default. Navigation, saving and sign-out are identical. */
  appearance?: "default" | "conversation";
}) {
  const conversation = appearance === "conversation";
  const location = useRouterState({ select: (state) => state.location });
  const pathname = location.pathname;
  const compactHeader =
    pathname === "/app/editor" || (pathname === "/app/plan" && location.search.view !== "discover");
  const projects = useStore((state) => state.projects);
  const subscription = useStore((state) => state.subscription);
  // Mirror the create-project guard. Billing entitlements are enforced separately.
  const projectCap = isActivePaid(subscription)
    ? Math.max(MAX_PROJECTS_PER_USER, getPlanLimitsFor(subscription).maxProjects)
    : MAX_PROJECTS_PER_USER;
  const activeProjectId = useStore((state) => state.activeProjectId);
  const activeProject = projects.find((project) => project.id === activeProjectId) ?? projects[0];
  const { user, isOwner, signOut } = useAuth();
  // A custom picker can be showing a different project until the route resolves.
  // Never infer its identity from the display name or a previous project selection.
  const ownsContext =
    !sharedProject &&
    !!activeProject &&
    (!projectPicker ||
      (location.search.project === activeProject.id &&
        (!location.search.owner || location.search.owner === user?.id)));
  const pendingCount = useStore((state) =>
    countPendingForBadge(
      state.pendingActions.filter((item) => item.projectId === activeProject?.id),
      Date.now(),
    ),
  );
  const navigate = useNavigate();
  const t = useT();
  const language = useAppLanguage();
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);

  // AS: global workspace persistence status (whole document; page-local forms keep their own).
  const saveStatus = useWorkspaceSaveStatus();
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  async function retryWorkspaceSave() {
    if (retryingRef.current) return; // overlapping UI retries coalesce; the store still serializes
    retryingRef.current = true;
    setRetrying(true);
    try {
      await saveWorkspaceNow(); // current whole-workspace diff only; outcome reported by the status
    } catch {
      /* reported through the workspace status, never as raw text */
    } finally {
      retryingRef.current = false;
      setRetrying(false);
    }
  }
  // Generic browser prompt only while actual workspace changes are not confirmed as saved.
  const guardUnload = hasUnconfirmedWorkspaceChanges(saveStatus);
  useEffect(() => {
    if (!guardUnload) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [guardUnload]);

  // AS: safe sign-out — at most one save attempt, then an explicit choice if not confirmed.
  const [signOutState, setSignOutState] = useState<SignOutFlowState>({ kind: "idle" });
  const signOutRef = useRef(signOut);
  signOutRef.current = signOut;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const signOutFlow = useMemo(
    () =>
      createSignOutFlow({
        status: getWorkspaceSaveStatus,
        context: getWorkspaceSaveContext,
        save: saveWorkspaceNow,
        signOut: () => signOutRef.current(),
        onState: setSignOutState,
        onSignedOut: () => navigateRef.current({ to: "/", replace: true }),
        pendingUnretained: () => getPendingProducerWork().unretained,
        acquireClosing: acquireClosingLease,
        authPending: isSessionAuthPending,
      }),
    [],
  );
  // AY: pending unretained producer work of this session gates the sign-out with an explicit choice.
  const pendingWork = usePendingProducerWork();
  useEffect(() => {
    void signOutFlow.pendingChanged();
  }, [signOutFlow, pendingWork.unretained]);
  const sessionAuthPending = useSessionAuthPending();
  useEffect(() => {
    signOutFlow.reconcileAttempt(); // an observed request of another attempt settled
  }, [signOutFlow, sessionAuthPending]);
  useEffect(() => {
    signOutFlow.attach();
    return () => signOutFlow.detach();
  }, [signOutFlow]);
  const sessionUserId = useStore((state) => state.userId);
  const sessionHydrated = useStore((state) => state.hydrated);
  useEffect(() => {
    signOutFlow.reconcile(); // a replaced session retires a stale sign-out dialog
  }, [signOutFlow, sessionUserId, sessionHydrated]);

  function handleSignOut() {
    void signOutFlow.start();
  }

  const saveIndicator = (
    <WorkspaceSaveStatusBar
      status={saveStatus}
      retrying={retrying}
      onRetry={retryWorkspaceSave}
      t={t}
    />
  );
  const sidebar = (
    <SidebarContent
      t={t}
      key={pathname}
      pathname={pathname}
      planView={location.search.view ?? "list"}
      projects={projects}
      projectCap={projectCap}
      activeProjectId={activeProjectId}
      activeProjectName={projectContextName ?? activeProject?.name}
      projectPicker={projectPicker}
      sharedProject={sharedProject}
      accountEmail={user?.email}
      isOwner={isOwner}
      pendingCount={ownsContext ? pendingCount : undefined}
      onNavigate={() => setMobileOpen(false)}
      onSignOut={handleSignOut}
      onAddProject={() => {
        setMobileOpen(false);
        navigate({ to: "/app/setup", search: { new: true } });
      }}
      onEditProject={() => {
        setMobileOpen(false);
        navigate({ to: "/app/setup", search: { new: undefined } });
      }}
    />
  );

  return (
    <div
      lang={language}
      className={`milo-app milo-workspace ${conversation ? "milo-conversation-skin " : ""}flex min-h-screen bg-background text-foreground`}
    >
      <aside className="hidden h-screen w-[238px] shrink-0 lg:block lg:sticky lg:top-0">
        {sidebar}
      </aside>

      <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
        <SheetContent
          lang={language}
          side="left"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            menuButton.current?.focus();
          }}
          className="milo-app w-[304px] max-w-[92vw] border-0 bg-[#eef1f3] p-0 [&>button]:text-foreground [&>button]:h-11 [&>button]:w-11 [&>button]:grid [&>button]:place-items-center"
        >
          <SheetTitle className="sr-only">{t("shell.primaryNav")}</SheetTitle>
          {sidebar}
        </SheetContent>
      </Sheet>

      <main
        className="min-w-0 flex-1"
        data-workspace-tabs={!sharedProject || undefined}
        data-surface={pathname.split("/")[2] || "conversation"}
      >
        {saveStatus.kind !== "saved" && saveIndicator}
        <SignOutDialog
          state={signOutState}
          onStay={signOutFlow.stay}
          onRetry={() => void signOutFlow.retry()}
          onLeave={() => void signOutFlow.leave()}
          onRetryAuth={() => void signOutFlow.retryAuth()}
          onLeavePending={() => void signOutFlow.leavePending()}
          t={t}
        />
        <div className="workspace-toolbar print:hidden">
          <button
            type="button"
            ref={menuButton}
            onClick={() => setMobileOpen(true)}
            aria-expanded={mobileOpen}
            aria-label={t("shell.menu")}
            className="lg:hidden"
          >
            <ListBullets size={21} />
          </button>
          <div className="workspace-project min-w-0 flex-1">
            <div className="truncate text-sm font-medium">
              {projectContextName ?? activeProject?.name ?? t("appShell.workspace")}
            </div>
            {saveStatus.kind === "saved" && saveIndicator}
          </div>
          <Link
            to="/app/notifications"
            aria-label={t("notifications.title")}
            title={t("notifications.title")}
          >
            <Bell size={20} />
          </Link>
          {(sharedProject || (ownsContext && user)) && (
            <Link
              to="/app"
              className="workspace-ask"
              search={
                sharedProject
                  ? { owner: sharedProject.ownerId, project: sharedProject.projectId }
                  : user && activeProject
                    ? { owner: user.id, project: activeProject.id }
                    : {}
              }
              aria-label={t("workspace.ask")}
            >
              <ChatCircleDots size={20} />
              <span>{t("workspace.ask")}</span>
            </Link>
          )}
        </div>
        {!sharedProject && <PrimaryNav compact t={t} pathname={pathname} />}

        <header
          className="milo-page-header bg-background"
          data-today={pathname === "/app/today" || undefined}
          data-compact={compactHeader || undefined}
        >
          <div
            className={
              conversation
                ? "flex flex-wrap items-end justify-between gap-x-6 gap-y-2 px-5 pb-3 pt-4 md:px-10 md:pt-6"
                : "flex flex-wrap items-end justify-between gap-5 px-5 pb-6 pt-9 md:px-10"
            }
          >
            <div className="min-w-0 max-w-full">
              {eyebrow ? (
                <div className="text-xs font-medium text-muted-foreground break-words [overflow-wrap:anywhere]">
                  {eyebrow ?? activeProject?.name ?? t("appShell.workspace")}
                </div>
              ) : null}
              <h1
                className={
                  conversation
                    ? "milo-conversation-heading text-[1.75rem] leading-tight text-foreground md:text-[2rem]"
                    : `mt-3 text-[2rem] font-semibold leading-tight tracking-[-0.04em] text-foreground md:text-[2.5rem] ${eyebrow ? "milo-home-heading" : ""}`
                }
              >
                {title}
              </h1>
              {description ? (
                <p
                  className={`mt-2 max-w-2xl text-sm leading-6 text-muted-foreground ${compactHeader ? "max-sm:sr-only" : ""}`}
                >
                  {description}
                </p>
              ) : null}
            </div>
            {actions ? (
              <div
                className={`flex min-w-0 max-w-full flex-wrap items-center gap-2 ${conversation ? "w-full min-w-0 max-w-full sm:w-auto" : ""}`}
              >
                {actions}
              </div>
            ) : null}
          </div>
        </header>

        <div className={flush ? "" : "px-5 pb-9 pt-3 md:px-10"}>{children}</div>

        {!flush ? (
          <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border px-5 py-6 text-[11px] text-muted-foreground md:px-9">
            <span>{t("shell.footerBuiltBy")}</span>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <Link to="/terms" className="hover:text-foreground">
                {t("shell.terms")}
              </Link>
              <Link to="/privacy" className="hover:text-foreground">
                {t("shell.privacy")}
              </Link>
              <Link to="/security" className="hover:text-foreground">
                {t("shell.security")}
              </Link>
              <Link to="/ai-disclaimer" className="hover:text-foreground">
                {t("shell.aiDisclaimer")}
              </Link>
              <Link to="/trust" className="hover:text-foreground">
                {t("shell.trust")}
              </Link>
              <span>© {new Date().getUTCFullYear()}</span>
            </div>
          </footer>
        ) : null}
      </main>
    </div>
  );
}

function SidebarContent({
  t,
  pathname,
  planView,
  projects,
  projectCap,
  activeProjectId,
  activeProjectName,
  projectPicker,
  sharedProject,
  accountEmail,
  isOwner,
  pendingCount,
  onNavigate,
  onSignOut,
  onAddProject,
  onEditProject,
}: {
  t: (key: string, vars?: Record<string, string | number>) => string;
  pathname: string;
  planView: string;
  projectCap: number;
  projects: Array<{ id: string; name: string }>;
  activeProjectId: string;
  activeProjectName?: string;
  projectPicker?: ReactNode;
  sharedProject?: { ownerId: string; projectId: string };
  accountEmail?: string;
  isOwner: boolean;
  pendingCount?: number;
  onNavigate: () => void;
  onSignOut: () => void;
  onAddProject: () => void;
  onEditProject: () => void;
}) {
  const language = useAppLanguage();
  const localeId = useId();
  const current = PRIMARY.find((entry) => entry.paths.some((path) => path === pathname))?.to;
  function secondary(group: NavGroup) {
    return LINKS[group].map((item: NavLink) => {
      const [key, to, Icon, view] = item;
      if (to === "/app/beta-validation" && !isOwner) return null;
      const selected = pathname === to && (!view || view === planView);
      return (
        <Link
          key={key}
          to={to}
          onClick={onNavigate}
          search={view ? { view } : {}}
          data-section-active={selected || undefined}
        >
          <Icon size={17} aria-hidden />
          {t(key)}
        </Link>
      );
    });
  }
  return (
    <div className="milo-sidebar flex h-full flex-col overflow-y-auto px-4 pb-5 pt-6">
      <Link
        to="/app"
        search={
          sharedProject ? { owner: sharedProject.ownerId, project: sharedProject.projectId } : {}
        }
        onClick={onNavigate}
        className="mx-3 pb-1"
      >
        <div className="flex items-baseline gap-2 tracking-[-0.04em]">
          <span className="text-[32px] font-bold">milo</span>
          <span className="text-lg font-normal">Growth</span>
        </div>
      </Link>

      {projectPicker ?? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="my-4 grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 rounded-xl bg-white p-3 text-left text-[13px] font-medium shadow-xs hover:bg-white/80"
            >
              <Briefcase size={18} weight="duotone" className="text-[#175fba]" />
              <span className="min-w-0">
                <span className="block truncate">
                  {activeProjectName ?? t("shell.chooseProject")}
                </span>
                {import.meta.env.DEV && import.meta.env.VITE_MILO_VISUAL_QA === "true" ? (
                  <span className="mt-1 block text-[10px] text-[#b0bfce]">
                    {t("today.preview")}
                  </span>
                ) : null}
              </span>
              <CaretDown size={15} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent lang={language} align="start" className="milo-app w-[232px]">
            <DropdownMenuLabel className="text-[10px] uppercase tracking-[0.16em] text-muted-foreground">
              {t("shell.projects")}
            </DropdownMenuLabel>
            {projects.map((project) => (
              <DropdownMenuItem
                key={project.id}
                onSelect={() => {
                  if (project.id !== activeProjectId && !confirmEditorProjectSwitch()) return;
                  setActiveProject(project.id);
                  onNavigate();
                }}
                className="justify-between"
              >
                <span className="truncate">{project.name}</span>
                {project.id === activeProjectId ? <span className="text-gold">•</span> : null}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onEditProject} disabled={!activeProjectName}>
              <PencilSimple /> {t("shell.editProject")}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={onAddProject}
              disabled={!isOwner && projects.length >= projectCap}
            >
              <Plus /> {t("shell.addProject")}
              <span className="ml-auto text-[10px] text-muted-foreground">
                {projects.length}/{isOwner ? "∞" : projectCap}
              </span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {sharedProject ? (
        <nav className="workspace-primary" aria-label={t("shell.primaryNav")}>
          <Link
            to="/app"
            search={{ owner: sharedProject.ownerId, project: sharedProject.projectId }}
            onClick={onNavigate}
          >
            <ChatCircleDots size={20} />
            {t("chat.title")}
          </Link>
          <Link to="/app/notifications" onClick={onNavigate}>
            <Bell size={20} />
            {t("notifications.title")}
          </Link>
        </nav>
      ) : (
        <>
          <PrimaryNav t={t} pathname={pathname} onNavigate={onNavigate} />
          {current && current !== "/app/today" && (
            <div className="workspace-links workspace-secondary">{secondary(current)}</div>
          )}
          <div className="workspace-links workspace-shortcuts">
            <h2>{t("workspace.shortcuts")}</h2>
            {pendingCount !== undefined && (
              <>
                <Link to="/app/actions" search={{ scope: "active" }} onClick={onNavigate}>
                  <CheckCircle size={18} />
                  {t("workspace.approvals")}
                  {pendingCount > 0 && (
                    <span className="ml-auto rounded-md bg-white px-2 text-xs text-[#175fba]">
                      {pendingCount}
                    </span>
                  )}
                </Link>
                <Link
                  to="/app/plan"
                  search={{ view: "calendar" }}
                  onClick={onNavigate}
                  data-section-active={
                    (pathname === "/app/plan" && planView === "calendar") || undefined
                  }
                >
                  <Clock size={18} />
                  {t("workspace.schedule")}
                </Link>
                <Link to="/app/today" hash="activity" onClick={onNavigate}>
                  <ClockCounterClockwise size={18} />
                  {t("today.activity")}
                </Link>
              </>
            )}
            <details open={LINKS.team.some(([, to]) => to === pathname) || undefined}>
              <summary>
                <UsersThree size={18} />
                {t("team.title")}
                <CaretDown size={14} className="ml-auto" />
              </summary>
              {secondary("team")}
            </details>
          </div>
        </>
      )}

      <div className="workspace-links mt-auto pt-6">
        {!sharedProject && (
          <details open={LINKS.settings.some(([, to]) => to === pathname) || undefined}>
            <summary>
              <GearSix size={18} />
              {t("shell.nav.settings")}
              <CaretDown size={14} className="ml-auto" />
            </summary>
            {secondary("settings")}
          </details>
        )}
        <details>
          <summary>
            {isOwner ? <Crown size={18} /> : <Briefcase size={18} />}
            <span className="min-w-0 truncate" title={accountEmail}>
              {accountEmail ?? t("shell.account")}
            </span>
            <CaretDown className="ml-auto" size={14} />
          </summary>
          <div className="px-3 py-2 text-xs">
            {t("shell.projects")} · {projects.length} / {isOwner ? "∞" : projectCap}
          </div>
          <Link to="/app/billing" onClick={onNavigate}>
            <CreditCard size={16} /> {t("shell.manageSubscription")}
          </Link>
          <div className="mt-4">
            <label className="text-xs" htmlFor={localeId}>
              {t("shell.language")}
            </label>
            <select
              id={localeId}
              className="mt-1 min-h-11 w-full rounded-md border bg-white px-2 py-1.5 text-sm"
              value={getUiLocaleOverride() ?? ""}
              onChange={(e) =>
                setUiLocaleOverride(
                  (e.target.value || null) as Parameters<typeof setUiLocaleOverride>[0],
                )
              }
            >
              <option value="">{t("shell.languageProjectDefault")}</option>
              <option value="en">English</option>
              <option value="pl">Polski</option>
              <option value="sv">Svenska</option>
              <option value="da">Dansk</option>
            </select>
          </div>
          <button
            type="button"
            onClick={onSignOut}
            className="mt-2 flex min-h-11 items-center gap-2 px-2 text-sm"
          >
            <SignOut size={17} /> {t("shell.signOut")}
          </button>
        </details>
      </div>
    </div>
  );
}
