import assert from "node:assert/strict";
import test from "node:test";

import {
	RateLimiter,
	SWSD_ACCOUNT_CALLS_PER_MINUTE,
	SWSD_INTERNAL_CALLS_PER_MINUTE,
	SWSD_WINDOW_MS,
} from "../servicedesk/rate-limiter.ts";

/** Virtual clock: sleeping advances time instead of waiting. */
function fakeClock() {
	let t = 0;
	const sent: number[] = [];
	return {
		now: () => t,
		sleep: async (ms: number) => {
			t += ms;
		},
		/** Record a send time after acquire() resolves. */
		markSent: () => sent.push(t),
		sent,
	};
}

test("internal ceiling stays below the account limit", () => {
	assert.ok(SWSD_INTERNAL_CALLS_PER_MINUTE < SWSD_ACCOUNT_CALLS_PER_MINUTE);
	assert.equal(SWSD_ACCOUNT_CALLS_PER_MINUTE, 1000);
});

test("rejects limits above the account limit", () => {
	assert.throws(() => new RateLimiter({ limit: SWSD_ACCOUNT_CALLS_PER_MINUTE + 1 }));
	assert.throws(() => new RateLimiter({ limit: 0 }));
	assert.throws(() => new RateLimiter({ limit: 1.5 }));
});

test("never allows more requests than the limit in any 60 second window", async () => {
	const clock = fakeClock();
	const limit = 5;
	const limiter = new RateLimiter({ limit, now: clock.now, sleep: clock.sleep });

	// Fire a burst of requests and check the window invariant after each one.
	for (let i = 0; i < 40; i += 1) {
		await limiter.acquire();
		clock.markSent();
	}

	for (const ts of clock.sent) {
		const inWindow = clock.sent.filter((other) => other <= ts && other > ts - SWSD_WINDOW_MS).length;
		assert.ok(inWindow <= limit, `window ending at ${ts} had ${inWindow} requests`);
	}
});

test("waits for the window to clear rather than sending early", async () => {
	const clock = fakeClock();
	const limiter = new RateLimiter({ limit: 2, now: clock.now, sleep: clock.sleep });

	await limiter.acquire();
	await limiter.acquire();
	assert.equal(clock.now(), 0);

	await limiter.acquire();
	assert.ok(clock.now() >= SWSD_WINDOW_MS, `third request sent at ${clock.now()}ms, too early`);
});

test("pauseFor blocks all requests until the pause ends", async () => {
	const clock = fakeClock();
	const limiter = new RateLimiter({ limit: 100, now: clock.now, sleep: clock.sleep });

	limiter.pauseFor(10_000);
	await limiter.acquire();
	assert.ok(clock.now() >= 10_000);
});

test("concurrent acquires are serialized and still respect the limit", async () => {
	const clock = fakeClock();
	const limiter = new RateLimiter({ limit: 3, now: clock.now, sleep: clock.sleep });

	await Promise.all(
		Array.from({ length: 10 }, async () => {
			await limiter.acquire();
			clock.markSent();
		}),
	);

	assert.equal(clock.sent.length, 10);
	for (const ts of clock.sent) {
		const inWindow = clock.sent.filter((other) => other <= ts && other > ts - SWSD_WINDOW_MS).length;
		assert.ok(inWindow <= 3);
	}
});

test("aborting while waiting rejects the pending request", { timeout: 2000 }, async () => {
	const controller = new AbortController();
	// This sleep never resolves on its own, so the test only passes if abort works.
	const limiter = new RateLimiter({
		limit: 1,
		now: () => 0,
		sleep: (_ms, signal) =>
			new Promise((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
			}),
	});

	await limiter.acquire();
	const pending = limiter.acquire(controller.signal);
	await new Promise((resolve) => setImmediate(resolve)); // let the wait begin
	controller.abort();
	await assert.rejects(pending, /Aborted/);
});
