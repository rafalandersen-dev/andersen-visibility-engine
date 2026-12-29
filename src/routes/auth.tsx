import authLayout from "@/auth-layout.css?url";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { supabase } from "@/integrations/supabase/client";
import { lovable } from "@/integrations/lovable";
import {
  signupWithBrandedEmailFn,
  requestPasswordResetWithBrandedEmailFn,
} from "@/lib/auth-email.functions";
import { useAuth } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { useAuthLanguage } from "@/hooks/use-auth-language";
import { AuthStorageNotice } from "@/components/AuthStorageNotice";
import { AuthLanguagePicker } from "@/components/AuthLanguagePicker";
import { z } from "zod";
import { PLAN_META } from "@/lib/billing";
import {
  authModeSearch,
  parseSignupInterest,
  postSignupPath,
  startOAuthSignIn,
} from "@/lib/auth-redirect";

import {
  EMAIL_LANGUAGE_OPTIONS,
  emailLocaleSchema,
  type EmailLanguage,
} from "@/lib/email-languages";

const searchSchema = z.object({
  // Accept the signup alias on input and keep generated links canonical.
  mode: z
    .enum(["login", "register", "reset", "signup"])
    .optional()
    .transform((mode) => (mode === "signup" ? "register" : mode)),
  message: z.string().optional(),
  redirect: z.string().optional(),
  // Public entry points (free audit, market pages, pricing) say where the visitor came from and which
  // plan/market they looked at. Interest only: validated by `parseSignupInterest`, never an entitlement.
  source: z.string().optional(),
  plan: z.string().optional(),
  market: z.string().optional(),
});
// `safeRedirect` (only an internal /app path survives as the post-login target — prevents open redirect)
// now lives in `@/lib/auth-redirect` so the password flow, the Google/Apple callback and the tests share
// ONE validation (PR150 finding 4111227860).

export const Route = createFileRoute("/auth")({
  validateSearch: searchSchema,
  head: ({ match }) => {
    const title =
      modeFromParam(match.search.mode, isPublicEntry(match.search)) === "signup"
        ? "Create account — Milo Growth"
        : "Sign in — Milo Growth";
    return {
      meta: [
        { title },
        {
          name: "description",
          content:
            "Sign in or create your Milo Growth account to plan your monthly business visibility workflow.",
        },
        { property: "og:title", content: title },
        {
          property: "og:description",
          content:
            "Sign in or create your Milo Growth account to plan your monthly business visibility workflow.",
        },
        { property: "og:url", content: "https://milogrowth.com/auth" },
        { name: "robots", content: "noindex" },
      ],
      links: [
        { rel: "canonical", href: "https://milogrowth.com/auth" },
        { rel: "stylesheet", href: authLayout },
      ],
    };
  },

  component: AuthPage,
});

type Mode = "signin" | "signup" | "reset";

// A visitor sent here from a public "get started" entry point (no explicit mode) is creating an account,
// so the heading and form must say so instead of defaulting to sign-in.
function isPublicEntry(s: { source?: string; plan?: string; market?: string }): boolean {
  return Boolean(s.source || s.plan || s.market);
}

function modeFromParam(p: string | undefined, fromPublicEntry = false): Mode {
  if (p === "register") return "signup";
  if (p === "reset") return "reset";
  if (p === "login") return "signin";
  return fromPublicEntry ? "signup" : "signin";
}

function AuthPage() {
  const { language, chooseLanguage, t } = useAuthLanguage();
  const { session, loading, storageBlocked } = useAuth();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const fromPublicEntry = isPublicEntry(search);
  const interest = parseSignupInterest({ plan: search.plan, market: search.market });
  const [mode, setMode] = useState<Mode>(() => modeFromParam(search.mode, fromPublicEntry));
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState(false);
  const [emailLanguage, setEmailLanguage] = useState<EmailLanguage>("en");

  useEffect(() => {
    setMode(modeFromParam(search.mode, fromPublicEntry));
  }, [search.mode, fromPublicEntry]);

  const headingKey =
    mode === "signup"
      ? "authScreen.createHeading"
      : mode === "reset"
        ? "authScreen.resetHeading"
        : "authScreen.signIn";
  // The route's `head` only knows the URL; keep the tab title in step with the mode switched in-page.
  useEffect(() => {
    document.title = `${t(headingKey)} — Milo Growth`;
  }, [headingKey, t]);

  useEffect(() => {
    if (search.message) toast.success(search.message);
    // only on first mount for the flash message
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Navigate to the post-login target: the validated internal redirect when
  // present (e.g. /app/connect?req=…), otherwise the dashboard. A redirect that
  // carries a query uses a full navigation so the search params are preserved.
  function goAfterAuth() {
    const dest = postSignupPath(search.redirect, interest);
    if (dest !== "/app") window.location.assign(dest);
    else navigate({ to: "/app", replace: true });
  }

  useEffect(() => {
    if (!loading && session) {
      goAfterAuth();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, session, navigate]);

  if (storageBlocked)
    return (
      <AuthStorageNotice
        headingKey={headingKey}
        language={language}
        chooseLanguage={chooseLanguage}
        t={t}
      />
    );

  // The provider starts loading on the server and only resolves after mount.
  // An existing session is already on its way to the validated destination.
  const locked = loading || !!session || busy;
  function onModeClick(next: Mode) {
    if (!locked) switchMode(next);
  }

  // Successful signup and reset can still switch while the request is busy.
  function switchMode(next: Mode) {
    setMode(next);
    void navigate({
      to: "/auth",
      search: authModeSearch(next, search),
      replace: true,
      resetScroll: false,
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (locked) return;
    setBusy(true);
    try {
      if (mode === "signup") {
        await signupWithBrandedEmailFn({
          data: {
            email,
            emailLanguage,
            password,
            displayName: displayName || email.split("@")[0],
            // The confirmation link lands on the validated deep link, else onboarding carrying the plan/market
            // interest, else /app. Interest is display-only and grants nothing.
            redirectTo: `${window.location.origin}${postSignupPath(search.redirect, interest)}`,
          },
        });
        toast.success(t("authScreen.signupSent"));
        switchMode("signin");
      } else if (mode === "signin") {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        toast.success(t("authScreen.welcome"));
        goAfterAuth();
      } else {
        await requestPasswordResetWithBrandedEmailFn({
          data: {
            email,
            emailLanguage,
            redirectTo: `${window.location.origin}/reset-password`,
          },
        });
        toast.success(t("authScreen.resetRequested"));
        switchMode("signin");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("authScreen.error");
      toast.error(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleOAuth(provider: "google" | "apple") {
    if (locked) return;
    setBusy(true);
    try {
      // The provider callback returns to THIS origin's /auth carrying the validated internal target (or to
      // origin + /app when there is none), so a logged-out assigned reviewer who arrived via
      // /auth?redirect=<scoped review link> lands back here with a session and `goAfterAuth` completes the
      // same validated navigation the password flow performs. Never a foreign or non-/app destination.
      const result = await startOAuthSignIn(
        provider,
        {
          origin: window.location.origin,
          redirect: postSignupPath(search.redirect, interest),
        },
        (p, opts) => lovable.auth.signInWithOAuth(p, opts),
      );
      if (result && "error" in result && result.error) {
        throw result.error;
      }
    } catch (err) {
      const label = provider === "apple" ? "Apple" : "Google";
      const msg =
        err instanceof Error
          ? err.message
          : t("authScreen.providerUnavailable", { provider: label });
      toast.error(msg);
      setBusy(false);
    }
  }

  return (
    <div lang={language} className="milo-public milo-access">
      <header className="access-top">
        <Link to="/" className="access-brand" title={t("authScreen.home")}>
          <strong>milo</strong> Growth
        </Link>
        <AuthLanguagePicker language={language} onChange={chooseLanguage} disabled={locked} />
      </header>
      <main className="access-content">
        <aside className="access-landscape">
          <p>{t("authScreen.hero")}</p>
          <span>{t("authScreen.workspaceHelp")}</span>
        </aside>
        <div className="access-form" aria-busy={locked}>
          <h1>{t(headingKey)}</h1>
          {mode === "signup" && (
            <p className="mt-2 text-sm text-muted-foreground">
              {t("authScreen.signupHelp", { plan: t("billingScreen.freePreview") })}
            </p>
          )}
          {mode === "signup" ? (
            interest ? (
              // Interest the visitor chose on a public page; the account itself is not changed by it.
              <p className="mt-2 text-sm text-muted-foreground">
                {[
                  interest.plan
                    ? interest.plan === "freePreview"
                      ? t("billingScreen.freePreview")
                      : PLAN_META[interest.plan].name
                    : "",
                  interest.region ? t(`market.${interest.region.toUpperCase()}`) : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            ) : null
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">
              {t(mode === "reset" ? "authScreen.resetHelp" : "authScreen.signInHelp")}
            </p>
          )}

          <form onSubmit={handleSubmit} className="mt-6 space-y-4">
            {mode === "signup" ? (
              <div className="space-y-1.5">
                <Label htmlFor="name">{t("authScreen.displayName")}</Label>
                <Input
                  id="name"
                  disabled={locked}
                  type="text"
                  autoComplete="name"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder="Jane Andersen"
                />
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="email">{t("authScreen.email")}</Label>
              <Input
                id="email"
                disabled={locked}
                type="email"
                autoComplete="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@company.com"
              />
            </div>
            {mode !== "reset" ? (
              <div className="space-y-1.5">
                <Label htmlFor="password">{t("authScreen.password")}</Label>
                <Input
                  id="password"
                  disabled={locked}
                  type="password"
                  autoComplete={mode === "signup" ? "new-password" : "current-password"}
                  required
                  minLength={8}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("authScreen.passwordHint")}
                />
              </div>
            ) : null}

            {mode !== "signin" && (
              <div className="space-y-1.5">
                <Label htmlFor="auth-email-language">{t("emailSettings.language")}</Label>
                <select
                  id="auth-email-language"
                  value={emailLanguage}
                  disabled={locked}
                  onChange={(event) => {
                    const parsed = emailLocaleSchema.safeParse(event.target.value);
                    if (parsed.success) setEmailLanguage(parsed.data);
                  }}
                  className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  {EMAIL_LANGUAGE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.native}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <Button type="submit" className="w-full" disabled={locked}>
              {t(
                locked
                  ? "authScreen.wait"
                  : mode === "signup"
                    ? "authScreen.createHeading"
                    : mode === "reset"
                      ? "authScreen.sendReset"
                      : "authScreen.signIn",
              )}
            </Button>
          </form>

          {mode !== "reset" ? (
            <>
              <div className="my-4 flex items-center gap-3 text-sm text-muted-foreground">
                <div className="h-px flex-1 bg-border" />
                {t("authScreen.or")}
                <div className="h-px flex-1 bg-border" />
              </div>
              <Button
                type="button"
                variant="outline"
                className="w-full"
                onClick={() => handleOAuth("google")}
                disabled={locked}
              >
                {t("authScreen.continueProvider", { provider: "Google" })}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="mt-2 w-full bg-black text-white hover:bg-black/90 hover:text-white border-black"
                onClick={() => handleOAuth("apple")}
                disabled={locked}
              >
                <svg
                  viewBox="0 0 384 512"
                  className="mr-2 h-4 w-4"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zM256.6 84.8C283 53 281 24.4 280.3 13.3 256.5 14.7 229 29.5 213.4 47.7c-17.2 19.5-27.3 43.6-25.1 71.5 25.7 2 49.1-11.2 68.3-34.4z" />
                </svg>
                {t("authScreen.continueProvider", { provider: "Apple" })}
              </Button>
            </>
          ) : null}

          <div className="access-links">
            {mode === "signin" ? (
              <>
                <button
                  type="button"
                  className="hover:text-foreground underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                  disabled={locked}
                  onClick={() => onModeClick("signup")}
                >
                  {t("authScreen.createInstead")}
                </button>
                <div>
                  <button
                    type="button"
                    className="hover:text-foreground underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                    disabled={locked}
                    onClick={() => onModeClick("reset")}
                  >
                    {t("authScreen.forgot")}
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                className="hover:text-foreground underline-offset-4 hover:underline disabled:cursor-not-allowed disabled:opacity-50"
                disabled={locked}
                onClick={() => onModeClick("signin")}
              >
                ← {t("authScreen.backSignIn")}
              </button>
            )}
          </div>
        </div>
      </main>
      <footer className="access-footer">{t("authScreen.builtBy")}</footer>
    </div>
  );
}
