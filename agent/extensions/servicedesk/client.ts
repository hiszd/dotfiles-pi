/**
 * Service Desk HTTP client. All API traffic goes through sdRequest(), which
 * enforces the shared rate limiter and keeps the token out of errors.
 */

import type { HttpMethod } from "./requests.ts";
import { RateLimiter, SWSD_INTERNAL_CALLS_PER_MINUTE } from "./rate-limiter.ts";

/** US region, as confirmed for this account. */
export const SWSD_BASE_URL = "https://api.samanage.com";
export const SWSD_TOKEN_ENV = "SWSD_TOKEN";
export const SWSD_ACCEPT_HEADER = "application/vnd.samanage.v2.1+json";

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_CHARS = 500;

/** One limiter for the whole pi process. Every request counts against it. */
const limiter = new RateLimiter({ limit: SWSD_INTERNAL_CALLS_PER_MINUTE });

export class ServiceDeskError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ServiceDeskError";
	}
}

export interface SdResponse {
	status: number;
	json: unknown;
	totalCount?: number;
	totalPages?: number;
}

/** Read the token from the environment at call time. Throws if it is missing. */
export function readToken(env: NodeJS.ProcessEnv = process.env): string {
	const token = env[SWSD_TOKEN_ENV]?.trim();
	if (!token) {
		throw new ServiceDeskError(
			`Service Desk token not found. Set the ${SWSD_TOKEN_ENV} user environment variable, then restart pi.`,
		);
	}
	return token;
}

/** Remove every occurrence of the token from text that may be shown to the user or model. */
export function scrubToken(text: string, token: string | undefined): string {
	if (!token) return text;
	return text.split(token).join("[REDACTED]");
}

function parseRetryAfterSeconds(value: string | null): number {
	const seconds = Number(value);
	return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 60;
}

export interface SdRequestOptions {
	query?: Record<string, string | number | boolean | undefined>;
	body?: unknown;
	signal?: AbortSignal;
}

export async function sdRequest(method: HttpMethod, path: string, options: SdRequestOptions = {}): Promise<SdResponse> {
	const token = readToken();

	const url = new URL(`${SWSD_BASE_URL}${path}`);
	for (const [key, value] of Object.entries(options.query ?? {})) {
		if (value !== undefined) url.searchParams.set(key, String(value));
	}

	const headers: Record<string, string> = {
		"X-Samanage-Authorization": `Bearer ${token}`,
		Accept: SWSD_ACCEPT_HEADER,
	};
	if (options.body !== undefined) headers["Content-Type"] = "application/json";

	// Wait for a slot before sending. Throws if the caller aborts while waiting.
	await limiter.acquire(options.signal);

	const signal = options.signal
		? AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
		: AbortSignal.timeout(REQUEST_TIMEOUT_MS);

	let response: Response;
	try {
		response = await fetch(url, {
			method,
			headers,
			body: options.body === undefined ? undefined : JSON.stringify(options.body),
			signal,
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		throw new ServiceDeskError(scrubToken(`Service Desk request failed: ${message}`, token));
	}

	const text = await response.text();

	if (response.status === 429) {
		const retrySeconds = parseRetryAfterSeconds(response.headers.get("retry-after"));
		limiter.pauseFor(retrySeconds * 1000);
		throw new ServiceDeskError(
			`Service Desk rate limit reached (429). Further requests are paused for ${retrySeconds}s.`,
		);
	}
	if (response.status === 401) {
		throw new ServiceDeskError(
			`Service Desk rejected the token (401). Check the ${SWSD_TOKEN_ENV} environment variable.`,
		);
	}
	if (!response.ok) {
		const snippet = text.slice(0, MAX_ERROR_BODY_CHARS);
		throw new ServiceDeskError(scrubToken(`Service Desk API error ${response.status}: ${snippet}`, token));
	}

	let json: unknown = undefined;
	if (text.length > 0) {
		try {
			json = JSON.parse(text);
		} catch {
			json = text;
		}
	}

	const totalCount = response.headers.get("x-total-count");
	const totalPages = response.headers.get("x-total-pages");
	return {
		status: response.status,
		json,
		totalCount: totalCount === null ? undefined : Number(totalCount),
		totalPages: totalPages === null ? undefined : Number(totalPages),
	};
}
