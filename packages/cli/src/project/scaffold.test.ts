import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyEdits, guide } from "@pontive/quickstarts";
import { describe, expect, it } from "vitest";
import { tempProject } from "../testing";
import { detectProject } from "./detect";
import { guidePackages, overwrites, scaffoldPlan, signInUrl, writeSteps } from "./scaffold";

const NEXT = { "package.json": { name: "notes", dependencies: { next: "16.1.0", react: "19" } }, "tsconfig.json": "{}", "app/page.tsx": "export default function Home() {}\n" };

/** The framework's starter file as the guide's edits find it: each `find` once. */
function starter(id: string, path: string): string {
  const step = guide(id)!.steps.find((s) => s.path === path)!;
  return step.edits!.map((e) => e.find).join("\n") + "\n";
}

describe("scaffolding from @pontive/quickstarts", () => {
  it("plans Next.js's guide: its package, a web app on loopback, and the guide's steps byte for byte", () => {
    const plan = scaffoldPlan(detectProject(tempProject(NEXT)), { api: false });
    expect(plan.guide.id).toBe("nextjs");
    expect(plan.packages).toEqual(["@pontive/nextjs"]);
    expect(plan.app).toEqual({
      type: "web",
      redirectUris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"],
      postLogoutUris: ["http://localhost/", "http://127.0.0.1/"],
    });
    expect(plan.steps.map((s) => [s.action, s.path])).toEqual(guide("nextjs")!.steps.map((s) => [s.action, s.path]));
    expect(plan.nextSteps).toContain("Start it with `npm run dev`, and open http://localhost:3000.");
  });

  it("creates the new files, edits the starter's and replaces one of yours only when agreed", () => {
    const dir = tempProject({ ...NEXT, "app/layout.tsx": starter("nextjs", "app/layout.tsx") });
    const plan = scaffoldPlan(detectProject(dir), { api: false });

    expect(overwrites(dir, plan.steps)).toEqual(["app/page.tsx"]);
    const first = writeSteps(dir, plan.steps, { overwrite: false });
    expect(first.written).toEqual(["lib/pontive.ts", "app/api/auth/[...pontive]/route.ts", "proxy.ts", "app/layout.tsx"]);
    expect(first.skipped).toEqual([expect.objectContaining({ path: "app/page.tsx", reason: "would overwrite your file", content: expect.any(String) })]);
    expect(readFileSync(join(dir, "app/page.tsx"), "utf8")).toBe(NEXT["app/page.tsx"]);

    const nextjs = guide("nextjs")!;
    expect(readFileSync(join(dir, "lib/pontive.ts"), "utf8")).toBe(nextjs.steps[0].content);
    expect(readFileSync(join(dir, "app/layout.tsx"), "utf8")).toBe(applyEdits(starter("nextjs", "app/layout.tsx"), nextjs.steps[3].edits!));

    // Again, agreeing: the page is replaced, and what is done already stays as it is.
    const second = writeSteps(dir, plan.steps, { overwrite: true });
    expect(second.written).toEqual(["app/page.tsx"]);
    expect(second.unchanged).toEqual(["lib/pontive.ts", "app/api/auth/[...pontive]/route.ts", "proxy.ts", "app/layout.tsx"]);
    expect(readFileSync(join(dir, "app/page.tsx"), "utf8")).toBe(nextjs.steps[4].content);
  });

  it("moves Next.js's files under src/, and leaves proxy.ts to a middleware that is there", () => {
    const dir = tempProject({ "package.json": NEXT["package.json"], "src/app/page.tsx": "", "src/middleware.ts": "export function middleware() {}\n" });
    const plan = scaffoldPlan(detectProject(dir), { api: false });
    expect(plan.steps.map((s) => s.path)).toEqual(["src/lib/pontive.ts", "src/app/api/auth/[...pontive]/route.ts", "src/proxy.ts", "src/app/layout.tsx", "src/app/page.tsx"]);

    const result = writeSteps(dir, plan.steps, { overwrite: false });
    expect(existsSync(join(dir, "src/proxy.ts"))).toBe(false);
    expect(result.skipped).toContainEqual(expect.objectContaining({ path: "src/proxy.ts", reason: "src/middleware.ts exists", manual: expect.stringContaining("pontive.middleware(request)") }));
  });

  it("says what to do by hand where the guide's change doesn't fit, or its file isn't there", () => {
    const dir = tempProject({ ...NEXT, "app/layout.tsx": "export default function RootLayout() { return null; }\n" });
    const result = writeSteps(dir, scaffoldPlan(detectProject(dir), { api: false }).steps, { overwrite: false });
    expect(result.skipped).toContainEqual(expect.objectContaining({ path: "app/layout.tsx", reason: "differs from the starter", edits: guide("nextjs")!.steps[3].edits }));
    expect(readFileSync(join(dir, "app/layout.tsx"), "utf8")).toContain("return null");

    const bare = tempProject({ "package.json": { dependencies: { react: "19", vite: "7" } } });
    const react = writeSteps(bare, scaffoldPlan(detectProject(bare), { api: false }).steps, { overwrite: false });
    expect(react.skipped.map((s) => [s.path, s.reason])).toEqual([
      ["vite.config.ts", "missing"],
      ["src/main.tsx", "missing"],
    ]);
    expect(react.written).toEqual(["src/App.tsx"]);
  });

  it("never touches a file of yours that a step creates, and reports it", () => {
    const dir = tempProject({ "package.json": { dependencies: { express: "5" } }, "server.js": "// mine\n" });
    const result = writeSteps(dir, scaffoldPlan(detectProject(dir), { api: false }).steps, { overwrite: true });
    expect(result.skipped).toEqual([expect.objectContaining({ path: "server.js", reason: "exists" })]);
    expect(readFileSync(join(dir, "server.js"), "utf8")).toBe("// mine\n");
  });

  it("--sign-in picks the framework's guide that way, for the same app, and refuses a way it has no guide for", () => {
    const plan = scaffoldPlan(detectProject(tempProject(NEXT)), { api: false, signIn: "embedded" });
    expect(plan.guide.id).toBe("nextjs-embedded");
    expect(plan.app).toEqual(scaffoldPlan(detectProject(tempProject(NEXT)), { api: false }).app);
    expect(plan.steps.map((s) => s.path)).toContain("app/login/page.tsx");
    expect(scaffoldPlan(detectProject(tempProject(NEXT)), { api: false, signIn: "hosted" }).guide.id).toBe("nextjs");

    const withApi = scaffoldPlan(detectProject(tempProject(NEXT)), { api: false, signIn: "embedded", callsApi: "express" });
    expect(withApi.guide.env.variables).toContain("PONTIVE_API_IDENTIFIER");
  });

  it("plans React's spa app on loopback", () => {
    const plan = scaffoldPlan(detectProject(tempProject({ "package.json": { dependencies: { react: "19", vite: "7" } } })), { api: false });
    expect(plan.packages).toEqual(["@pontive/react", "@pontive/pontkit-loader"]);
    expect(plan.app).toMatchObject({ type: "spa", redirectUris: ["http://localhost/", "http://127.0.0.1/"] });
  });

  it("plans Vue's: its packages, a spa app, and its files", () => {
    const plan = scaffoldPlan(detectProject(tempProject({ "package.json": { dependencies: { vue: "3" }, devDependencies: { vite: "8" } } })), { api: false });
    expect(plan.packages).toEqual(["@pontive/vue", "@pontive/pontkit-loader"]);
    expect(plan.app).toMatchObject({ type: "spa", redirectUris: ["http://localhost/", "http://127.0.0.1/"] });
    expect(plan.steps.map((s) => s.path)).toEqual(["vite.config.ts", "src/main.ts", "src/App.vue", "src/router/index.ts", "src/views/HomeView.vue"]);
  });

  it("plans Nuxt's, TanStack Start's and React Router's: their package, a web app on /api/auth/callback, and their files", () => {
    const nuxt = scaffoldPlan(detectProject(tempProject({ "package.json": { dependencies: { nuxt: "4", vue: "3" } } })), { api: false });
    expect(nuxt.packages).toEqual(["@pontive/nuxt"]);
    expect(nuxt.app).toMatchObject({ type: "web", redirectUris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] });
    expect(nuxt.steps.map((s) => s.path)).toEqual(guide("nuxt")!.steps.map((s) => s.path));

    const start = scaffoldPlan(detectProject(tempProject({ "package.json": { dependencies: { "@tanstack/react-start": "1", react: "19" }, devDependencies: { vite: "8" } } })), { api: false });
    expect(start.packages).toEqual(["@pontive/tanstack-start"]);
    expect(start.app).toMatchObject({ type: "web", redirectUris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] });
    expect(start.steps.map((s) => s.path)).toEqual(["src/start.ts", "src/routes/__root.tsx", "src/routes/index.tsx"]);

    const router = scaffoldPlan(detectProject(tempProject({ "package.json": { dependencies: { "react-router": "8", react: "19" }, devDependencies: { "@react-router/dev": "8", vite: "8" } } })), { api: false });
    expect(router.packages).toEqual(["@pontive/react-router"]);
    expect(router.app).toMatchObject({ type: "web", redirectUris: ["http://localhost/api/auth/callback", "http://127.0.0.1/api/auth/callback"] });
    expect(router.steps.map((s) => s.path)).toEqual(["app/root.tsx", "app/routes.ts", "app/routes/auth.ts", "app/routes/home.tsx"]);
  });

  it("takes a Python guide's packages off its pip line, and says how to install without a virtual environment", () => {
    expect(guidePackages(guide("fastapi")!)).toEqual(["fastapi[standard]", "pontive[fastapi]", "python-dotenv"]);
    expect(guidePackages(guide("go-api")!)).toEqual(["github.com/pontivehq/pontive-go/resourceserver"]);

    const plan = scaffoldPlan(detectProject(tempProject({ "requirements.txt": "fastapi\n" })), { api: false });
    expect(plan.nextSteps[0]).toBe(`Install in your virtual environment: ${guide("fastapi")!.install.join(" && ")}`);
    const inVenv = scaffoldPlan(detectProject(tempProject({ "requirements.txt": "fastapi\n", ".venv/bin/python": "" })), { api: false });
    expect(inVenv.nextSteps[0]).toMatch(/^Start it with/);
  });

  it("plans an API guide with no app, and an app calling an API with the guide's calls-API steps", () => {
    const dir = tempProject({ "go.mod": "module example.com/notes-api\n" });
    const api = scaffoldPlan(detectProject(dir), { api: true });
    expect(api.guide.id).toBe("go-api");
    expect(api.app).toBeUndefined();
    expect(api.pairStep).toContain("npx pontive@latest init --calls-api go --instance ../");

    const app = scaffoldPlan(detectProject(tempProject({ "requirements.txt": "flask\n" })), { api: false, callsApi: "fastapi" });
    expect(app.guide.steps.map((s) => s.content)).toEqual(guide("flask", { callsApi: true })!.steps.map((s) => s.content));
    expect(app.guide.env.variables).toContain("API_URL");
    expect(app.apiGuide?.id).toBe("fastapi-api");
    expect(app.pairStep).toContain("npx pontive@latest init --framework fastapi --api --instance ../");
  });

  it("puts a Django guide's steps in the project's own settings package", () => {
    const manage = "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')\n";
    const settings = starter("django", "mysite/settings.py").replace("'mysite.urls'", "'config.urls'");
    const dir = tempProject({ "manage.py": manage, "config/settings.py": settings, "config/urls.py": starter("django", "mysite/urls.py") });
    const plan = scaffoldPlan(detectProject(dir), { api: false });
    expect(plan.steps.map((s) => s.path)).toEqual(guide("django")!.steps.map((s) => s.path.replace(/^mysite\//, "config/")));

    const result = writeSteps(dir, plan.steps, { overwrite: false });
    expect(result.skipped).toEqual([]);
    expect(existsSync(join(dir, "mysite"))).toBe(false);
    expect(readFileSync(join(dir, "config/settings.py"), "utf8")).toContain("LOGIN_URL = '/api/auth/login'\n\nROOT_URLCONF = 'config.urls'");

    // The guide's own scaffold (mysite) is left as the guide has it.
    const own = scaffoldPlan(detectProject(tempProject({ "manage.py": manage.replace("config", "mysite") })), { api: true });
    expect(own.steps).toEqual(guide("django-api")!.steps);
  });

  it("refuses a framework with no API guide, and a project whose framework it can't tell", () => {
    expect(() => scaffoldPlan(detectProject(tempProject({ "package.json": { dependencies: { next: "16" } } })), { api: true })).toThrow(/no API guide for nextjs/);
    expect(() => scaffoldPlan(detectProject(tempProject({ ".venv/pyvenv.cfg": "" })), { api: false })).toThrow(/Pass --framework: fastapi, flask, django/);
  });
});

describe("where to sign in when the home page was kept", () => {
  /** The link after a run that skipped the given files and wrote the rest. */
  function link(framework: string, choice: { signIn?: "hosted" | "embedded" }, skippedPaths: string[]): string | undefined {
    const project = { ...detectProject(tempProject({ "package.json": { dependencies: {} } })), framework } as Parameters<typeof scaffoldPlan>[0];
    const plan = scaffoldPlan(project, { api: false, ...choice });
    const skipped = skippedPaths.map((path) => {
      const step = plan.steps.find((s) => s.path === path);
      if (!step) throw new Error(`${plan.guide.id} has no ${path}`);
      return { path, reason: "", manual: "", content: step.content, edits: step.edits };
    });
    return signInUrl(plan, skipped);
  }

  it("is the sign-in route, or the app's own sign-in page, at the guide's address", () => {
    expect(link("nextjs", {}, ["app/page.tsx"])).toBe("http://localhost:3000/api/auth/login");
    expect(link("nextjs", { signIn: "embedded" }, ["app/page.tsx"])).toBe("http://localhost:3000/login");
    expect(link("nuxt", {}, ["app/app.vue"])).toBe("http://localhost:3000/api/auth/login");
    expect(link("tanstack-start", {}, ["src/routes/index.tsx"])).toBe("http://localhost:3000/api/auth/login");
    expect(link("react-router", {}, ["app/routes/home.tsx"])).toBe("http://localhost:5173/api/auth/login");
  });

  it("holds for a Next.js app that kept its layout and its middleware too", () => {
    expect(link("nextjs", {}, ["app/layout.tsx", "proxy.ts", "app/page.tsx"])).toBe("http://localhost:3000/api/auth/login");
  });

  it("is nothing when the guide's home page, which links to it, was written", () => {
    expect(link("nextjs", {}, [])).toBeUndefined();
    expect(link("nextjs", {}, ["app/layout.tsx"])).toBeUndefined();
  });

  it("is nothing when a skipped file is what would serve it", () => {
    expect(link("nextjs", {}, ["app/api/auth/[...pontive]/route.ts", "app/page.tsx"])).toBeUndefined();
    expect(link("nextjs", { signIn: "embedded" }, ["app/layout.tsx", "app/page.tsx"])).toBeUndefined();
    expect(link("react", {}, ["src/App.tsx"])).toBeUndefined();
    expect(link("nuxt", { signIn: "embedded" }, ["app/app.vue"])).toBeUndefined();
    expect(link("express", {}, ["server.js"])).toBeUndefined();
  });
});
