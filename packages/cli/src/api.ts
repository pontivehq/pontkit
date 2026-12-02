import {
  DEFAULT_API_URL,
  PontiveApiError,
  createClaimLink,
  createUnclaimedInstance,
  getUnclaimedInstance,
  type ClaimLink,
  type CreateUnclaimedInstanceRequest,
  type UnclaimedInstance,
  type UnclaimedInstanceStatus,
} from "@pontive/pontkit-server/keyless";
import { CliError } from "./errors";
import { ExitCode } from "./exit-codes";

/**
 * The unclaimed-instance routes (spec 47 §5.1, §7.2), through
 * `@pontive/pontkit-server/keyless`, the client pontkit's dev server uses too.
 * This adds what the CLI promises on top: retries of a 5xx with backoff and
 * the same idempotency key, and each refusal as a CliError with its exit code.
 * No request or response body ever goes into an error: the bodies carry
 * secrets.
 */

export { DEFAULT_API_URL };
export type { ClaimLink, CreateUnclaimedInstanceRequest, UnclaimedInstance, UnclaimedInstanceStatus };
export type AppType = NonNullable<NonNullable<CreateUnclaimedInstanceRequest["app"]>["type"]>;

export function apiBaseUrl(env: Record<string, string | undefined>): string {
  return (env.PONTIVE_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
}

export interface ApiOptions {
  baseUrl: string;
  fetch: typeof fetch;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  /** Retries of a 5xx or a network failure. Default 3, 1, 2 and 4 seconds apart. */
  retries?: number;
}

/** The longest `Retry-After` a retry waits for; a longer one is reported instead. */
const MAX_RETRY_WAIT_SECONDS = 30;

/** A refusal as the CLI reports it. */
export function cliErrorOf(error: PontiveApiError): CliError {
  const { status, code, message, retryAfter } = error;

  if (status === 429) {
    return new CliError(code ?? "rate_limited", message, ExitCode.RateLimited, { retry_after: retryAfter ?? 60 });
  }
  if (status === 401) {
    return new CliError(
      code ?? "unauthorized",
      "Pontive refused the instance's credentials: the unclaimed instance expired or was claimed by someone else. Run pontive init --reset for a new one.",
      ExitCode.ExpiredOrClaimedAway,
    );
  }
  if (status === 404 && (code === "unclaimed_instance_not_found" || code === undefined)) {
    return new CliError(
      "unclaimed_instance_not_found",
      "Pontive no longer knows this unclaimed instance: it expired, or its claim token is no longer valid. Run pontive init --reset for a new one.",
      ExitCode.ExpiredOrClaimedAway,
    );
  }

  return new CliError(code ?? `http_${status}`, message, ExitCode.Error, retryAfter !== undefined ? { retry_after: retryAfter } : {});
}

export class PontiveApi {
  constructor(private readonly options: ApiOptions) {}

  /** Provisions an unclaimed development instance. Every retry carries the same idempotency key, so none makes a second one. */
  provision(body: CreateUnclaimedInstanceRequest, idempotencyKey: string): Promise<UnclaimedInstance> {
    return this.call(() => createUnclaimedInstance(body, { apiUrl: this.options.baseUrl, fetch: this.options.fetch, idempotencyKey }));
  }

  getUnclaimed(instanceId: string, claimToken: string): Promise<UnclaimedInstanceStatus> {
    return this.call(() => getUnclaimedInstance(instanceId, claimToken, { apiUrl: this.options.baseUrl, fetch: this.options.fetch }));
  }

  /** Minting twice is harmless: each link expires on its own, and the first one used ends the rest. */
  mintClaimLink(instanceId: string, claimToken: string): Promise<ClaimLink> {
    return this.call(() => createClaimLink(instanceId, claimToken, { apiUrl: this.options.baseUrl, fetch: this.options.fetch }));
  }

  private async call<T>(send: () => Promise<T>): Promise<T> {
    const { sleep, signal, baseUrl } = this.options;
    const retries = this.options.retries ?? 3;

    for (let attempt = 0; ; attempt++) {
      const backoff = 1000 * 2 ** attempt;
      try {
        return await send();
      } catch (error) {
        if (signal?.aborted) throw error;

        if (error instanceof PontiveApiError) {
          if (error.status < 500 || attempt >= retries) throw cliErrorOf(error);
          const wait = error.retryAfter !== undefined && error.retryAfter <= MAX_RETRY_WAIT_SECONDS ? error.retryAfter * 1000 : backoff;
          await sleep(wait, signal);
          continue;
        }

        // Anything else is the network, or a body that was not JSON.
        if (attempt >= retries) {
          throw new CliError("network_error", `Could not reach ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
        }
        await sleep(backoff, signal);
      }
    }
  }
}
