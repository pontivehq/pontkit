import { main } from "./main";
import { streamOutput } from "./output";
import { nodeRuntime } from "./runtime";

// @pontive/server's keyless file handling reaches node:fs through
// process.getBuiltinModule: Node 20.16 and later, 22.3 and later.
if (typeof (process as { getBuiltinModule?: unknown }).getBuiltinModule !== "function") {
  process.stderr.write(`pontive needs Node.js 20.16 or later; this is ${process.versions.node}.\n`);
  process.exit(1);
}

const controller = new AbortController();
process.once("SIGINT", () => controller.abort(new Error("Cancelled.")));

const code = await main({
  argv: process.argv.slice(2),
  env: process.env,
  cwd: process.cwd(),
  out: streamOutput(process.stdout, process.stderr),
  runtime: nodeRuntime,
  signal: controller.signal,
  version: __PONTIVE_CLI_VERSION__,
});

process.exitCode = code;
