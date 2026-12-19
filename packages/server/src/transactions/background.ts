import { backoff } from "../management/core";
import { PontiveAPIError, PontiveConnectionError } from "../management/errors";

/**
 * Work sent off the response path (pontive-spec 56 §6.1; 57 §7.3): a hold's
 * settle or release, a release by `transaction_id`, and usage owed while
 * billing did not answer. Each job is retried until billing answers or its
 * deadline passes, so billing's latency and availability never reach the
 * caller's users once a call is allowed.
 *
 * Jobs are keyed: a job whose key is already queued is not queued again, so a
 * hold is settled or released once (keyed by its id). Retries are kept in
 * memory; `flush()` waits for the jobs in flight and `close()` refuses new
 * ones, for a process that shuts down or a serverless handler about to
 * return. A job given up is reported to its `onError`, and a hold left
 * unsettled expires at its held amounts.
 *
 * @internal Shared by `pontive.transactions` and the metered client.
 */
export interface BackgroundJob {
  /** The dedupe key, e.g. `settle:hold_…`. */
  key: string;
  /** One attempt. Resolves when the job is done; rejects to be retried, or with a {@link FinalError}. */
  attempt: () => Promise<void>;
  /** Until when it is retried, in milliseconds since the epoch. */
  until: number;
  /** Told when the job is given up: a final refusal, or the deadline passed. */
  onError: (err: unknown) => void;
}

/** A job's answer that retrying cannot change: reported at once. */
export class FinalError extends Error {
  constructor(readonly error: unknown) {
    super(error instanceof Error ? error.message : String(error));
    this.name = "FinalError";
  }
}

/** Whether a failed attempt may succeed later: no answer, a 408, a 429 or a 5xx. */
export function retryable(err: unknown): boolean {
  if (err instanceof FinalError) return false;
  if (err instanceof PontiveConnectionError) return true;
  if (err instanceof PontiveAPIError) return err.status === 408 || err.status === 429 || err.status >= 500;
  return false;
}

/** The longest wait between two attempts. */
const MAX_WAIT_MS = 30_000;

export interface BackgroundQueueOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** @internal */
export class BackgroundQueue {
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private closed = false;

  constructor(options: BackgroundQueueOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  }

  /**
   * Runs the job in the background. Resolves when it is done or given up;
   * never rejects. A job whose key is in flight answers that job's promise.
   * After `close()` a job is given up at once.
   */
  add(job: BackgroundJob): Promise<void> {
    const running = this.jobs.get(job.key);
    if (running) return running;
    if (this.closed) {
      report(job, new Error("pontive: the background queue is closed; the job was not sent"));
      return Promise.resolve();
    }
    const run = this.run(job).finally(() => this.jobs.delete(job.key));
    this.jobs.set(job.key, run);
    return run;
  }

  /** Waits for every job in flight, those added while waiting included. Never rejects. */
  async flush(): Promise<void> {
    while (this.jobs.size) await Promise.allSettled([...this.jobs.values()]);
  }

  /** Refuses new jobs, then waits for those in flight. */
  close(): Promise<void> {
    this.closed = true;
    return this.flush();
  }

  private async run(job: BackgroundJob): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await job.attempt();
        return;
      } catch (err) {
        if (!retryable(err)) {
          report(job, err instanceof FinalError ? err.error : err);
          return;
        }
        const wait = Math.min(backoff(attempt, err instanceof PontiveAPIError ? err.headers : undefined), MAX_WAIT_MS);
        if (this.now() + wait > job.until) {
          report(job, err);
          return;
        }
        await this.sleep(wait);
      }
    }
  }
}

function report(job: BackgroundJob, err: unknown): void {
  try {
    job.onError(err);
  } catch {
    // An error handler that throws must not take the queue down.
  }
}
