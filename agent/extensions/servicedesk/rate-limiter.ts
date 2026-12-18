/**
 * Sliding-window rate limiter for the Service Desk API.
 *
 * Every HTTP request to the API (reads and writes, retries included) must go
 * through acquire(). A slot is recorded when the request is released, so the
 * number of requests in any 60-second window never exceeds the limit.
 */

export const SWSD_WINDOW_MS = 60_000;

/** Advanced tier limit from the Service Desk API documentation. */
export const SWSD_ACCOUNT_CALLS_PER_MINUTE = 1000;

/** Internal ceiling, kept below the account limit as a safety margin. */
export const SWSD_INTERNAL_CALLS_PER_MINUTE = 900;

export interface RateLimiterOptions {
	/** Maximum requests allowed in any window. Must not exceed the account limit. */
	limit: number;
	windowMs?: number;
	now?: () => number;
	/** Sleep that rejects when the signal aborts. Injectable for tests. */
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new Error("Aborted"));
			return;
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export class RateLimiter {
	private readonly limit: number;
	private readonly windowMs: number;
	private readonly now: () => number;
	private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
	private timestamps: number[] = [];
	private blockedUntil = 0;
	/** Serializes acquire() calls so two requests can't both see a free slot. */
	private queue: Promise<void> = Promise.resolve();

	constructor(options: RateLimiterOptions) {
		if (!Number.isInteger(options.limit) || options.limit < 1) {
			throw new Error("Rate limit must be a positive integer");
		}
		if (options.limit > SWSD_ACCOUNT_CALLS_PER_MINUTE) {
			throw new Error(`Rate limit ${options.limit} exceeds the account limit of ${SWSD_ACCOUNT_CALLS_PER_MINUTE}/min`);
		}
		this.limit = options.limit;
		this.windowMs = options.windowMs ?? SWSD_WINDOW_MS;
		this.now = options.now ?? (() => Date.now());
		this.sleep = options.sleep ?? defaultSleep;
	}

	/** Wait until one more request fits in the window, then record it. */
	acquire(signal?: AbortSignal): Promise<void> {
		const next = this.queue.then(() => this.takeSlot(signal));
		this.queue = next.catch(() => undefined);
		return next;
	}

	/** Stop issuing requests for `ms` (used after a 429 response). */
	pauseFor(ms: number): void {
		this.blockedUntil = Math.max(this.blockedUntil, this.now() + ms);
	}

	/** Requests recorded in the current window. Exposed for tests and status output. */
	requestsInWindow(): number {
		this.prune(this.now());
		return this.timestamps.length;
	}

	private prune(current: number): void {
		const cutoff = current - this.windowMs;
		this.timestamps = this.timestamps.filter((t) => t > cutoff);
	}

	private async takeSlot(signal?: AbortSignal): Promise<void> {
		for (;;) {
			// Check on every pass so an abort that happened while queued is never missed.
			signal?.throwIfAborted();
			const current = this.now();
			this.prune(current);

			if (this.blockedUntil > current) {
				await this.sleep(this.blockedUntil - current, signal);
				continue;
			}
			if (this.timestamps.length < this.limit) {
				this.timestamps.push(this.now());
				return;
			}
			// The window is full. Wait until the oldest request leaves it.
			const oldest = this.timestamps[0];
			const waitMs = oldest + this.windowMs - current + 1;
			await this.sleep(Math.max(1, waitMs), signal);
		}
	}
}
