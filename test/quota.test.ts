import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AuthBannerHold,
	LogFileTailer,
	PrecheckFallbackTracker,
	quotaExhaustion,
	RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS,
	RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS,
	ResourceExhaustionTracker,
	StreamRetryTracker,
	unauthenticatedEnding,
} from "../src/acp/quota.js";

const now = Date.UTC(2026, 9, 30, 12, 0);
const notice = (reset = "") => `Usage Limit Reached\n\nYou have reached your current quota for this period.${reset}`;

describe("quotaExhaustion", () => {
	it("adds a relative reset to now", () => {
		expect(quotaExhaustion(notice(" Your limit will reset in 4 days, 23 hours."), now))
			.toEqual({ resetAt: new Date(now + 119 * 3_600_000).toISOString() });
		expect(quotaExhaustion(notice(" Your limit will reset in 1 hour."), now))
			.toEqual({ resetAt: new Date(now + 3_600_000).toISOString() });
		expect(quotaExhaustion(notice(" Your limit will reset in 2 minutes, 1 second."), now))
			.toEqual({ resetAt: new Date(now + 121_000).toISOString() });
	});

	it("parses an absolute UTC reset", () => {
		expect(quotaExhaustion(notice(" Your limit will reset on Oct 2, 2026 14:00 UTC."), now))
			.toEqual({ resetAt: "2026-10-02T14:00:00.000Z" });
	});

	it("matches the notice without a reset sentence", () => {
		expect(quotaExhaustion(notice(), now)).toEqual({});
		expect(quotaExhaustion(`\n${notice()}\n`, now)).toEqual({});
	});

	it("ignores other text", () => {
		expect(quotaExhaustion("Hello", now)).toBeUndefined();
		expect(quotaExhaustion("Usage Limit Reached", now)).toBeUndefined();
		expect(quotaExhaustion(`${notice()} Anything else.`, now)).toBeUndefined();
		expect(quotaExhaustion(notice(" Your limit will reset in soon."), now)).toBeUndefined();
	});
});

describe("unauthenticatedEnding", () => {
	it("matches standalone 401 and expired banners", () => {
		expect(unauthenticatedEnding("⚠ UNAUTHENTICATED (code 401): Request had invalid authentication credentials."))
			.toBe("UNAUTHENTICATED (code 401): Request had invalid authentication credentials.");
		expect(unauthenticatedEnding("\n⚠ UNAUTHENTICATED (code 401): Request is missing required authentication credential.\n"))
			.toBe("UNAUTHENTICATED (code 401): Request is missing required authentication credential.");
		expect(unauthenticatedEnding("partial output\n⚠ UNAUTHENTICATED (code 401): bad token\n"))
			.toBe("UNAUTHENTICATED (code 401): bad token");
		expect(unauthenticatedEnding("\n⚠ Authentication expired. Please log back in.\n"))
			.toBe("Authentication expired. Please log back in.");
	});

	it("ignores banners that are quoted inline or followed by more prose", () => {
		expect(unauthenticatedEnding("agy said\n⚠ UNAUTHENTICATED (code 401): bad token\nThat line is agy's.")).toBeUndefined();
		expect(unauthenticatedEnding("agy prints `⚠ Authentication expired. Please log back in.` when revoked.")).toBeUndefined();
		expect(unauthenticatedEnding("⚠ Authentication expired. Please log back in. Extra text")).toBeUndefined();
		expect(unauthenticatedEnding("⚠ Be careful!")).toBeUndefined();
	});
});

describe("AuthBannerHold", () => {
	it("holds split auth banners without emitting them and extracts the ending", () => {
		const hold = new AuthBannerHold();
		expect(hold.push("\n⚠ UNAUTH")).toBe("");
		expect(hold.push("ENTICATED (code 401): Request had invalid credentials.\n")).toBe("");
		expect(hold.consumeAuthEnding()).toBe("UNAUTHENTICATED (code 401): Request had invalid credentials.");
		expect(hold.flush()).toBe("");
	});

	it("emits partial output while holding only the trailing auth banner", () => {
		const hold = new AuthBannerHold();
		expect(hold.push("partial output\n")).toBe("partial output");
		expect(hold.push("⚠ UNAUTHENTICATED (code 401): expired\n")).toBe("");
		expect(hold.consumeAuthEnding()).toBe("UNAUTHENTICATED (code 401): expired");
		expect(hold.flush()).toBe("");
	});

	it("flushes non-auth text that starts with the warning symbol or quotes the banner mid-reply", () => {
		const warn = new AuthBannerHold();
		expect(warn.push("⚠")).toBe("");
		expect(warn.push(" Be careful!")).toBe("⚠ Be careful!");
		expect(warn.consumeAuthEnding()).toBeUndefined();
		expect(warn.flush()).toBe("");

		const quoted = new AuthBannerHold();
		let out = "";
		for (const chunk of [
			"agy said\n⚠ UNAUTHENTICATED",
			" (code 401): bad token\nThat line is agy's, not mine.",
		]) out += quoted.push(chunk);
		expect(quoted.consumeAuthEnding()).toBeUndefined();
		out += quoted.flush();
		expect(out).toBe("agy said\n⚠ UNAUTHENTICATED (code 401): bad token\nThat line is agy's, not mine.");
	});
});

const exhausted = "W1114 22:07:04.512301 48213 local_connection.py:553] Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED";
const retry = (delay: string) => `I1114 22:07:04.512398 48213 planner_generator.go:359] Encountered retryable api error. retrying in ${delay}`;

describe("ResourceExhaustionTracker", () => {
	afterEach(() => vi.useRealTimers());
	function tracker() {
		vi.useFakeTimers();
		const onExhausted = vi.fn();
		return { track: new ResourceExhaustionTracker(onExhausted), onExhausted };
	}

	it("tolerates two 429 retries and fails on the third", () => {
		const { track, onExhausted } = tracker();
		expect(track.noteStderrLine(exhausted)).toBeUndefined();
		expect(track.noteStderrLine(retry("4s"))).toBe("Antigravity restarted the model call after HTTP 429 RESOURCE_EXHAUSTED (next retry in 4s)");
		track.noteStderrLine(exhausted);
		expect(track.noteStderrLine(retry("7.26s"))).toBe("Antigravity restarted the model call after HTTP 429 RESOURCE_EXHAUSTED (next retry in 7.26s)");
		expect(onExhausted).not.toHaveBeenCalled();
		track.noteStderrLine(exhausted);
		expect(track.noteStderrLine(retry("10.74s"))).toBeUndefined();
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(
			"Antigravity quota exceeded: the model path refused requests with HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); agy retried 3 times, next retry in 10.74s, without a reply. Retry later or switch to another provider.",
		);
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("25.89s"));
		expect(onExhausted).toHaveBeenCalledTimes(1);
		track.dispose();
	});

	it("accepts the error and the retry on one line", () => {
		const { track, onExhausted } = tracker();
		for (let i = 0; i < 3; i++) track.noteStderrLine(`${retry("500ms")}: ${exhausted}`);
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 3 times, next retry in 0.5s"));
		track.dispose();
	});

	it("fails at once when the announced retry delays pass 15 s", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("1m2.5s"));
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 1 time, next retry in 62.5s"));
		track.dispose();
	});

	it("fails when two announced delays together pass 15 s", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("10s"));
		expect(onExhausted).not.toHaveBeenCalled();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("5.001s"));
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 2 times, next retry in 5s"));
		track.dispose();
	});

	it("lets a turn recover after two retries even when the first update comes late", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("4s"));
		vi.advanceTimersByTime(4_000);
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("7.26s"));
		// The third call succeeds after 7.26 s; the model takes 8 s more to emit its first update.
		vi.advanceTimersByTime(7_260 + 8_000);
		expect(onExhausted).not.toHaveBeenCalled();
		track.noteProgress();
		vi.advanceTimersByTime(60_000);
		expect(onExhausted).not.toHaveBeenCalled();
		track.dispose();
	});

	it("starts over after model progress", () => {
		const { track, onExhausted } = tracker();
		for (let i = 0; i < 2; i++) { track.noteStderrLine(exhausted); track.noteStderrLine(retry("4s")); }
		track.noteProgress();
		vi.advanceTimersByTime(20_000);
		for (let i = 0; i < 2; i++) { track.noteStderrLine(exhausted); track.noteStderrLine(retry("4s")); }
		expect(onExhausted).not.toHaveBeenCalled();
		track.dispose();
		vi.advanceTimersByTime(20_000);
		expect(onExhausted).not.toHaveBeenCalled();
	});

	it("fails when agy goes quiet past the announced delay plus the start-up margin", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("4s"));
		vi.advanceTimersByTime(4_000 + RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS - 1);
		expect(onExhausted).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 1 time, next retry in 4s"));
		track.dispose();
	});

	it("re-arms the quiet timer on each retry", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("4s"));
		vi.advanceTimersByTime(4_000);
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("7.26s"));
		vi.advanceTimersByTime(7_260 + RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS - 1);
		expect(onExhausted).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 2 times, next retry in 7.26s"));
		track.dispose();
	});

	it("never fires during the announced delay of a call that then recovers", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("15s"));
		vi.advanceTimersByTime(15_000 + RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS - 1);
		track.noteProgress();
		vi.advanceTimersByTime(10 * 60_000);
		expect(onExhausted).not.toHaveBeenCalled();
		track.dispose();
	});

	it("stops the quiet timer on dispose", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("4s"));
		track.dispose();
		vi.advanceTimersByTime(10 * 60_000);
		expect(onExhausted).not.toHaveBeenCalled();
	});

	it("parses Go durations with nanosecond precision", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("4.000000001s"));
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("7.262817364s"));
		expect(onExhausted).not.toHaveBeenCalled();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("1.5h0m0.123456789s"));
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 3 times, next retry in 5400.12s"));
		track.dispose();
	});

	it("counts a retry whose delay cannot be parsed and assumes the default delay", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry("a moment"));
		vi.advanceTimersByTime(RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS + RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS - 1);
		expect(onExhausted).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 1 time, next retry delay unknown, without a reply"));
		track.dispose();
	});

	it("counts assumed delays toward the 15 s budget", () => {
		const { track, onExhausted } = tracker();
		track.noteStderrLine(exhausted); track.noteStderrLine(retry(""));
		expect(onExhausted).not.toHaveBeenCalled();
		// 10 s + 10 s assumed > 15 s.
		track.noteStderrLine(exhausted); track.noteStderrLine(retry(""));
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("agy retried 2 times, next retry delay unknown"));
		track.dispose();
	});

	// Accepted risk, unproven live: agy is not known to echo prompts to stderr. A prompt carrying both the exact
	// 429 line and the retry line on stderr would count; anchoring on the glog prefix is not an option because
	// real stderr interleaves several glog segments on one line.
	it("counts a stderr echo of a prompt that quotes both the 429 and the retry lines", () => {
		const { track, onExhausted } = tracker();
		for (let i = 0; i < 3; i++) track.noteStderrLine(`I1114 22:07:04.000003 48213 local_connection.py:553] prompt: ${exhausted} ${retry("4s")}`);
		expect(onExhausted).toHaveBeenCalledOnce();
		track.dispose();
	});

	it("ignores other errors, bare markers, prompt text and model names", () => {
		const { track, onExhausted } = tracker();
		for (let i = 0; i < 5; i++) {
			track.noteStderrLine("I1114 22:07:04.000001 48213 local_connection.py:553] Error 503, Message: unavailable, Status: UNAVAILABLE");
			track.noteStderrLine(retry("4s"));
			track.noteStderrLine("prompt: please explain 429 RESOURCE_EXHAUSTED");
			track.noteStderrLine(exhausted);
			track.noteStderrLine("I1114 22:07:04.000002 48213 local_connection.py:553] model gemini-4-hydrogen ready");
		}
		vi.advanceTimersByTime(60_000);
		expect(onExhausted).not.toHaveBeenCalled();
		track.dispose();
	});
});

const streamEof = (attempt: number, delay: string, detail = "stream reading error: unexpected EOF") =>
	`I1114 22:07:04.512398 48213 run.go:308] Run: attempt ${attempt} failed (${detail}), retrying in ${delay}`;

describe("StreamRetryTracker", () => {
	it("tolerates two dropped-stream restarts with notes and fails on the third", () => {
		const onExhausted = vi.fn();
		const track = new StreamRetryTracker(onExhausted);
		expect(track.noteStderrLine(streamEof(1, "4s"))).toBe(
			"Antigravity restarted the model call after a dropped stream (next retry in 4s)",
		);
		expect(track.noteStderrLine(streamEof(2, "6.3s", 'request failed: Post "https://example.invalid": EOF'))).toBe(
			"Antigravity restarted the model call after a dropped stream (next retry in 6.3s)",
		);
		expect(onExhausted).not.toHaveBeenCalled();
		expect(track.noteStderrLine(streamEof(3, "15.5s"))).toBeUndefined();
		expect(onExhausted).toHaveBeenCalledExactlyOnceWith(
			"Antigravity stream dropped: the model path closed the response stream (unexpected EOF) without replying; agy restarted the model call 3 times without an answer. Retry the turn or switch to another provider.",
		);
		expect(track.noteStderrLine(streamEof(4, "25s"))).toBeUndefined();
		expect(onExhausted).toHaveBeenCalledTimes(1);
	});

	it("handles missing retry delays, resets on progress, and stops after dispose", () => {
		const onExhausted = vi.fn();
		const track = new StreamRetryTracker(onExhausted);
		expect(track.noteStderrLine("Run: attempt 1 failed (stream reading error: unexpected EOF), retrying in soon")).toBe(
			"Antigravity restarted the model call after a dropped stream (next retry delay unknown)",
		);
		track.noteStderrLine(streamEof(2, "6.3s"));
		track.noteProgress();
		track.noteStderrLine(streamEof(1, "4s"));
		track.noteStderrLine(streamEof(2, "6.3s"));
		expect(onExhausted).not.toHaveBeenCalled();
		track.dispose();
		expect(track.noteStderrLine(streamEof(3, "15.5s"))).toBeUndefined();
		expect(onExhausted).not.toHaveBeenCalled();
	});

	it("ignores telemetry EOFs and non-EOF attempt failures", () => {
		const onExhausted = vi.fn();
		const track = new StreamRetryTracker(onExhausted);
		for (let i = 0; i < 5; i++) {
			expect(track.noteStderrLine("W1114 22:07:04.000001 48213 log.go:1] Post https://play.googleapis.com/log: unexpected EOF")).toBeUndefined();
			expect(track.noteStderrLine("I1114 22:07:04.000002 48213 run.go:308] Run: attempt 1 failed (HTTP 503 unavailable), retrying in 4s")).toBeUndefined();
		}
		expect(onExhausted).not.toHaveBeenCalled();
	});
});

const precheckFinished = (reason: string) =>
	`I1125 09:01:18.087145  355050 runner.go:957] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: LLM call failed: modelAPI stream error: ${reason}"`;
const precheckFallback =
	"I1125 09:01:18.087500  355050 monitor.go:316] Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway";

describe("PrecheckFallbackTracker", () => {
	it("fires on a 429 pre-check fallback and preserves the reset duration", () => {
		const onFallback = vi.fn();
		const track = new PrecheckFallbackTracker(onFallback);
		track.noteLogLine("I1125 09:01:17.000000 1 llm_monitor.go:712] LLM Monitor sir_flash_lite: Calling LLM (model: MODEL_TIER_FLASH_LITE)");
		track.noteLogLine(precheckFinished("RESOURCE_EXHAUSTED (code 429): Your quota will reset after 80.5s."));
		expect(onFallback).not.toHaveBeenCalled();
		track.noteLogLine(precheckFallback);
		expect(onFallback).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("Your quota will reset after 80.5s."),
		);
		expect(onFallback).toHaveBeenCalledExactlyOnceWith(
			expect.stringMatching(/^Antigravity quota exceeded:/u),
		);
		expect(track.counts).toEqual({
			sirFlashLiteCalls: 1,
			severeInternalRisksCalls: 0,
			rateLimitFallbacks: 1,
			otherFallbacks: 0,
		});
	});

	it("carries compound reset durations like Resets in 1h18m40s", () => {
		const onFallback = vi.fn();
		const track = new PrecheckFallbackTracker(onFallback);
		track.noteLogLine(precheckFinished("code 429: Individual quota reached. Resets in 1h18m40s."));
		track.noteLogLine(precheckFallback);
		expect(onFallback).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining("Your quota will reset after 1h18m40s."),
		);
	});

	it("only counts non-429 fallbacks, overwritten 429s, and missing FINISHED lines", () => {
		const onFallback = vi.fn();
		const track = new PrecheckFallbackTracker(onFallback);
		// Missing FINISHED line before fallback.
		track.noteLogLine(precheckFallback);
		// 429 superseded by a 500 FINISHED before fallback.
		track.noteLogLine(precheckFinished("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted."));
		track.noteLogLine(precheckFinished("INTERNAL (code 500): Internal error encountered."));
		track.noteLogLine(precheckFallback);
		expect(onFallback).not.toHaveBeenCalled();
		expect(track.counts.rateLimitFallbacks).toBe(0);
		expect(track.counts.otherFallbacks).toBe(2);
	});

	it("consumes a 429 FINISHED at most once and ignores lines after firing", () => {
		const onFallback = vi.fn();
		const track = new PrecheckFallbackTracker(onFallback);
		track.noteLogLine(precheckFinished("RESOURCE_EXHAUSTED (code 429): Resource has been exhausted."));
		track.noteLogLine(precheckFallback);
		track.noteLogLine(precheckFallback);
		expect(onFallback).toHaveBeenCalledTimes(1);
	});
});

describe("LogFileTailer", () => {
	it("ignores prior bytes, joins split lines, and handles truncation/rotation", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-log-tail-"));
		const file = path.join(dir, "agy.log");
		const lines: string[] = [];
		try {
			fs.writeFileSync(file, "old 429 line before turn\n");
			const tailer = new LogFileTailer(file, (line) => lines.push(line), 0);
			try {
				tailer.poll();
				expect(lines).toEqual([]);

				// Split across two writes.
				fs.appendFileSync(file, "first half ");
				tailer.poll();
				expect(lines).toEqual([]);
				fs.appendFileSync(file, "second half\n");
				tailer.poll();
				expect(lines).toEqual(["first half second half"]);

				// Truncate and write shorter content.
				fs.writeFileSync(file, "after truncate\n");
				tailer.poll();
				expect(lines).toEqual(["first half second half", "after truncate"]);
			} finally {
				tailer.dispose();
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
