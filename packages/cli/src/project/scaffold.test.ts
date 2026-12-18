import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempProject } from "../testing";
import { detectProject } from "./detect";
import { scaffoldPlan, writeScaffold } from "./scaffold";

function plan(files: Record<string, string | object>) {
  const dir = tempProject(files);
  return { dir, plan: scaffoldPlan(detectProject(dir)) };
}

describe("scaffolding", () => {
  it("writes Next.js's lib, route and middleware, a web app", () => {
    const { dir, plan: p } = plan({ "package.json": { dependencies: { next: "15.2.0" } }, "tsconfig.json": "{}", "app/page.tsx": "" });
    expect(p.appType).toBe("web");
    expect(p.packages).toEqual(["@pontive/nextjs"]);
    const result = writeScaffold(dir, p.files);
    expect(result.written).toEqual(["lib/pontive.ts", "app/api/auth/[...pontive]/route.ts", "middleware.ts"]);
    expect(readFileSync(join(dir, "app/api/auth/[...pontive]/route.ts"), "utf8")).toContain('from "../../../../lib/pontive"');
    expect(readFileSync(join(dir, "middleware.ts"), "utf8")).toContain("export function middleware(req: NextRequest)");
    // The PONTIVE_* variables through pontiveAuth's own fallback, and the
    // provider's props from the server: no NEXT_PUBLIC_ copy anywhere.
    const lib = readFileSync(join(dir, "lib/pontive.ts"), "utf8");
    expect(lib.startsWith('import "server-only";')).toBe(true);
    expect(lib).toContain("export const pontive = pontiveAuth();");
    // The layout is the app's: wrapped in pontive.Provider, never replaced or made async.
    expect(existsSync(join(dir, "app/pontive-provider.tsx"))).toBe(false);
    expect(p.nextSteps.join(" ")).toContain("<pontive.Provider>");
    expect(p.nextSteps.join(" ")).not.toContain("providerProps");
    for (const file of result.written) expect(readFileSync(join(dir, file), "utf8")).not.toContain("NEXT_PUBLIC_");
  });

  it("writes proxy.ts for Next 16 under src/", () => {
    const { dir, plan: p } = plan({ "package.json": { dependencies: { next: "16.0.0" } }, "src/app/page.js": "" });
    writeScaffold(dir, p.files);
    expect(readFileSync(join(dir, "src/proxy.js"), "utf8")).toContain("export function proxy(req)");
    expect(existsSync(join(dir, "src/lib/pontive.js"))).toBe(true);
  });

  it("never overwrites, and says what to add by hand", () => {
    const { dir, plan: p } = plan({ "package.json": { dependencies: { next: "15" } }, "middleware.ts": "mine", "tsconfig.json": "{}" });
    const result = writeScaffold(dir, p.files);
    expect(readFileSync(join(dir, "middleware.ts"), "utf8")).toBe("mine");
    expect(result.skipped).toEqual([{ path: "middleware.ts", reason: "middleware.ts exists", manual: expect.stringContaining("pontive.middleware(req)") }]);
  });

  it("writes Vite + React's provider and dev-server plugin, a spa app with loopback redirects", () => {
    const { dir, plan: p } = plan({ "package.json": { dependencies: { react: "19", vite: "7" } }, "tsconfig.json": "{}", "src/main.tsx": "" });
    expect(p.appType).toBe("spa");
    expect(p.redirectUris).toEqual(["http://localhost/", "http://127.0.0.1/"]);
    expect(writeScaffold(dir, p.files).written).toEqual(["src/pontive.tsx", "vite.pontive.ts"]);
    const plugin = readFileSync(join(dir, "vite.pontive.ts"), "utf8");
    expect(plugin).toContain('loadEnv(mode, envDir, "PONTIVE_")');
    // Only the client id reaches the browser bundle.
    expect(plugin).not.toMatch(/PONTIVE_(SECRET_KEY|CLIENT_SECRET)/);
  });

  it("writes Express's module as ESM TypeScript or CommonJS", () => {
    const ts = plan({ "package.json": { dependencies: { express: "5" } }, "tsconfig.json": "{}" });
    writeScaffold(ts.dir, ts.plan.files);
    const tsModule = readFileSync(join(ts.dir, "pontive.ts"), "utf8");
    expect(tsModule).toContain("export function pontiveRoutes(req: IncomingMessage");
    expect(tsModule).toContain("export const pontive = createServerAuth();");
    expect(ts.plan.nextSteps[0]).toContain("app.use(pontiveRoutes)");

    const cjs = plan({ "package.json": { dependencies: { express: "5" } } });
    writeScaffold(cjs.dir, cjs.plan.files);
    const cjsModule = readFileSync(join(cjs.dir, "pontive.js"), "utf8");
    expect(cjsModule).toContain('require("@pontive/server")');
    expect(cjsModule).toContain("module.exports = { pontive, handlePontive, pontiveRoutes, pontiveSession }");
    expect(cjsModule).not.toMatch(/: IncomingMessage|export /);
  });
});
