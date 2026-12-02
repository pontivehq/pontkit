import { main } from "./main";
import { streamOutput } from "./output";
import { nodeRuntime } from "./runtime";

const [major] = process.versions.node.split(".").map(Number);
if (major < 20) {
  process.stderr.write(`pontive needs Node.js 20 or later; this is ${process.versions.node}.\n`);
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
