import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { applyEdits, guide as findGuide, signInGuide, signInWays, type Guide, type GuideEdit, type GuideSignIn, type GuideStep } from "@pontive/quickstarts";
import type { AppType } from "../api";
import { CliError } from "../errors";
import { API_FRAMEWORKS, FRAMEWORKS, installCommand, languageOf, type Language, type Project } from "./detect";

/**
 * What `pontive init` writes: a guide of @pontive/quickstarts, the files the
 * dashboard and the docs show, byte for byte (pontive-spec 61 D4, D11). A
 * new file is created; a file the framework's starter made is edited where
 * the guide's changes still fit it, and replaced only with the developer's
 * yes; a file of theirs is never changed otherwise, but reported with what
 * the guide does to it.
 */

/** A guide's step as init plans it: the guide's own, its path moved under src/ for a Next.js app there. */
export interface PlannedStep extends GuideStep {
  /** Not written when any of these exists, the step's job being theirs already. */
  unlessExists?: string[];
  /** What to do by hand when one of `unlessExists` is there. */
  instead?: string;
}

export interface ScaffoldPlan {
  /** The guide, as it reads for the answers given (an app calling an API has its `callsApi` applied). */
  guide: Guide;
  /** The API guide: the API itself, or the one the app calls. */
  apiGuide?: Guide;
  /** The packages the guide installs. */
  packages: string[];
  /** Sign-in guides: the Pontive app it needs, its redirects on loopback without a port (a sandbox instance matches any). */
  app?: { type: AppType; redirectUris: string[]; postLogoutUris: string[] };
  steps: PlannedStep[];
  /** What is left for the developer, one line each. */
  nextSteps: string[];
  /** Setting up the other half, the app or its API, in its own folder: left out when it is the folder whose instance this one joins. */
  pairStep?: string;
}

export interface GuideChoice {
  /** The API guide (job 2) rather than the sign-in guide. */
  api: boolean;
  /** The app calls an API of yours, made with this framework. */
  callsApi?: string;
  /**
   * Where the sign-in screen is (pontive-spec 61 §7.3): Pontive's hosted page,
   * or the widgets on the app's own pages. Default: the framework's own guide's.
   */
  signIn?: GuideSignIn;
}

/** Where an app reads its API's address: `API_URL`, or Nuxt's runtime config, `NUXT_API_URL`. */
export const API_URL_VARIABLES: readonly string[] = ["API_URL", "NUXT_API_URL"];

/** The variable `guide` reads its API's address from. */
export function apiUrlVariable(guide: Guide): string | undefined {
  return API_URL_VARIABLES.find((name) => (guide.env.variables as readonly string[]).includes(name));
}

function frameworksOf(language: Language): string[] {
  return FRAMEWORKS.filter((f) => languageOf(f) === language);
}

/** The guides for the project and the answers given. */
export function guidesFor(project: Project, choice: GuideChoice): { guide: Guide; apiGuide?: Guide } {
  const framework = project.framework;
  if (!framework) {
    throw new CliError("framework_unknown", `This project doesn't say which framework it uses. Pass --framework: ${frameworksOf(project.language).join(", ")}.`);
  }

  if (choice.api) {
    const apiGuide = findGuide(`${framework}-api`);
    if (!apiGuide) throw new CliError("invalid_arguments", `There is no API guide for ${framework}. API guides: ${API_FRAMEWORKS.join(", ")}.`);
    return { guide: apiGuide, apiGuide };
  }

  const callsApi = choice.callsApi !== undefined;
  const guide = choice.signIn ? signInGuide(framework, choice.signIn, { callsApi }) : findGuide(framework, { callsApi });
  if (choice.signIn && !guide && findGuide(framework)) {
    throw new CliError("invalid_arguments", `${findGuide(framework)!.name} signs in ${signInWays(framework).join(" or ")} only: leave out --sign-in, or pass --sign-in ${signInWays(framework)[0]}.`);
  }
  if (guide && !FRAMEWORKS.includes(guide.framework ?? guide.id)) {
    throw new CliError("invalid_arguments", `init can't set up a ${guide.name} project: follow its quick start in the dashboard.`);
  }
  if (!guide) throw new CliError("invalid_arguments", `--framework must be one of ${FRAMEWORKS.join(", ")}.`);
  const apiGuide = choice.callsApi === undefined ? undefined : findGuide(`${choice.callsApi}-api`);

  return apiGuide ? { guide, apiGuide } : { guide };
}

const INSTALLERS: ReadonlyArray<readonly [string, string]> = [
  ["npm", "install"],
  ["pip", "install"],
  ["go", "get"],
];

/** The packages a guide's install commands add, quotes taken off: `"pontive[fastapi]"` is pontive[fastapi]. */
export function guidePackages(guide: Guide): string[] {
  const packages: string[] = [];
  for (const line of guide.install) {
    const words = [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    if (!INSTALLERS.some(([command, verb]) => words[0] === command && words[1] === verb)) continue;
    packages.push(...words.slice(2).filter((w) => !w.startsWith("-")));
  }

  return packages;
}

function loopback(paths: string[]): string[] {
  return paths.flatMap((p) => [`http://localhost${p}`, `http://127.0.0.1${p}`]);
}

function quoted(commands: string[]): string {
  return commands.map((c) => `\`${c}\``).join(" then ");
}

/** The package a Django guide's scaffold makes (`mysite`, from `django-admin startproject mysite .`). */
export function guidePackage(guide: Guide): string | undefined {
  return guide.scaffold.commands.map((c) => /\bstartproject\s+([A-Za-z_]\w*)/.exec(c)?.[1]).find(Boolean);
}

/**
 * A Django guide's step for a project whose settings are in another package
 * than the guide's scaffold makes: `mysite/settings.py` becomes
 * `config/settings.py`, and `'mysite.urls'` `'config.urls'`.
 */
export function inPackage(step: GuideStep, from: string, to: string): GuideStep {
  const module = new RegExp(`(?<![\\w.])${from}(?=\\.)`, "g");
  const rename = (text: string) => text.replace(module, to);
  const path = step.path.startsWith(`${from}/`) ? `${to.replaceAll(".", "/")}/${step.path.slice(from.length + 1)}` : step.path;
  return {
    ...step,
    path,
    ...(step.content !== undefined ? { content: rename(step.content) } : {}),
    ...(step.edits ? { edits: step.edits.map((e) => ({ find: rename(e.find), replace: rename(e.replace) })) } : {}),
  };
}

export function scaffoldPlan(project: Project, choice: GuideChoice): ScaffoldPlan {
  const { guide, apiGuide } = guidesFor(project, choice);
  const nextjs = project.framework === "nextjs" && !choice.api;
  const here = basename(project.cwd);
  // A Django project of its own: the guide's steps in its settings package.
  const from = project.djangoPackage ? guidePackage(guide) : undefined;
  const to = project.djangoPackage;
  const guideSteps = from && to && from !== to ? guide.steps.map((step) => inPackage(step, from, to)) : guide.steps;

  const steps: PlannedStep[] = guideSteps.map((step) => {
    const path = nextjs && project.srcDir ? `src/${step.path}` : step.path;
    if (!(nextjs && step.path === "proxy.ts")) return { ...step, path };
    // Next.js runs one of proxy.ts and middleware.ts, never both.
    const dir = project.srcDir ? "src/" : "";
    return {
      ...step,
      path,
      unlessExists: [`${dir}middleware.ts`, `${dir}middleware.js`, `${dir}proxy.js`],
      instead: `Return pontive.middleware(request) from your ${dir}middleware or proxy file, importing pontive from "@/lib/pontive".`,
    };
  });

  const nextSteps: string[] = [];
  const packages = guidePackages(guide);
  if (project.language === "python" && !installCommand(project, packages)) {
    nextSteps.push(`Install in your virtual environment: ${guide.install.join(" && ")}`);
  }
  if (nextjs && project.nextMajor !== undefined && project.nextMajor < 16) {
    nextSteps.push(`Next.js ${project.nextMajor} runs middleware.ts, not proxy.ts: rename proxy.ts to middleware.ts and its proxy function to middleware, or upgrade Next.js.`);
  }
  nextSteps.push(`Start it with ${quoted(guide.run.commands)}, and open ${guide.run.url}.`);
  const pairStep =
    choice.api && apiGuide?.api
      ? `Your app calls ${apiGuide.api.route} with a token for PONTIVE_API_IDENTIFIER and the ${apiGuide.api.scope} scope. Set it up in its own folder with npx pontive@latest init --calls-api ${project.framework} --instance ../${here}`
      : apiGuide?.api && choice.callsApi
        ? `Set up your API in its own folder with npx pontive@latest init --framework ${choice.callsApi} --api --instance ../${here}; this app calls it on ${apiUrlVariable(guide) ?? "API_URL"}.`
        : undefined;

  return {
    guide,
    ...(apiGuide ? { apiGuide } : {}),
    packages,
    ...(guide.app && guide.app.type !== "native"
      ? { app: { type: guide.app.type, redirectUris: loopback(guide.app.redirectPaths), postLogoutUris: loopback(guide.app.postLogoutPaths) } }
      : {}),
    steps,
    nextSteps,
    ...(pairStep ? { pairStep } : {}),
  };
}

export interface SkippedStep {
  path: string;
  reason: string;
  /** What to do by hand, in one line. */
  manual: string;
  /** The guide's file, for a step that creates or replaces one. */
  content?: string;
  /** The guide's changes, for a step that edits one. */
  edits?: GuideEdit[];
}

export interface ScaffoldWrite {
  written: string[];
  /** Already as the guide has them. */
  unchanged: string[];
  skipped: SkippedStep[];
}

function read(cwd: string, path: string): string | undefined {
  try {
    return readFileSync(join(cwd, path), "utf8");
  } catch {
    return undefined;
  }
}

/** The files a replace step would overwrite: a file the guide replaces that is there and differs. */
export function overwrites(cwd: string, steps: PlannedStep[]): string[] {
  return steps
    .filter((s) => s.action === "replace")
    .filter((s) => {
      const current = read(cwd, s.path);
      return current !== undefined && current !== s.content;
    })
    .map((s) => s.path);
}

/** The edits are in the file already: every change's new text is there. */
function applied(current: string, edits: GuideEdit[]): boolean {
  return edits.every((e) => current.includes(e.replace));
}

/** What Next.js signs in without: the provider's layout, and the session refresh of a middleware file of the developer's own. */
const NEXTJS_OPTIONAL = /(^|\/)(app\/layout\.tsx|proxy\.ts)$/;

/**
 * Where to sign in when the developer kept their home page, which has no link
 * to it; undefined when they took the guide's, or when nothing serves the
 * address without the files that were skipped. A single-page app's sign-in is
 * in the file it kept, and so is the outlet a Nuxt app's own pages show in: a
 * file that would have linked to the address is a home page, any other is not.
 */
export function signInUrl(plan: Pick<ScaffoldPlan, "guide" | "steps">, skipped: SkippedStep[]): string | undefined {
  const { guide, steps } = plan;
  if (guide.app?.type !== "web") return undefined;

  const path = guide.signIn === "embedded" ? "/login" : "/api/auth/login";
  const replaces = new Set(steps.filter((s) => s.action === "replace").map((s) => s.path));
  const kept = skipped.filter((s) => replaces.has(s.path));
  if (kept.length === 0 || !kept.every((s) => s.content?.includes(path))) return undefined;

  const optional = (s: SkippedStep) => guide.id === "nextjs" && NEXTJS_OPTIONAL.test(s.path);
  if (!skipped.every((s) => replaces.has(s.path) || optional(s))) return undefined;

  return `${guide.run.url}${path}`;
}

/** Writes the plan's steps in order. `overwrite`: the developer agreed to the replace steps. */
export function writeSteps(cwd: string, steps: PlannedStep[], options: { overwrite: boolean }): ScaffoldWrite {
  const result: ScaffoldWrite = { written: [], unchanged: [], skipped: [] };
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), contents);
    result.written.push(path);
  };

  for (const step of steps) {
    const { path, title } = step;
    const current = read(cwd, path);
    const blocker = step.unlessExists?.find((p) => existsSync(join(cwd, p)));

    if (step.action === "edit") {
      const edits = step.edits ?? [];
      if (current === undefined) {
        result.skipped.push({ path, reason: "missing", manual: `${path}: ${title}. There is no ${path}, so make the change in the file that does its job.`, edits });
        continue;
      }
      if (applied(current, edits)) {
        result.unchanged.push(path);
        continue;
      }
      try {
        write(path, applyEdits(current, edits, path));
      } catch {
        result.skipped.push({ path, reason: "differs from the starter", manual: `${path}: ${title}, by hand: the file differs from the framework's starter the guide changes.`, edits });
      }
      continue;
    }

    const content = step.content ?? "";
    if (current === content) {
      result.unchanged.push(path);
    } else if (blocker) {
      result.skipped.push({ path, reason: `${blocker} exists`, manual: step.instead ?? `${path}: ${title}, in ${blocker}.`, content });
    } else if (current === undefined || (step.action === "replace" && options.overwrite)) {
      write(path, content);
    } else if (step.action === "replace") {
      result.skipped.push({ path, reason: "would overwrite your file", manual: `${path}: ${title}. Left as it is: run pontive init again and agree, or pass --yes, to replace it with the guide's.`, content });
    } else {
      result.skipped.push({ path, reason: "exists", manual: `${path}: ${title}. The file exists, so add the guide's code to it by hand.`, content });
    }
  }

  return result;
}
