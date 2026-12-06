import { afterEach, describe, expect, it, vi } from "vitest";
import { isDemoModeOn } from "../src/hooks/useDemoMode";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("report analysis demo mode", () => {
  it("ignores a saved demo preference in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    const getItem = vi.fn(() => "true");
    vi.stubGlobal("window", { localStorage: { getItem } });

    expect(isDemoModeOn()).toBe(false);
    expect(getItem).not.toHaveBeenCalled();
  });

  it("still reads the preference in local development", () => {
    vi.stubEnv("NODE_ENV", "development");
    const getItem = vi.fn(() => "true");
    vi.stubGlobal("window", { localStorage: { getItem } });

    expect(isDemoModeOn()).toBe(true);
    expect(getItem).toHaveBeenCalledWith("demo_mode");
  });
});
