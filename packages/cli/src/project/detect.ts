import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { guides } from "@pontive/quickstarts";
import { CliError } from "../errors";
import { ENV_FILE } from "./files";

/**
 * What kind of project init is in, and which of @pontive/quickstarts' guides
 * it takes (pontive-spec 61 D11): a sign-in guide's id is the framework.
 */

/** The languages init sets projects up in. */
const SCAFFOLDED_LANGUAGES: readonly string[] = ["typescript", "javascript", "python", "go"];

/**
 * Whether init can set up a project from this guide: one in a language it
 * knows. A guide in another, iOS's in Swift, is done in its IDE (Xcode), as
 * the dashboard's quick start shows it (pontive-spec 64 D9).
 */
export function isScaffolded(guide: { language: string }): boolean {
  return SCAFFOLDED_LANGUAGES.includes(guide.language);
}

const scaffolded = guides.filter(isScaffolded);

/**
 * Every framework init scaffolds: its own sign-in guide's id, in the quick
 * start's order. A framework's guide for its other way to sign in
 * (`nextjs-embedded`) is chosen with --sign-in, not named as a framework.
 */
export const FRAMEWORKS: readonly string[] = scaffolded
  .filter((g) => g.job === "sign-in" && (g.framework ?? g.id) === g.id)
  .map((g) => g.id);

/** The frameworks with an API guide: `express` for `express-api`. */
export const API_FRAMEWORKS: readonly string[] = scaffolded.filter((g) => g.job === "api").map((g) => g.id.replace(/-api$/, ""));

export type Language = "javascript" | "python" | "go";
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun" | "pip" | "uv" | "poetry" | "go";

export interface PackageJson {
  name?: string;
  type?: string;
  packageManager?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface Project {
  cwd: string;
  language: Language;
  /** The framework: a sign-in guide's id. Undefined when the project does not say which. */
  framework?: string;
  packageManager: PackageManager;
  packageJson: PackageJson;
  /** The project's own name: package.json's, pyproject.toml's or the Go module's last part. */
  name?: string;
  /** Next.js: the app lives under src/. */
  srcDir: boolean;
  /** Next.js only: its major version, when known. */
  nextMajor?: number;
  /** Python: the virtual environment's interpreter, which installs into it. */
  python?: string;
  /** Django: the package holding the settings, as manage.py names it (`config` for `config.settings`). */
  djangoPackage?: string;
}

/**
 * The env file a framework loads, where the keys go: its sign-in guide's,
 * `.env.local` but for Nuxt, which loads `.env` only.
 */
export function envFileOf(framework: string | undefined): string {
  return (framework && guides.find((g) => g.id === framework)?.env.file) || ENV_FILE;
}

/** The env file of the project in `dir`: `.env.local` when it is no project init knows. */
export function envFileIn(dir: string, env: Record<string, string | undefined> = {}): string {
  try {
    return envFileOf(detectProject(dir, undefined, env).framework);
  } catch {
    return ENV_FILE;
  }
}

/** A guide's language, as init groups projects. */
export function languageOf(framework: string): Language {
  const language = guides.find((g) => g.id === framework)?.language;
  return language === "python" || language === "go" ? language : "javascript";
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function hasDependency(pkg: PackageJson, name: string): boolean {
  return Boolean(pkg.dependencies?.[name] ?? pkg.devDependencies?.[name]);
}

const LOCKFILES: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
];

/**
 * The project's package manager: its lockfile, here or in a parent (a
 * workspace's root), then `packageManager` in package.json, then npm.
 */
export function detectPackageManager(cwd: string, pkg: PackageJson): PackageManager {
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const [file, pm] of LOCKFILES) {
      if (existsSync(join(dir, file))) return pm;
    }
    if (dirname(dir) === dir) break;
  }

  const declared = pkg.packageManager?.split("@")[0];
  if (declared === "pnpm" || declared === "yarn" || declared === "bun" || declared === "npm") return declared;

  return "npm";
}

/**
 * A JavaScript project's framework. A package.json with no dependencies at all
 * is the Express guide's own start (`npm init -y`); anything else unknown is
 * left for --framework.
 */
export function detectFramework(pkg: PackageJson): string | undefined {
  if (hasDependency(pkg, "next")) return "nextjs";
  // Before React and Vue: a Nuxt app depends on vue, a TanStack Start app and a
  // React Router app in framework mode on react and vite. React Router as an
  // SPA's router alone (no @react-router/dev) is the React guide's.
  if (hasDependency(pkg, "nuxt")) return "nuxt";
  if (hasDependency(pkg, "@tanstack/react-start")) return "tanstack-start";
  if (hasDependency(pkg, "@react-router/dev")) return "react-router";
  if (hasDependency(pkg, "vite") && hasDependency(pkg, "react")) return "react";
  if (hasDependency(pkg, "vite") && hasDependency(pkg, "vue")) return "vue";
  if (hasDependency(pkg, "express")) return "express";
  if (Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).length === 0) return "express";

  return undefined;
}

function nextMajor(cwd: string, pkg: PackageJson): number | undefined {
  const installed = readJson<{ version?: string }>(join(cwd, "node_modules", "next", "package.json"))?.version;
  const declared = pkg.dependencies?.next ?? pkg.devDependencies?.next;
  const match = /(\d+)/.exec(installed ?? declared ?? "");

  return match ? Number(match[1]) : undefined;
}

/** The files and folders that make a directory a Python project; the guides start from a bare virtual environment. */
const PYTHON_MARKERS = ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile", "manage.py", ".venv", "venv"];
const PYTHON_DEPENDENCY_FILES = ["pyproject.toml", "requirements.txt", "Pipfile", "setup.py", "setup.cfg"];
const PYTHON_FRAMEWORKS = ["django", "fastapi", "flask"];
const VENVS = [".venv", "venv"];

/** The virtual environment's interpreter: the project's .venv or venv, else the active one. */
function venvPython(cwd: string, env: Record<string, string | undefined>): string | undefined {
  const roots = [...VENVS.map((v) => join(cwd, v)), ...(env.VIRTUAL_ENV ? [env.VIRTUAL_ENV] : [])];
  for (const root of roots) {
    for (const python of [join(root, "bin", "python"), join(root, "Scripts", "python.exe")]) {
      if (existsSync(python)) return python;
    }
  }

  return undefined;
}

/** Whether the project's virtual environment has the package installed: a site-packages folder of that name. */
function installedInVenv(cwd: string, name: string): boolean {
  for (const venv of VENVS) {
    if (isDir(join(cwd, venv, "Lib", "site-packages", name))) return true;
    const lib = join(cwd, venv, "lib");
    if (!isDir(lib)) continue;
    for (const python of readdirSync(lib)) {
      if (isDir(join(lib, python, "site-packages", name))) return true;
    }
  }

  return false;
}

/** Django, FastAPI or Flask: manage.py, then the dependency files, then what the virtual environment has. */
function pythonFramework(cwd: string): string | undefined {
  if (existsSync(join(cwd, "manage.py"))) return "django";

  const declared = PYTHON_DEPENDENCY_FILES.map((f) => readText(join(cwd, f)) ?? "").join("\n").toLowerCase();
  const named = PYTHON_FRAMEWORKS.find((f) => new RegExp(`(^|[^a-z0-9_-])${f}([^a-z0-9_-]|$)`, "m").test(declared));

  return named ?? PYTHON_FRAMEWORKS.find((f) => installedInVenv(cwd, f));
}

/**
 * The package a Django project's settings are in, from manage.py's
 * `DJANGO_SETTINGS_MODULE`: `config` for `config.settings`, and for a settings
 * package (`config.settings.dev`) too.
 */
export function djangoPackageOf(managePy: string | undefined): string | undefined {
  return /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([A-Za-z_][\w.]*?)\.settings(?:\.[\w.]+)?["']/.exec(managePy ?? "")?.[1];
}

function pythonProject(cwd: string, env: Record<string, string | undefined>, framework?: string): Project {
  const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(readText(join(cwd, "pyproject.toml")) ?? "")?.[1];
  const packageManager: PackageManager = existsSync(join(cwd, "uv.lock")) ? "uv" : existsSync(join(cwd, "poetry.lock")) ? "poetry" : "pip";
  const python = venvPython(cwd, env);
  const fw = framework ?? pythonFramework(cwd);
  const djangoPackage = fw === "django" ? djangoPackageOf(readText(join(cwd, "manage.py"))) : undefined;

  return {
    cwd,
    language: "python",
    ...(fw ? { framework: fw } : {}),
    packageManager,
    packageJson: {},
    ...(name ? { name } : {}),
    srcDir: false,
    ...(python ? { python } : {}),
    ...(djangoPackage ? { djangoPackage } : {}),
  };
}

function goProject(cwd: string): Project {
  const module = /^\s*module\s+(\S+)/m.exec(readText(join(cwd, "go.mod")) ?? "")?.[1];
  // github.com/acme/notes/v2 is the notes module.
  const name = module?.split("/").filter((part) => !/^v\d+$/.test(part)).pop();

  return { cwd, language: "go", framework: "go", packageManager: "go", packageJson: {}, ...(name ? { name } : {}), srcDir: false };
}

function javascriptProject(cwd: string, pkg: PackageJson, framework?: string): Project {
  const fw = framework ?? detectFramework(pkg);
  const srcDir = fw === "nextjs" && (isDir(join(cwd, "src", "app")) || (isDir(join(cwd, "src")) && !isDir(join(cwd, "app"))));

  return {
    cwd,
    language: "javascript",
    ...(fw ? { framework: fw } : {}),
    packageManager: detectPackageManager(cwd, pkg),
    packageJson: pkg,
    ...(pkg.name ? { name: pkg.name } : {}),
    srcDir,
    ...(fw === "nextjs" ? { nextMajor: nextMajor(cwd, pkg) } : {}),
  };
}

/**
 * The project in `cwd`: its language from package.json, go.mod or a Python
 * project's files, its framework from them or from `framework` (a sign-in
 * guide's id, which also fixes the language).
 */
export function detectProject(cwd: string, framework?: string, env: Record<string, string | undefined> = {}): Project {
  const language = framework ? languageOf(framework) : undefined;
  if (language === "python") return pythonProject(cwd, env, framework);
  if (language === "go") {
    if (!existsSync(join(cwd, "go.mod"))) {
      throw new CliError("no_project", `No go.mod in ${cwd}. Make the module first (go mod init), then run pontive init in it.`);
    }
    return goProject(cwd);
  }

  const pkg = readJson<PackageJson>(join(cwd, "package.json"));
  if (pkg) return javascriptProject(cwd, pkg, framework);
  if (language === "javascript") {
    throw new CliError("no_project", `No package.json in ${cwd}. Make the project first, then run pontive init in it.`);
  }

  if (existsSync(join(cwd, "go.mod"))) return goProject(cwd);
  if (PYTHON_MARKERS.some((m) => existsSync(join(cwd, m)))) return pythonProject(cwd, env);

  throw new CliError(
    "no_project",
    `No package.json, go.mod or Python project in ${cwd}. Run pontive init in your app's directory, or pass --framework.`,
  );
}

/** How to install packages with the project's own installer; undefined when there is none to trust (pip outside a virtual environment). */
export function installCommand(project: Pick<Project, "packageManager" | "python">, packages: string[]): [string, string[]] | undefined {
  switch (project.packageManager) {
    case "npm":
      return ["npm", ["install", ...packages]];
    case "go":
      return ["go", ["get", ...packages]];
    case "pip":
      return project.python ? [project.python, ["-m", "pip", "install", ...packages]] : undefined;
    default:
      return [project.packageManager, ["add", ...packages]];
  }
}

export function isInstalled(project: Project, name: string): boolean {
  return project.language === "javascript" && hasDependency(project.packageJson, name);
}

/**
 * A project name Pontive accepts (a standard name: starts with a letter or a
 * digit, at most 100 characters), from the project's own name or its directory.
 */
export function projectName(project: Pick<Project, "name" | "cwd">): string {
  const raw = (project.name ?? basename(project.cwd)).replace(/^@[^/]+\//, "");
  const words = raw
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1));
  const name = words.join(" ").slice(0, 100).trim();

  return name === "" ? "Untitled app" : name;
}
