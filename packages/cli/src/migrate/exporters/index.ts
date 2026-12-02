import { CliError } from "../../errors";
import { FORMAT, type Line } from "../format";
import { auth0 } from "./auth0";
import { clerk } from "./clerk";
import { cognito } from "./cognito";
import { type ExportContext, type Exporter, ExportStats } from "./common";
import { firebase } from "./firebase";
import { supabase } from "./supabase";

/** The first release's exporters (spec 46 decision 10). */
export const EXPORTERS: ReadonlyMap<string, Exporter> = new Map([auth0, clerk, supabase, firebase, cognito].map((e) => [e.provider, e]));

export function exporter(name: string | undefined): Exporter {
  const found = name ? EXPORTERS.get(name) : undefined;
  if (!found) {
    throw new CliError(
      "unknown_provider",
      `${name ? `Unknown provider "${name}"` : "Name a provider"}: ${[...EXPORTERS.keys()].join(", ")}. For any other source, write the pontive-users/v1 file yourself and run pontive migrate import.`,
    );
  }
  return found;
}

/**
 * Runs an exporter: the header line, its rows (users, then organizations),
 * and the summary line, each through `emit`.
 */
export async function runExport(e: Exporter, ctx: ExportContext, emit: (line: Line) => Promise<void>): Promise<ExportStats> {
  const stats = new ExportStats();
  await emit({ kind: "header", header: { format: FORMAT, source_type: e.sourceType, exported_at: ctx.now().toISOString() } });

  let sawOrganization = false;
  await e.run(
    ctx,
    async (line) => {
      if (line.kind === "organization") sawOrganization = true;
      else if (line.kind === "user" && sawOrganization) throw new Error(`The ${e.provider} exporter wrote a user after an organization.`);
      await emit(line);
    },
    stats,
  );

  await emit({ kind: "summary", summary: stats.summary() });
  return stats;
}

export { ExportStats };
export type { ExportContext, Exporter };
