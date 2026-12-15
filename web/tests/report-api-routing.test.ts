import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const { routes } = JSON.parse(readFileSync(
  new URL("../../vercel.json", import.meta.url),
  "utf8",
)) as { routes: Array<{ src: string; dest: string }> };

describe("report API routing", () => {
  it.each(["stats", "categories", "trend", "severity"])("routes %s to the guarded dashboard handler", (name) => {
    const path = "/api/dashboard/" + name;
    const route = routes.find(({ src }) => new RegExp(src).test(path));
    expect(route?.dest).toBe("/web" + path);
  });

  it.each([
    "/api/reports",
    "/api/reports/00000000-0000-4000-8000-000000000010",
    "/api/reports/00000000-0000-4000-8000-000000000010/status",
    "/api/v1/reports/00000000-0000-4000-8000-000000000010/status",
  ])("uses the Express report workflow for %s", (path) => {
    const route = routes.find(({ src }) => new RegExp(`^${src}$`).test(path));
    expect(route?.dest).toBe("/api/[...path].ts");
  });
});
