import type { Session } from "@supabase/supabase-js";

export type AuthSessionSnapshot = {
  loading: boolean;
  session: Session | null;
  isOwner: boolean;
  roleLoaded: boolean;
};
export const INITIAL_AUTH_SESSION: AuthSessionSnapshot = {
  loading: true,
  session: null,
  isOwner: false,
  roleLoaded: false,
};
type Source = {
  getSession(): Promise<{ data: { session: Session | null }; error?: unknown }>;
  onAuthStateChange(callback: (event: string, session: Session | null) => void): {
    data: { subscription: { unsubscribe(): void } };
  };
};

// The generated client lazily selects its storage on first property access.
// Try the real client first, including its preview broker. Only a browser
// denying the storage getter can fall back to a public-only page.
export function getStartupAuth<T>(client: { readonly auth: T }): T | null {
  try {
    return client.auth;
  } catch (error) {
    if (
      typeof window !== "undefined" &&
      error instanceof DOMException &&
      error.name === "SecurityError"
    ) {
      try {
        void window.localStorage;
      } catch (denied) {
        if (denied instanceof DOMException && denied.name === "SecurityError") return null;
      }
    }
    throw error;
  }
}

/** Session events supersede the initial read. Role results belong to one exact
 * observation, including sign-out/sign-in for the same account. This is a UI
 * mirror only; server-side authorization remains authoritative. */
export function observeAuthSession(
  source: Source,
  readOwner: (userId: string) => Promise<boolean>,
  update: (snapshot: AuthSessionSnapshot, isCurrentSession: () => boolean) => void,
) {
  let active = true,
    sessionRevision = 0,
    roleRevision = 0;
  let snapshot = INITIAL_AUTH_SESSION;
  let roleTimer: ReturnType<typeof setTimeout> | undefined;
  const publish = (next: AuthSessionSnapshot) => {
    if (!active) return;
    snapshot = next;
    // Invalidate pending downloads synchronously on the auth event, even before
    // React commits a replacement account. Role refreshes keep the same session.
    const expected = sessionRevision;
    update(next, () => active && expected === sessionRevision && !!snapshot.session);
  };
  const refreshRole = async () => {
    if (!active) return;
    clearTimeout(roleTimer);
    const expectedSession = sessionRevision,
      expectedRole = ++roleRevision,
      userId = snapshot.session?.user.id;
    if (!userId) return;
    publish({ ...snapshot, isOwner: false, roleLoaded: false });
    const current = () =>
      active && expectedSession === sessionRevision && expectedRole === roleRevision;
    try {
      const isOwner = await readOwner(userId);
      if (current()) publish({ ...snapshot, isOwner, roleLoaded: true });
    } catch {
      // Failed lookup is unknown, not a confirmed non-owner role.
      if (current()) publish({ ...snapshot, isOwner: false, roleLoaded: false });
    }
  };
  const accept = (session: Session | null) => {
    if (!active) return;
    sessionRevision++;
    roleRevision++;
    clearTimeout(roleTimer);
    publish({ loading: false, session, isOwner: false, roleLoaded: !session });
    // Supabase calls must run outside its auth callback to avoid deadlocks.
    if (session) roleTimer = setTimeout(() => void refreshRole(), 0);
  };
  const initialRevision = sessionRevision;
  const { data } = source.onAuthStateChange((_event, session) => accept(session));
  void source.getSession().then(
    ({ data, error }) => {
      if (active && initialRevision === sessionRevision) accept(error ? null : data.session);
    },
    () => {
      if (active && initialRevision === sessionRevision) accept(null);
    },
  );
  return {
    refreshRole,
    dispose: () => {
      active = false;
      roleRevision++;
      clearTimeout(roleTimer);
      data.subscription.unsubscribe();
    },
  };
}
