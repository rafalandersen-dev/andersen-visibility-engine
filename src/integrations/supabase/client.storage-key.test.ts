import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createClientMock = vi.hoisted(() => vi.fn(() => ({})));
const storageSentinel = vi.hoisted(() => ({ sentinel: "brokered-storage" }));

vi.mock("@supabase/supabase-js", () => ({ createClient: createClientMock }));
vi.mock("./previewAuthStorage", () => ({ brokeredPreviewStorage: () => storageSentinel }));

// Synthetic values only.
const PROJECT_REF = "syntheticref123";
const PROXY_URL = "https://proxy-host.example.lovable.cloud";
const DIRECT_URL = "https://directref456.supabase.co";
const OTHER_DIRECT_URL = "https://other-host.example.org";
const LOCAL_URL = "http://127.0.0.1:54321";

function stubEnv(url: string, projectRef = "", ssrProjectRef = "") {
  vi.stubEnv("VITE_SUPABASE_URL", url);
  vi.stubEnv("VITE_SUPABASE_PUBLISHABLE_KEY", "synthetic-publishable-key");
  vi.stubEnv("VITE_SUPABASE_PROJECT_ID", projectRef);
  vi.stubEnv("SUPABASE_PROJECT_ID", ssrProjectRef);
}

async function authOptionsFor() {
  vi.resetModules();
  const { supabase } = await import("./client");
  // Touching the lazy proxy triggers client creation.
  void (supabase as unknown as { auth: unknown }).auth;
  expect(createClientMock).toHaveBeenCalledTimes(1);
  const [url, , options] = createClientMock.mock.calls[0] as unknown as [
    string,
    string,
    { auth: Record<string, unknown> },
  ];
  return { url, auth: options.auth };
}

describe("supabase client auth storage namespace", () => {
  beforeEach(() => {
    createClientMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("pins the canonical project namespace for Lovable Cloud proxy URLs", async () => {
    stubEnv(PROXY_URL, PROJECT_REF);
    const { url, auth } = await authOptionsFor();

    expect(url).toBe(PROXY_URL);
    expect(auth.storageKey).toBe(`sb-${PROJECT_REF}-auth-token`);
  });

  it("uses the SSR project id when the Vite one is absent", async () => {
    stubEnv(PROXY_URL, "", PROJECT_REF);
    const { auth } = await authOptionsFor();

    expect(auth.storageKey).toBe(`sb-${PROJECT_REF}-auth-token`);
  });

  it("keeps the proxy URL SDK default when no project ref is configured", async () => {
    stubEnv(PROXY_URL);
    const { auth } = await authOptionsFor();

    expect("storageKey" in auth).toBe(false);
  });

  it("leaves the SDK default when the project reference is malformed", async () => {
    stubEnv(PROXY_URL, "bad/ref");
    const { auth } = await authOptionsFor();

    expect("storageKey" in auth).toBe(false);
  });

  it.each([
    ["direct supabase host", DIRECT_URL],
    ["alternate direct host", OTHER_DIRECT_URL],
    ["local host", LOCAL_URL],
  ])("leaves the SDK hostname default for a %s", async (_label, directUrl) => {
    stubEnv(directUrl, PROJECT_REF, PROJECT_REF);
    const { url, auth } = await authOptionsFor();

    expect(url).toBe(directUrl);
    expect("storageKey" in auth).toBe(false);
  });

  it("retains brokered storage, persistence and auto refresh", async () => {
    stubEnv(PROXY_URL, PROJECT_REF);
    const { auth } = await authOptionsFor();

    expect(auth.storage).toBe(storageSentinel);
    expect(auth.persistSession).toBe(true);
    expect(auth.autoRefreshToken).toBe(true);
  });
});
