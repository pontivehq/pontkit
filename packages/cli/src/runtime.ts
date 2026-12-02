import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import type { Runtime } from "./command";

function run(command: string, args: string[], options: { cwd: string; stdio: "inherit" | "stderr" }): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      // Agent mode keeps stdout for the one JSON object, so a child's output goes to stderr.
      stdio: options.stdio === "inherit" ? "inherit" : ["ignore", process.stderr, process.stderr],
      // npm, pnpm and yarn are .cmd shims on Windows.
      shell: process.platform === "win32",
    });
    child.on("error", () => resolve(127));
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Whether a browser can be opened from here at all. */
function hasDisplay(env: NodeJS.ProcessEnv): boolean {
  if (process.platform === "darwin" || process.platform === "win32") return !env.SSH_CONNECTION;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function nodeRuntime(agentMode: boolean): Runtime {
  return {
    fetch: (...args) => fetch(...args),
    interactive: Boolean(process.stdin.isTTY),

    exec: (command, args, options) => run(command, args, { cwd: options.cwd, stdio: agentMode ? "stderr" : "inherit" }),

    async openUrl(url) {
      if (!hasDisplay(process.env)) return false;

      const [command, args] =
        process.platform === "darwin"
          ? ["open", [url]]
          : process.platform === "win32"
            ? ["cmd", ["/c", "start", '""', url.replace(/&/g, "^&")]]
            : ["xdg-open", [url]];

      return new Promise((resolve) => {
        const child = spawn(command, args, { stdio: "ignore", detached: true });
        child.on("error", () => resolve(false));
        child.on("spawn", () => {
          child.unref();
          resolve(true);
        });
      });
    },

    async ask(question) {
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await rl.question(`${question} [y/N] `);
        return /^y(es)?$/i.test(answer.trim());
      } finally {
        rl.close();
      }
    },

    sleep: (ms, signal) =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal!.reason);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
      }),

    now: () => new Date(),
  };
}
