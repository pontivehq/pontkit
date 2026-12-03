/**
 * The management API's migration routes (spec 46 §11.1), with the secret key
 * from `PONTIVE_SECRET_KEY`. The key is sent as a bearer and never printed or
 * put in an error.
 */
import { CliError } from "../errors";
import { ExitCode } from "../exit-codes";
import type {
  BatchAnswer,
  FirebaseScryptConfig,
  ImportOrganization,
  ImportRecord,
  ImportUser,
  ListPage,
  MigrationSource,
  RevertAnswer,
  RunOptions,
  UserImport,
} from "./types";

const KEY_PATTERN = /^pontive_sk_(live|test)_([a-z0-9-]+)_/;

/**
 * The management API's origin: `PONTIVE_MGMT_URL` when set (development, as
 * the MCP server reads it, with or without its `/v1`), else the region the
 * key names (`pontive_sk_{env}_{region}_…` → `api.{region}.pontive.com`).
 *
 * Not `PONTIVE_API_URL`: in this CLI and pontkit that names the platform API
 * (`api.pontive.com`), where `init`'s provisioning routes live.
 */
export function apiBaseUrl(env: Record<string, string | undefined>, key: string): string {
  const override = env.PONTIVE_MGMT_URL?.trim();
  if (override) return override.replace(/\/+$/, "").replace(/\/v1$/, "");

  const match = KEY_PATTERN.exec(key);
  if (!match) {
    throw new CliError(
      "secret_key_invalid",
      "PONTIVE_SECRET_KEY is not a Pontive secret key (pontive_sk_live_… or pontive_sk_test_…). Set PONTIVE_MGMT_URL to call another API.",
    );
  }

  return `https://api.${match[2]}.pontive.com`;
}

export function secretKey(env: Record<string, string | undefined>): string {
  const key = env.PONTIVE_SECRET_KEY?.trim();
  if (!key) {
    throw new CliError(
      "secret_key_required",
      "Set PONTIVE_SECRET_KEY to the instance's secret key (dashboard, API keys). It is read from the environment only, never from a flag.",
    );
  }

  return key;
}

export interface ClientOptions {
  fetch: typeof fetch;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  signal?: AbortSignal;
  /** Called before a retry, for a progress line. */
  onRetry?(message: string): void;
  /** How many times a 429 or a 502/503/504 is retried. Default 5. */
  retries?: number;
}

/** The API's error envelope: `{ error: { object, type, code, message, param?, details? } }`. */
interface ErrorEnvelope {
  error?: { code?: string; message?: string; type?: string; param?: string; details?: { field: string; message: string }[] };
}

export class PontiveApi {
  constructor(
    private readonly baseUrl: string,
    private readonly key: string,
    private readonly options: ClientOptions,
  ) {}

  static fromEnv(env: Record<string, string | undefined>, options: ClientOptions): PontiveApi {
    const key = secretKey(env);
    return new PontiveApi(apiBaseUrl(env, key), key, options);
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const retries = this.options.retries ?? 5;
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await this.options.fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${this.key}`,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: this.options.signal,
        });
      } catch (error) {
        if (this.options.signal?.aborted) throw error;
        if (attempt < retries) {
          this.options.onRetry?.(`Network error calling ${method} ${path}; retrying.`);
          await this.options.sleep(backoff(attempt), this.options.signal);
          continue;
        }
        throw new CliError("network_error", `Could not reach ${this.baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (response.ok) {
        if (response.status === 204) return undefined as T;
        return (await response.json()) as T;
      }

      const retryable = response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504;
      const retryAfter = Number(response.headers.get("retry-after"));
      if (retryable && attempt < retries) {
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt);
        this.options.onRetry?.(`${method} ${path} answered ${response.status}; retrying in ${Math.ceil(wait / 1000)}s.`);
        await this.options.sleep(wait, this.options.signal);
        continue;
      }

      throw await apiError(response, method, path, Number.isFinite(retryAfter) ? retryAfter : undefined);
    }
  }

  createRun(input: { name: string; migration_source_id?: string; options: RunOptions }): Promise<UserImport> {
    return this.request("POST", "/v1/user-imports", input);
  }

  getRun(id: string): Promise<UserImport> {
    return this.request("GET", `/v1/user-imports/${encodeURIComponent(id)}`);
  }

  listRuns(page = 1, limit = 20): Promise<ListPage<UserImport>> {
    return this.request("GET", `/v1/user-imports?page=${page}&limit=${limit}`);
  }

  listRecords(id: string, query: { page: number; limit: number; outcome?: string; kind?: string }): Promise<ListPage<ImportRecord>> {
    const params = new URLSearchParams({ page: String(query.page), limit: String(query.limit) });
    if (query.outcome) params.set("outcome", query.outcome);
    if (query.kind) params.set("kind", query.kind);
    return this.request("GET", `/v1/user-imports/${encodeURIComponent(id)}/records?${params}`);
  }

  importUsers(runId: string, users: ImportUser[], dryRun: boolean): Promise<BatchAnswer> {
    return this.request("POST", "/v1/users/import", { user_import_id: runId, dry_run: dryRun, users });
  }

  importOrganizations(runId: string, organizations: ImportOrganization[], dryRun: boolean): Promise<BatchAnswer> {
    return this.request("POST", "/v1/organizations/import", { user_import_id: runId, dry_run: dryRun, organizations });
  }

  /** The roles a root member can be given: the root type's, less the inherited-only ones. */
  async listRootRoleKeys(): Promise<Set<string>> {
    const keys = new Set<string>();
    for (let page = 1; ; page++) {
      const answer = await this.request<ListPage<{ key: string; inherited_only?: boolean }>>(
        "GET",
        `/v1/authz/resource-types/root/roles?assignable_only=true&page=${page}&limit=100`,
      );
      for (const role of answer.data) if (!role.inherited_only) keys.add(role.key);
      if (page >= (answer.pagination?.total_pages ?? 1) || answer.data.length === 0) return keys;
    }
  }

  addRootMember(userId: string, roles: string[]): Promise<unknown> {
    return this.request("POST", "/v1/root/members", { user_id: userId, roles });
  }

  updateRootMember(userId: string, roles: string[]): Promise<unknown> {
    return this.request("PATCH", `/v1/root/members/${encodeURIComponent(userId)}`, { roles });
  }

  revert(id: string, dryRun: boolean): Promise<RevertAnswer> {
    return this.request("POST", `/v1/user-imports/${encodeURIComponent(id)}/revert`, { dry_run: dryRun });
  }

  listSources(page = 1, limit = 100): Promise<ListPage<MigrationSource>> {
    return this.request("GET", `/v1/authn/migration-sources?page=${page}&limit=${limit}`);
  }

  getSource(id: string): Promise<MigrationSource> {
    return this.request("GET", `/v1/authn/migration-sources/${encodeURIComponent(id)}`);
  }

  createSource(input: { name: string; source_type: string; hash_config: { firebase_scrypt?: FirebaseScryptConfig } }): Promise<MigrationSource> {
    return this.request("POST", "/v1/authn/migration-sources", input);
  }

  updateSource(id: string, input: { name?: string; hash_config?: { firebase_scrypt?: FirebaseScryptConfig } }): Promise<MigrationSource> {
    return this.request("PATCH", `/v1/authn/migration-sources/${encodeURIComponent(id)}`, input);
  }

  deleteSource(id: string): Promise<void> {
    return this.request("DELETE", `/v1/authn/migration-sources/${encodeURIComponent(id)}`);
  }

  validateSource(
    id: string,
    input: { firebase_scrypt_sample?: { password: string; hash: string; salt: string } },
  ): Promise<{ object: string; checks: { check: string; status: "ok" | "failed"; detail?: string }[] }> {
    return this.request("POST", `/v1/authn/migration-sources/${encodeURIComponent(id)}/validate`, input);
  }
}

function backoff(attempt: number): number {
  return Math.min(30_000, 1000 * 2 ** attempt);
}

async function apiError(response: Response, method: string, path: string, retryAfter: number | undefined): Promise<CliError> {
  let envelope: ErrorEnvelope = {};
  try {
    envelope = (await response.json()) as ErrorEnvelope;
  } catch {
    // Not JSON: a gateway's page. The status says enough.
  }

  const code = envelope.error?.code ?? `http_${response.status}`;
  const message = envelope.error?.message ?? response.statusText ?? "Request failed";
  const extra: Record<string, unknown> = { status: response.status };
  if (envelope.error?.param) extra.param = envelope.error.param;
  if (envelope.error?.details?.length) extra.details = envelope.error.details;

  if (response.status === 429) {
    return new CliError(code, `${message} (${method} ${path}, 429)`, ExitCode.RateLimited, { ...extra, retry_after: retryAfter ?? null });
  }

  return new CliError(code, `${message} (${method} ${path}, ${response.status})`, ExitCode.Error, extra);
}
