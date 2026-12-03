import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CliError } from "../errors";

export const FRAMEWORKS = ["nextjs", "vite-react", "express", "node", "python", "go"] as const;
export type Framework = (typeof FRAMEWORKS)[number];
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
  framework: Framework;
  packageManager: PackageManager;
  packageJson: PackageJson;
  /** A tsconfig.json at the project root. */
  typescript: boolean;
  /** `"type": "module"`. */
  esm: boolean;
  /** Next.js and Vite: the app lives under src/. */
  srcDir: boolean;
  /** Next.js only: its major version, when known. */
  nextMajor?: number;
}

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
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

export function detectFramework(pkg: PackageJson): Framework {
  if (hasDependency(pkg, "next")) return "nextjs";
  if (hasDependency(pkg, "vite") && hasDependency(pkg, "react")) return "vite-react";
  if (hasDependency(pkg, "express")) return "express";

  return "node";
}

function nextMajor(cwd: string, pkg: PackageJson): number | undefined {
  const installed = readJson<{ version?: string }>(join(cwd, "node_modules", "next", "package.json"))?.version;
  const declared = pkg.dependencies?.next ?? pkg.devDependencies?.next;
  const match = /(\d+)/.exec(installed ?? declared ?? "");

  return match ? Number(match[1]) : undefined;
}

/** The files that make a directory a Python project. */
const PYTHON_FILES = ["pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile"];

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

/** Python or Go, from the project's own files, when there is no package.json to go by. */
function detectLanguage(cwd: string): "python" | "go" | undefined {
  if (existsSync(join(cwd, "go.mod"))) return "go";
  if (PYTHON_FILES.some((f) => existsSync(join(cwd, f)))) return "python";

  return undefined;
}

/**
 * A Python or Go project, which init gives an instance and nothing else: the
 * SDK is pip's or Go's to install, and the app loads .env.local itself. The
 * name comes from pyproject.toml or go.mod, for the instance's name.
 */
function serverProject(cwd: string, language: "python" | "go"): Project {
  let name: string | undefined;
  let packageManager: PackageManager;
  if (language === "go") {
    const module = /^\s*module\s+(\S+)/m.exec(readText(join(cwd, "go.mod")) ?? "")?.[1];
    // github.com/acme/notes/v2 is the notes module.
    name = module?.split("/").filter((part) => !/^v\d+$/.test(part)).pop();
    packageManager = "go";
  } else {
    name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(readText(join(cwd, "pyproject.toml")) ?? "")?.[1];
    packageManager = existsSync(join(cwd, "uv.lock")) ? "uv" : existsSync(join(cwd, "poetry.lock")) ? "poetry" : "pip";
  }

  return {
    cwd,
    framework: language,
    packageManager,
    packageJson: name ? { name } : {},
    typescript: false,
    esm: false,
    srcDir: false,
  };
}

export function detectProject(cwd: string, framework?: Framework): Project {
  if (framework === "python" || framework === "go") return serverProject(cwd, framework);

  const pkg = readJson<PackageJson>(join(cwd, "package.json"));
  if (!pkg) {
    const language = framework ? undefined : detectLanguage(cwd);
    if (language) return serverProject(cwd, language);
    throw new CliError(
      "no_package_json",
      `No package.json in ${cwd}, and no pyproject.toml, requirements.txt or go.mod. Run pontive init in your app's directory, or pass --framework.`,
    );
  }

  const fw = framework ?? detectFramework(pkg);
  const srcDir =
    fw === "nextjs"
      ? isDir(join(cwd, "src", "app")) || (isDir(join(cwd, "src")) && !isDir(join(cwd, "app")))
      : isDir(join(cwd, "src"));

  return {
    cwd,
    framework: fw,
    packageManager: detectPackageManager(cwd, pkg),
    packageJson: pkg,
    typescript: existsSync(join(cwd, "tsconfig.json")),
    esm: pkg.type === "module",
    srcDir,
    ...(fw === "nextjs" ? { nextMajor: nextMajor(cwd, pkg) } : {}),
  };
}

export function installCommand(pm: PackageManager, packages: string[]): [string, string[]] {
  switch (pm) {
    case "npm":
    case "pip":
      return [pm, ["install", ...packages]];
    case "go":
      return ["go", ["get", ...packages]];
    default:
      return [pm, ["add", ...packages]];
  }
}

export function isInstalled(project: Project, name: string): boolean {
  return hasDependency(project.packageJson, name);
}

/**
 * A project name Pontive accepts (a standard name: starts with a letter or a
 * digit, at most 100 characters), from package.json or the directory.
 */
export function projectName(project: Project): string {
  const raw = (project.packageJson.name ?? basename(project.cwd)).replace(/^@[^/]+\//, "");
  const words = raw
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1));
  const name = words.join(" ").slice(0, 100).trim();

  return name === "" ? "Untitled app" : name;
}
