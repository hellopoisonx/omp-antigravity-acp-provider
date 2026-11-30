import fs from "node:fs";

const UNIT_MS: Record<string, number> = { day: 86_400_000, hour: 3_600_000, minute: 60_000, second: 1_000 };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// agy replies with this fixed notice, without usage, when the account's quota is exhausted.
const NOTICE = new RegExp(
	"(?:^|\\n)Usage Limit Reached\\n\\nYou have reached your current quota for this period\\." +
	"(?: Your limit will reset (?:in ((?:\\d+ (?:day|hour|minute|second)s?(?:, )?)+)" +
	`|on (${MONTHS.join("|")}) (\\d{1,2}), (\\d{4}) (\\d{2}):(\\d{2}) UTC)\\.)?$`,
	"u",
);

export function quotaExhaustion(text: string, now = Date.now()): { resetAt?: string } | undefined {
	const match = NOTICE.exec(text.trim());
	if (!match) return undefined;
	const [, relative, month, day, year, hours, minutes] = match;
	if (relative) {
		let ms = 0;
		for (const [, count, unit] of relative.matchAll(/(\d+) (day|hour|minute|second)/gu)) ms += Number(count) * UNIT_MS[unit!]!;
		return { resetAt: new Date(now + ms).toISOString() };
	}
	if (month) return { resetAt: new Date(Date.UTC(Number(year), MONTHS.indexOf(month), Number(day), Number(hours), Number(minutes))).toISOString() };
	return {};
}

const UNAUTH_CORE = "⚠ UNAUTHENTICATED (code 401)";
const AUTH_EXPIRED_CORE = "⚠ Authentication expired. Please log back in.";

function matchesAuthBannerLine(line: string): boolean {
	return (
		line === AUTH_EXPIRED_CORE ||
		line === UNAUTH_CORE ||
		line.startsWith(`${UNAUTH_CORE}:`) ||
		line.startsWith(`${UNAUTH_CORE} `)
	);
}

/** Matches agy's standalone auth-failure ending line (nothing non-whitespace follows).
 * Returns the banner text without its leading "⚠ " marker. */
export function unauthenticatedEnding(text: string): string | undefined {
	const trimmed = text.trimEnd();
	if (!trimmed) return undefined;
	const newline = trimmed.lastIndexOf("\n");
	const line = (newline >= 0 ? trimmed.slice(newline + 1) : trimmed).replace(/\r$/u, "");
	return matchesAuthBannerLine(line) ? line.slice(2).trim() : undefined;
}

function mightBeAuthEndingTail(tail: string): boolean {
	const body = tail.replace(/^[\r\n]+/u, "");
	if (!body) return true;
	const newline = body.indexOf("\n");
	if (newline >= 0) {
		const firstLine = body.slice(0, newline).replace(/\r$/u, "");
		const rest = body.slice(newline + 1);
		return rest.trim().length === 0 && matchesAuthBannerLine(firstLine);
	}
	const line = body.replace(/\r$/u, "");
	return (
		UNAUTH_CORE.startsWith(line) ||
		AUTH_EXPIRED_CORE.startsWith(line) ||
		line.startsWith(`${UNAUTH_CORE}:`) ||
		line.startsWith(`${UNAUTH_CORE} `)
	);
}

/** Buffers a potential trailing agy auth-failure banner across text chunks so a
 * clean turn can retry on a fresh process before emitting anything to Pi. */
export class AuthBannerHold {
	private held = "";
	private atLineStart = true;

	push(delta: string): string {
		if (!delta) return "";
		const buf = this.held + delta;
		this.held = "";
		let split = -1;
		if (this.atLineStart && mightBeAuthEndingTail(buf)) {
			split = 0;
		} else {
			for (let i = 0; i < buf.length; i++) {
				if (buf[i] !== "\n") continue;
				const start = i > 0 && buf[i - 1] === "\r" ? i - 1 : i;
				if (mightBeAuthEndingTail(buf.slice(start))) {
					split = start;
					break;
				}
			}
		}
		if (split < 0) {
			this.atLineStart = buf.endsWith("\n");
			return buf;
		}
		const emit = buf.slice(0, split);
		this.held = buf.slice(split);
		if (emit) this.atLineStart = emit.endsWith("\n");
		return emit;
	}

	consumeAuthEnding(): string | undefined {
		const ending = unauthenticatedEnding(this.held);
		if (ending) {
			this.held = "";
			this.atLineStart = true;
		}
		return ending;
	}

	flush(): string {
		const out = this.held;
		this.held = "";
		if (out) this.atLineStart = out.endsWith("\n");
		return out;
	}

	reset(): void {
		this.held = "";
		this.atLineStart = true;
	}
}

/** agy retries a model-path 429 forever, logging only to stderr: no update and no reply.
 * Tolerate this many retries per inference before failing the prompt. */
export const RESOURCE_EXHAUSTED_MAX_RETRIES = 2;
/** Total retry delay agy may announce per inference before failing. */
export const RESOURCE_EXHAUSTED_GRACE_MS = 15_000;
/** After a retry, agy logs nothing more if the call succeeds, so silence alone cannot tell recovery from a hang.
 * Each retry therefore allows its announced delay plus this margin for the model to start streaming. */
export const RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS = 30_000;
/** Delay assumed for a retry whose announced delay cannot be parsed. */
export const RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS = 10_000;
/** agy restarts a model call whose response stream died, logging only to stderr as well. A third
 * attempt can still answer, so two restarts are tolerated per inference. */
export const STREAM_RETRY_MAX_RETRIES = 2;
const API_ERROR = /\bError \d{3}, Message: /u;
const EXHAUSTED = /\bError 429, Message: .*, Status: RESOURCE_EXHAUSTED\b/u;
// The delay is Go's time.Duration.String(), e.g. "4s", "7.262817364s", "1m2.5s"; it stays optional so a
// format change still counts the retry.
const RETRY = /\bEncountered retryable api error\. retrying in\b(?: ((?:\d+(?:\.\d+)?(?:h|ms|m|s|us|µs|ns))+))?/u;
// agy's own loop restarts the call, e.g. "Run: attempt 1 failed (stream reading error: unexpected EOF),
// retrying in 4s" and "Run: attempt 2 failed (request failed: Post \"...\": EOF), retrying in 6.3s".
const STREAM_RETRY =
	/\bRun: attempt \d+ failed \(.*?(?:unexpected )?EOF\), retrying in\b(?: ((?:\d+(?:\.\d+)?(?:h|ms|m|s|us|µs|ns))+))?/u;
const DURATION_MS: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1_000, ms: 1, us: 1e-3, "µs": 1e-3, ns: 1e-6 };

function parseDurationMs(text: string | undefined): number | undefined {
	if (!text) return undefined;
	let ms = 0;
	for (const [, count, unit] of text.matchAll(/(\d+(?:\.\d+)?)(h|ms|m|s|us|µs|ns)/gu)) ms += Number(count) * DURATION_MS[unit!]!;
	return ms;
}

function describeRetryDelay(delayMs: number | undefined): string {
	return delayMs === undefined ? "next retry delay unknown" : `next retry in ${Number((delayMs / 1_000).toFixed(2))}s`;
}

/** Counts 429 RESOURCE_EXHAUSTED retries from agy's stderr; only a retry that follows the
 * exact 429 error counts, so prompt text, model names and other retryable errors do not. */
export class ResourceExhaustionTracker {
	private exhausted = false;
	private retries = 0;
	private nextDelayMs: number | undefined;
	private waitedMs = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private done = false;

	constructor(private readonly onExhausted: (message: string) => void) { }

	/** Counts one retry and returns the note the provider shows, so a silent turn still moves. */
	noteStderrLine(line: string): string | undefined {
		if (this.done) return undefined;
		// Each retry follows its own error line; another API error supersedes a 429.
		if (API_ERROR.test(line)) this.exhausted = EXHAUSTED.test(line);
		const retry = RETRY.exec(line);
		if (!retry || !this.exhausted) return undefined;
		this.exhausted = false;
		this.retries += 1;
		this.nextDelayMs = parseDurationMs(retry[1]);
		const delayMs = this.nextDelayMs ?? RESOURCE_EXHAUSTED_UNKNOWN_DELAY_MS;
		this.waitedMs += delayMs;
		if (this.retries > RESOURCE_EXHAUSTED_MAX_RETRIES || this.waitedMs > RESOURCE_EXHAUSTED_GRACE_MS) {
			this.fire();
			return undefined;
		}
		this.clearTimer();
		this.timer = setTimeout(() => this.fire(), delayMs + RESOURCE_EXHAUSTED_STARTUP_MARGIN_MS);
		this.timer.unref?.();
		return `Antigravity restarted the model call after HTTP 429 RESOURCE_EXHAUSTED (${describeRetryDelay(this.nextDelayMs)})`;
	}

	/** The model answered: earlier retries recovered. */
	noteProgress(): void {
		if (this.done) return;
		this.exhausted = false;
		this.retries = 0;
		this.waitedMs = 0;
		this.clearTimer();
	}

	dispose(): void {
		this.done = true;
		this.clearTimer();
	}

	private fire(): void {
		this.dispose();
		const times = this.retries === 1 ? "time" : "times";
		const next = describeRetryDelay(this.nextDelayMs);
		// "quota exceeded" makes Pi's isRetryableAssistantError return false despite "429" and "rate limit".
		this.onExhausted(
			"Antigravity quota exceeded: the model path refused requests with HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); " +
			`agy retried ${this.retries} ${times}, ${next}, without a reply. ` +
			"Retry later or switch to another provider.",
		);
	}

	private clearTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}

/** Counts the model calls agy restarts after its response stream dies. Each restart logs one
 * stderr line and emits nothing over ACP, so the count is the only progress the turn shows. */
export class StreamRetryTracker {
	private retries = 0;
	private done = false;

	constructor(private readonly onExhausted: (message: string) => void) { }

	/** Counts one restart and returns the note the provider shows, so a silent turn still moves. */
	noteStderrLine(line: string): string | undefined {
		if (this.done) return undefined;
		const retry = STREAM_RETRY.exec(line);
		if (!retry) return undefined;
		this.retries += 1;
		if (this.retries > STREAM_RETRY_MAX_RETRIES) {
			this.fire();
			return undefined;
		}
		// shortcut: a live restart logs its next attempt, so counting lines is the clock; total
		// silence stays the idle watchdog's job.
		return `Antigravity restarted the model call after a dropped stream (${describeRetryDelay(parseDurationMs(retry[1]))})`;
	}

	/** The model answered: earlier restarts recovered. */
	noteProgress(): void {
		if (this.done) return;
		this.retries = 0;
	}

	dispose(): void {
		this.done = true;
	}

	private fire(): void {
		this.dispose();
		const times = this.retries === 1 ? "time" : "times";
		this.onExhausted(
			"Antigravity stream dropped: the model path closed the response stream (unexpected EOF) without replying; " +
			`agy restarted the model call ${this.retries} ${times} without an answer. ` +
			"Retry the turn or switch to another provider.",
		);
	}
}

const GLOG_PREFIX = /^[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]\s*/u;
const PRECHECK_QUOTA_DETAIL = /QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|\bcode 429\b/iu;
const PRECHECK_RESET = /(?:quota will reset after|resets in)\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/iu;
const MONITOR_CALL = /^LLM Monitor (sir_flash_lite|severe_internal_risks_agy): Calling LLM(?:\s|$)/u;
const PRECHECK_FALLBACK = /(?:^|: )parent sir_flash_lite failed(?:, running it anyway)?\s*$/u;

export interface SafetyMonitorCounts {
	sirFlashLiteCalls: number;
	severeInternalRisksCalls: number;
	rateLimitFallbacks: number;
	otherFallbacks: number;
}

/**
 * Tracks agy's safety pre-check (`sir_flash_lite`) fallback lines.
 *
 * When `sir_flash_lite` itself fails with HTTP 429 / RESOURCE_EXHAUSTED, agy
 * falls back to the large review model (`severe_internal_risks_agy`) on every
 * following step, rapidly draining 5-hour/weekly quota
 * (google-antigravity/antigravity-cli#1886). Canceling the turn on a 429
 * pre-check fallback stops that amplification; non-429 failures (e.g. 500) or
 * fallbacks with no preceding FINISHED line are only counted.
 */
export class PrecheckFallbackTracker {
	readonly counts: SafetyMonitorCounts = {
		sirFlashLiteCalls: 0,
		severeInternalRisksCalls: 0,
		rateLimitFallbacks: 0,
		otherFallbacks: 0,
	};
	private precheckRateLimit: string | undefined;
	private done = false;

	constructor(private readonly onRateLimitFallback: (message: string) => void) { }

	noteLogLine(line: string): void {
		if (this.done) return;
		const message = line.replace(GLOG_PREFIX, "").trimEnd();
		if (!message) return;
		const call = MONITOR_CALL.exec(message);
		if (call) {
			if (call[1] === "sir_flash_lite") this.counts.sirFlashLiteCalls += 1;
			else this.counts.severeInternalRisksCalls += 1;
			return;
		}
		if (message.startsWith("Monitor sir_flash_lite FINISHED:")) {
			this.precheckRateLimit = PRECHECK_QUOTA_DETAIL.test(message) ? message : undefined;
			return;
		}
		// shortcut: interleaved FINISHED and fallback lines from parallel tools can pair incorrectly; correlate by tool call if real logs show interleaving.
		if (PRECHECK_FALLBACK.test(message)) {
			if (this.precheckRateLimit) {
				const detail = this.precheckRateLimit;
				this.precheckRateLimit = undefined;
				this.counts.rateLimitFallbacks += 1;
				const resetMatch = PRECHECK_RESET.exec(detail);
				const reset = resetMatch?.[1] && /\d/u.test(resetMatch[1]) ? resetMatch[1] : undefined;
				const suffix = reset ? ` Your quota will reset after ${reset}.` : "";
				this.dispose();
				// "quota exceeded" keeps Pi from retrying immediately while the pre-check is rate limited.
				this.onRateLimitFallback(
					`Antigravity quota exceeded: agy safety pre-check (sir_flash_lite) was rate limited (HTTP 429) and fell back to the large review model.${suffix} Retry later or switch to another provider.`,
				);
			} else {
				this.counts.otherFallbacks += 1;
			}
		}
	}

	dispose(): void {
		this.done = true;
		this.precheckRateLimit = undefined;
	}
}

const LOG_TAIL_POLL_MS = 500;
const LOG_TAIL_CHUNK_BYTES = 64 * 1024;
const LOG_TAIL_PARTIAL_LIMIT = 16 * 1024;

/** Incrementally reads only lines appended to a log file after construction. */
export class LogFileTailer {
	private offset = 0;
	private ino: number | undefined;
	private partial = "";
	private timer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(
		private readonly filePath: string,
		private readonly onLine: (line: string) => void,
		pollMs = LOG_TAIL_POLL_MS,
	) {
		try {
			const stat = fs.statSync(filePath);
			this.offset = stat.size;
			this.ino = stat.ino;
		} catch {
			// File may not be created until agy writes its first log entry.
		}
		if (pollMs > 0) {
			this.timer = setInterval(() => this.poll(), pollMs);
			this.timer.unref?.();
		}
	}

	poll(): void {
		if (this.disposed) return;
		let stat: fs.Stats;
		try {
			stat = fs.statSync(this.filePath);
		} catch {
			return;
		}
		// shortcut: same-inode rewrite that ends at the exact previous size is not detected.
		if ((this.ino !== undefined && stat.ino !== this.ino) || stat.size < this.offset) {
			this.offset = 0;
			this.partial = "";
		}
		this.ino = stat.ino;
		if (stat.size <= this.offset) return;
		let fd: number | undefined;
		try {
			fd = fs.openSync(this.filePath, "r");
			let remaining = stat.size - this.offset;
			const buffer = Buffer.allocUnsafe(Math.min(remaining, LOG_TAIL_CHUNK_BYTES));
			let text = this.partial;
			while (remaining > 0 && !this.disposed) {
				const toRead = Math.min(remaining, buffer.length);
				const read = fs.readSync(fd, buffer, 0, toRead, this.offset);
				if (read <= 0) break;
				this.offset += read;
				remaining -= read;
				text += buffer.subarray(0, read).toString("utf8");
				const lines = text.split("\n");
				text = lines.pop()!.slice(-LOG_TAIL_PARTIAL_LIMIT);
				for (const line of lines) {
					if (this.disposed) break;
					this.onLine(line);
				}
			}
			this.partial = text;
		} catch {
			// Ignore transient file read errors during rotation or shutdown.
		} finally {
			if (fd !== undefined) {
				try {
					fs.closeSync(fd);
				} catch {
					// Ignore close error.
				}
			}
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}
}
