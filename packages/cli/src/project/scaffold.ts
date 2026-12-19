import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AppType } from "../api";
import { installCommand, type Project } from "./detect";

/**
 * What `pontive init` writes for each framework, following pontkit's own docs
 * (docs/server-sessions.md, docs/auth-proxy.md). It only ever creates files;
 * a file that already exists is left alone and reported, with what to add to
 * it by hand.
 */

export interface ScaffoldFile {
  /** Relative to the project. */
  path: string;
  contents: string;
  /** Not written when any of these exists (e.g. a middleware.ts beside a proxy.ts). */
  unlessExists?: string[];
  /** What to do by hand when it is not written. */
  manual?: string;
}

export interface ScaffoldPlan {
  /** The pontkit packages to install. */
  packages: string[];
  /** The app Pontive creates for it (spec 47 §5.1). */
  appType: AppType;
  /** Sent on provisioning; omitted for the server's own loopback defaults. */
  redirectUris?: string[];
  files: ScaffoldFile[];
  /** What is left for the developer, one line each. */
  nextSteps: string[];
}

const HEADER = "Written by `pontive init`. The values come from .env.local, the PONTIVE_* variables.";

function nextjs(project: Project): ScaffoldPlan {
  const ts = project.typescript;
  const ext = ts ? "ts" : "js";
  const base = project.srcDir ? "src/" : "";
  const proxyFile = (project.nextMajor ?? 0) >= 16;
  const middlewareName = proxyFile ? "proxy" : "middleware";
  const middlewarePath = `${base}${middlewareName}.${ext}`;

  const lib = `import "server-only";
import { pontiveAuth } from "@pontive/nextjs/server";

// Written by \`pontive init\`. Configured from .env.local, the PONTIVE_*
// variables: PONTIVE_ISSUER, PONTIVE_CLIENT_ID, PONTIVE_CLIENT_SECRET and
// PONTIVE_SESSION_SECRET. Anything passed here wins over them.
export const pontive = pontiveAuth();
`;

  const route = `// Pontive's sign-in routes: /api/auth/login, /api/auth/callback, /api/auth/logout.
import { pontive } from "../../../../lib/pontive";

export const { GET, POST } = pontive.handlers;
`;

  const middleware = `${ts ? 'import type { NextRequest } from "next/server";\n' : ""}import { pontive } from "./lib/pontive";

// Keeps the Pontive session current before anything renders. Read it anywhere
// on the server with \`await pontive.auth()\`.
export function ${middlewareName}(req${ts ? ": NextRequest" : ""}) {
  return pontive.middleware(req);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
`;

  const otherMiddleware = ["middleware", "proxy"].flatMap((n) => [`${base}${n}.ts`, `${base}${n}.js`]);

  return {
    packages: ["@pontive/nextjs"],
    appType: "web",
    files: [
      { path: `${base}lib/pontive.${ext}`, contents: lib },
      { path: `${base}app/api/auth/[...pontive]/route.${ext}`, contents: route },
      {
        path: middlewarePath,
        contents: middleware,
        unlessExists: otherMiddleware,
        manual: `Your ${middlewareName} file already exists: return pontive.middleware(req) from it (import { pontive } from "./lib/pontive").`,
      },
    ],
    nextSteps: [
      `In ${base}app/layout, wrap {children} in <pontive.Provider>, inside <body>, importing pontive from "../lib/pontive". The layout stays as it is otherwise.`,
      "Sign in with a link or form to /api/auth/login; sign out with a form that POSTs to /api/auth/logout.",
      "Read the session on the server with await pontive.auth(), in a component inside <Suspense> (Cache Components).",
    ],
  };
}

function viteReact(project: Project): ScaffoldPlan {
  const ts = project.typescript;
  const base = project.srcDir ? "src/" : "";

  const provider = `${ts ? 'import type { ReactNode } from "react";\n' : ""}import { PontiveProvider } from "@pontive/react";

// ${HEADER}
// The browser reaches the auth server through the dev server's /__pontive
// proxy (pontive() in vite.config). Wrap the app: <PontiveProvider><App /></PontiveProvider>
export function PontiveProvider({ children }${ts ? ": { children: ReactNode }" : ""}) {
  return (
    <PontiveProvider domain="/__pontive" appId={import.meta.env.PONTIVE_CLIENT_ID}>
      {children}
    </PontiveProvider>
  );
}
`;

  return {
    packages: ["@pontive/react", "@pontive/pontkit-loader"],
    appType: "spa",
    redirectUris: ["http://localhost/", "http://127.0.0.1/"],
    files: [
      { path: `${base}pontive.${ts ? "tsx" : "jsx"}`, contents: provider },
    ],
    nextSteps: [
      'Add the plugin to vite.config: import { pontive } from "@pontive/pontkit-loader/vite"; plugins: [react(), pontive()]. In production, proxy /__pontive on your host.',
      `Wrap the app in <PontiveProvider> from ./${base}pontive in your entry file.`,
    ],
  };
}

/** Express's module: the configured `pontive`; the middleware is @pontive/server/express's. */
function expressModule(ts: boolean, esm: boolean): string {
  const t = (typed: string, plain = "") => (ts ? typed : plain);
  const imports = esm
    ? 'import { createServerAuth } from "@pontive/server";\n'
    : 'const { createServerAuth } = require("@pontive/server");\n';

  return `${imports}
// ${HEADER}
// Node 20.12 and later load .env.local here; earlier, start with
// node --env-file=.env.local.
try {
  ${t("(process as unknown as { loadEnvFile?: (path: string) => void })", "process")}.loadEnvFile?.(".env.local");
} catch {
  // No .env.local: the variables come from the environment.
}

// Configured from the PONTIVE_* variables; anything passed here wins over them.
${esm ? "export const pontive = createServerAuth();" : "const pontive = createServerAuth();\n\nmodule.exports = { pontive };"}
`;
}

/** Plain Node's module: the session, its routes and an http adapter. */
function nodeModule(ts: boolean, esm: boolean): string {
  const t = (typed: string, plain = "") => (ts ? typed : plain);
  const exp = esm ? "export " : "";

  const imports = esm
    ? `import { createServerAuth } from "@pontive/server";\n${t('import type { IncomingMessage, ServerResponse } from "node:http";\n')}`
    : `const { createServerAuth } = require("@pontive/server");\n`;

  const body = `${imports}
// ${HEADER}
// Node 20.12 and later load .env.local here; earlier, start with
// node --env-file=.env.local.
try {
  ${t("(process as unknown as { loadEnvFile?: (path: string) => void })", "process")}.loadEnvFile?.(".env.local");
} catch {
  // No .env.local: the variables come from the environment.
}

// Configured from the PONTIVE_* variables; anything passed here wins over them.
${exp}const pontive = createServerAuth();

function toRequest(req${t(": IncomingMessage")})${t(": Request")} {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, v);
  }
  return new Request(new URL(req.url ?? "/", \`http://\${req.headers.host ?? "localhost"}\`), { method: req.method, headers });
}

async function send(res${t(": ServerResponse")}, response${t(": Response")})${t(": Promise<void>")} {
  res.statusCode = response.status;
  response.headers.forEach((value, name) => {
    if (name !== "set-cookie") res.setHeader(name, value);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  res.end(Buffer.from(await response.arrayBuffer()));
}

/** Answers Pontive's sign-in routes: /api/auth/login, /api/auth/callback, /api/auth/logout. True when it did. */
${exp}async function handlePontive(req${t(": IncomingMessage")}, res${t(": ServerResponse")})${t(": Promise<boolean>")} {
  const response = await pontive.handle(toRequest(req));
  if (!response) return false;
  await send(res, response);
  return true;
}
${esm ? "" : "\nmodule.exports = { pontive, handlePontive };\n"}`;

  return body;
}

function node(project: Project, express: boolean): ScaffoldPlan {
  const ts = project.typescript;
  const esm = ts || project.esm;
  const base = project.srcDir ? "src/" : "";
  const path = `${base}pontive.${ts ? "ts" : "js"}`;
  const from = `./pontive${ts ? "" : ".js"}`;
  const importLine = esm
    ? `import { ${express ? "pontive" : "handlePontive, pontive"} } from "${from}"`
    : `const { ${express ? "pontive" : "handlePontive, pontive"} } = require("${from.replace(/\.js$/, "")}")`;
  const middleware = esm
    ? 'import { getSession, pontiveRoutes, pontiveSession, requireSession } from "@pontive/server/express"'
    : 'const { getSession, pontiveRoutes, pontiveSession, requireSession } = require("@pontive/server/express")';

  return {
    packages: ["@pontive/server"],
    appType: "web",
    files: [{ path, contents: express ? expressModule(ts, esm) : nodeModule(ts, esm) }],
    nextSteps: express
      ? [
          `In your server: ${importLine}; ${middleware}; then app.use(pontiveRoutes(pontive)) and app.use(pontiveSession(pontive)) before your routes, and before any body parser.`,
          "Sign in at /api/auth/login and out with a form that POSTs to /api/auth/logout. getSession(req) is the signed-in session or null; requireSession() lets only a signed-in user through.",
        ]
      : [
          `In your server: ${importLine}; start each request with if (await handlePontive(req, res)) return;`,
          "Read the session with await pontive.getSession(req.headers.cookie). Sign in at /api/auth/login.",
        ],
  };
}

/**
 * Python and Go: the Pontive SDK for the language, which init leaves to pip or
 * Go to install, and no files. The instance is a confidential web app on the
 * server's loopback callback, as for Node; its variables go to .env.local,
 * which the app loads itself (neither SDK reads a file).
 */
function serverLanguage(project: Project, language: "python" | "go"): ScaffoldPlan {
  const sdk = language === "python" ? "pontive" : "github.com/pontivehq/pontive-go/serverauth";
  const [command, args] = installCommand(project.packageManager, [sdk]);

  return {
    packages: [],
    appType: "web",
    files: [],
    nextSteps:
      language === "python"
        ? [
            `Install the SDK: ${command} ${args.join(" ")}`,
            'Load .env.local before the SDK is configured, e.g. with python-dotenv: load_dotenv(".env.local").',
            "Sign-in, sessions and API protection: https://www.pontive.com/docs/python",
          ]
        : [
            `Add the SDK: ${command} ${args.join(" ")}`,
            "Load .env.local into the environment before the server starts, e.g. set -a; . ./.env.local; set +a.",
            "Sign-in, sessions and API protection: https://www.pontive.com/docs/go",
          ],
  };
}

export function scaffoldPlan(project: Project): ScaffoldPlan {
  switch (project.framework) {
    case "nextjs":
      return nextjs(project);
    case "vite-react":
      return viteReact(project);
    case "express":
      return node(project, true);
    case "node":
      return node(project, false);
    case "python":
    case "go":
      return serverLanguage(project, project.framework);
  }
}

export interface ScaffoldWrite {
  written: string[];
  skipped: { path: string; reason: string; manual?: string }[];
}

/** Creates the plan's files. Never overwrites: an existing file is skipped and reported. */
export function writeScaffold(cwd: string, files: ScaffoldFile[]): ScaffoldWrite {
  const result: ScaffoldWrite = { written: [], skipped: [] };

  for (const file of files) {
    const target = join(cwd, file.path);
    const blocker = [file.path, ...(file.unlessExists ?? [])].find((p) => existsSync(join(cwd, p)));
    if (blocker) {
      result.skipped.push({ path: file.path, reason: `${blocker} exists`, ...(file.manual ? { manual: file.manual } : {}) });
      continue;
    }

    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.contents);
    result.written.push(file.path);
  }

  return result;
}
