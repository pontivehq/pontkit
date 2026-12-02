import { CliError } from "./errors";
import { ExitCode } from "./exit-codes";
import type { PublicJwk } from "./jwe";

/**
 * The unclaimed-instance routes on platform-management-api (spec 47 §5.1,
 * §7.2). Nothing here logs or returns a request or response body in an
 * error: the bodies carry secrets.
 */

export const DEFAULT_API_URL = "https://api.pontive.com";

export function apiBaseUrl(env: Record<string, string | undefined>): string {
  return (env.PONTIVE_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
}

export type AppType = "web" | "spa" | "native";

export interface ProvisionRequest {
  name?: string;
  region?: string;
  tenancy_mode?: "b2b" | "b2c";
  app?: { type?: AppType; redirect_uris?: string[] };
  encryption_key: PublicJwk;
  client: { name: string; version: string; agent?: string };
}

/** `201` from `POST /v1/unclaimed-instances` with an `encryption_key`. */
export interface ProvisionResponse {
  object: "unclaimed_instance";
  instance_id: string;
  project_id: string;
  name: string;
  region: string;
  environment: string;
  tenancy_mode: string;
  issuer: string;
  app_id: string;
  secret_key_id?: string;
  expires_at: string;
  limits_url?: string;
  /** Present because the CLI always sends `encryption_key`. */
  encrypted_secrets?: string;
  /** Only when the server answered the secrets in the clear. */
  client_secret?: string;
  secret_key?: string;
  claim_token?: string;
}

/** `GET /v1/unclaimed-instances/{instance_id}`. A claimed one carries `claimed_at` and nothing else of the instance. */
export interface UnclaimedInstance {
  object: "unclaimed_instance";
  status: "unclaimed" | "claimed";
  instance_id?: string;
  name?: string;
  region?: string;
  issuer?: string;
  expires_at?: string;
  claimed_at?: string | null;
}

export interface ClaimLink {
  object: "claim_link";
  url: string;
  expires_at: string;
}

export interface ApiOptions {
  baseUrl: string;
  fetch: typeof fetch;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => Date;
  signal?: AbortSignal;
  userAgent: string;
  /** Retries of a 5xx or a network failure. Default 3, with 1, 2 and 4 seconds between. */
  retries?: number;
}

/** Seconds from a `Retry-After` header: delta-seconds or an HTTP date. */
export function retryAfterSeconds(header: string | null, now: Date): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);

  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;

  return Math.max(0, Math.ceil((at - now.getTime()) / 1000));
}

interface ErrorEnvelope {
  error?: { code?: unknown; message?: unknown };
}

async function errorOf(response: Response): Promise<{ code?: string; message?: string }> {
  try {
    const body = (await response.json()) as ErrorEnvelope;
    return {
      code: typeof body.error?.code === "string" ? body.error.code : undefined,
      message: typeof body.error?.message === "string" ? body.error.message : undefined,
    };
  } catch {
    return {};
  }
}

const MAX_RETRY_WAIT_SECONDS = 30;

export class PontiveApi {
  constructor(private readonly options: ApiOptions) {}

  /** Provisions an unclaimed development instance. Retried with the same idempotency key, so a retry never makes a second one. */
  provision(body: ProvisionRequest, idempotencyKey: string): Promise<ProvisionResponse> {
    return this.request<ProvisionResponse>("POST", "/v1/unclaimed-instances", {
      body,
      headers: { "x-idempotency-key": idempotencyKey },
    });
  }

  getUnclaimed(instanceId: string, claimToken: string): Promise<UnclaimedInstance> {
    return this.request<UnclaimedInstance>("GET", `/v1/unclaimed-instances/${encodeURIComponent(instanceId)}`, {
      headers: { "x-pontive-claim-token": claimToken },
    });
  }

  mintClaimLink(instanceId: string, claimToken: string): Promise<ClaimLink> {
    return this.request<ClaimLink>("POST", `/v1/unclaimed-instances/${encodeURIComponent(instanceId)}/claim-links`, {
      headers: { "x-pontive-claim-token": claimToken },
    });
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    init: { body?: unknown; headers?: Record<string, string> },
  ): Promise<T> {
    const { baseUrl, fetch, sleep, now, signal, userAgent } = this.options;
    const retries = this.options.retries ?? 3;
    const url = `${baseUrl}${path}`;

    for (let attempt = 0; ; attempt++) {
      const backoff = 1000 * 2 ** attempt;
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers: {
            accept: "application/json",
            "user-agent": userAgent,
            ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
            ...init.headers,
          },
          body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
          signal,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        if (attempt < retries) {
          await sleep(backoff, signal);
          continue;
        }
        throw new CliError("network_error", `Could not reach ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
      }

      if (response.ok) return (await response.json()) as T;

      const retryAfter = retryAfterSeconds(response.headers.get("retry-after"), now());

      if (response.status >= 500 && attempt < retries) {
        const wait = retryAfter !== undefined && retryAfter <= MAX_RETRY_WAIT_SECONDS ? retryAfter * 1000 : backoff;
        await response.body?.cancel();
        await sleep(wait, signal);
        continue;
      }

      throw await this.failure(response, retryAfter);
    }
  }

  private async failure(response: Response, retryAfter: number | undefined): Promise<CliError> {
    const { code, message } = await errorOf(response);
    const extra = retryAfter !== undefined ? { retry_after: retryAfter } : {};

    if (response.status === 429) {
      return new CliError(
        code ?? "rate_limited",
        message ?? `Pontive rate limited the request${retryAfter !== undefined ? `; retry in ${retryAfter}s` : ""}.`,
        ExitCode.RateLimited,
        { retry_after: retryAfter ?? 60 },
      );
    }

    if (response.status === 401) {
      return new CliError(
        code ?? "unauthorized",
        "Pontive refused the instance's credentials: the unclaimed instance expired or was claimed by someone else. Run pontive init --reset for a new one.",
        ExitCode.ExpiredOrClaimedAway,
      );
    }

    if (response.status === 404 && (code === "unclaimed_instance_not_found" || code === undefined)) {
      return new CliError(
        "unclaimed_instance_not_found",
        "Pontive no longer knows this unclaimed instance: it expired, or its claim token is no longer valid. Run pontive init --reset for a new one.",
        ExitCode.ExpiredOrClaimedAway,
      );
    }

    return new CliError(
      code ?? `http_${response.status}`,
      message ?? `Pontive answered ${response.status} ${response.statusText}.`.replace(/ \./, "."),
      ExitCode.Error,
      extra,
    );
  }
}
