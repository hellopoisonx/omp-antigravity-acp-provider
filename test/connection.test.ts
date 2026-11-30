import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { AntigravityAcpConnection } from "../src/acp/connection.js";
import { AntigravityAcpError } from "../src/acp/errors.js";
import { findSessionSelector, sessionModels, sessionModes } from "../src/acp/session-state.js";

const fakeAgent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url));

describe("AntigravityAcpConnection", () => {
	it("ignores known browser-launch stdout noise", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "browser-noise"],
		});
		try {
			await expect(connection.initialize()).resolves.toMatchObject({
				agentInfo: { name: "fake-gemini" },
			});
			expect(connection.process.ignoredStdoutNoiseLines).toBe(1);
		} finally {
			await connection.close();
		}
	});

	it("opens a session with only native-workflow tool filter in `_meta`: the tool channel is argv", async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-modern-"));
		const log = path.join(directory, "agent.log");
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "agy-modern"],
			env: { ...process.env, FAKE_AGENT_LOG_FILE: log },
		});
		try {
			// agy >= 1.5.3 stops advertising mcpCapabilities.http; the bridge no
			// longer depends on it, because tools flow through --ide-mcp-port.
			expect((await connection.initialize()).agentCapabilities?.mcpCapabilities?.http).toBeUndefined();
			await connection.newSession(process.cwd());
			const created = fs.readFileSync(log, "utf8").trim().split("\n")
				.map((line) => JSON.parse(line) as { method: string; params?: { mcpServers?: unknown; _meta?: unknown } })
				.find((entry) => entry.method === "session/new");
			expect(created?.params?.mcpServers).toEqual([]);
			expect(created?.params?._meta).toEqual({ antigravity: { disabledTools: ["run_workflow"] } });
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
			await connection.close();
		}
	});

	it("marks the connection closed immediately upon close() even while the child process is alive", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
		});
		const realClose = connection.process.close.bind(connection.process);
		let releaseClose!: () => void;
		const closeGate = new Promise<void>((resolve) => {
			releaseClose = resolve;
		});
		connection.process.close = async () => {
			await closeGate;
			await realClose();
		};
		try {
			await connection.initialize();
			expect(connection.closed).toBe(false);
			const closing = connection.close();
			expect(connection.closed).toBe(true);
			expect(connection.process.alive).toBe(true);
			releaseClose();
			await closing;
			expect(connection.process.alive).toBe(false);
		} finally {
			releaseClose?.();
			await realClose();
		}
	});

	it("marks the connection closed on protocol error", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
			expect(connection.closed).toBe(true);
		} finally {
			await connection.close();
		}
	});

	it("rejects malformed output without an unhandled SDK receive rejection", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "malformed-output"],
			initializeTimeoutMs: 5_000,
		});
		try {
			await expect(connection.initialize()).rejects.toThrow("malformed JSON");
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});

	it("rejects promptly and quietly when the agent exits before a request", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "exit-after-initialize"],
			operationTimeoutMs: 5_000,
		});
		try {
			await connection.initialize();
			await connection.process.exited;
			const started = Date.now();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).not.toContain("write after end");
			expect(Date.now() - started).toBeLessThan(500);
			expect(
				errorSpy.mock.calls.some((call) => String(call[0]).includes("ACP write error")),
			).toBe(false);
		} finally {
			errorSpy.mockRestore();
			await connection.close();
		}
	});

	it("reports a session timeout without leaking an unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (error: unknown) => unhandled.push(error);
		process.on("unhandledRejection", onUnhandled);
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "session-timeout"],
			operationTimeoutMs: 25,
		});
		try {
			await connection.initialize();
			await expect(connection.newSession(process.cwd())).rejects.toThrow(
				"Antigravity ACP session/new timed out after 25ms",
			);
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await connection.close();
		}
	});

	it("includes safe structured details in ACP errors", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "internal-error"],
		});
		try {
			await connection.initialize();
			const error = await connection.newSession(process.cwd()).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Internal error: Permission denied: localharness_external",
			);
			expect((error as Error).message).toContain("api_key=<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	it("uses stable grouped config options for discovery, model/mode selection and restoration", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "config-options"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			expect(session.models).toBeUndefined();
			expect(sessionModels(session)?.availableModels).toEqual([
				{ modelId: "auto", name: "Auto" }, { modelId: "gemini-test", name: "Gemini Test" },
			]);
			await connection.setModel(session.sessionId, "gemini-test");
			await connection.setMode(session.sessionId, "yolo");
			const resumed = await connection.resumeSession(session.sessionId, process.cwd());
			expect(sessionModels(resumed)?.currentModelId).toBe("gemini-test");
			expect(sessionModes(resumed)?.currentModeId).toBe("yolo");
			const loaded = await connection.loadSession(session.sessionId, process.cwd());
			expect(sessionModels(loaded)?.currentModelId).toBe("gemini-test");
		} finally {
			await connection.close();
		}
	});

	it("rejects when changing the base model removes the thought_level selector before effort can be confirmed", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent, "config-options-disappearing-thought"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await expect(connection.setModel(session.sessionId, "gemini-test-low")).rejects.toThrow(
				"Antigravity did not confirm the requested thought_level selection",
			);
		} finally {
			await connection.close();
		}
	});

	it("sends the base model id and the tier on the server's own selector", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "effort-selector"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await connection.setModel(session.sessionId, "gemini-test-low");
			const state = connection.getSessionState(session.sessionId);
			expect(sessionModels(state)?.currentModelId).toBe("gemini-test-low");
			expect(findSessionSelector(state, "thought_level")?.currentValue).toBe("low");
		} finally {
			await connection.close();
		}
	});

	it("falls back to the draft set_model when the model selector ignores the id", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent), command: process.execPath, args: [fakeAgent, "legacy-set-model"],
		});
		try {
			const session = await connection.newSession(process.cwd());
			await connection.setModel(session.sessionId, "gemini-test-high");
			const resumed = await connection.resumeSession(session.sessionId, process.cwd());
			expect(sessionModels(resumed)?.currentModelId).toBe("gemini-test-high");
		} finally {
			await connection.close();
		}
	});

	it.each(["stream progress", "native work"])("keeps an active %s turn alive beyond the idle budget", async (text) => {
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], env: { ...process.env, FAKE_PROGRESS_STEP_MS: "60" }, promptIdleTimeoutMs: 300, promptWorkIdleTimeoutMs: 1500
		});
		try {
			const session = await connection.newSession(process.cwd());
			expect((await connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text }] })).stopReason).toBe("end_turn");
			expect(connection.process.alive).toBe(true);
		} finally { await connection.close(); }
	});

	it("bounds native tools that never report completion", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], promptIdleTimeoutMs: 300, promptWorkIdleTimeoutMs: 600
		});
		try {
			const session = await connection.newSession(process.cwd());
			await expect(connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "native stuck" }] })).rejects.toThrow("no tool/permission progress for 600ms");
			await connection.process.exited;
			expect(connection.process.alive).toBe(false);
		} finally { await connection.close(); }
	});

	it("holds a parked Pi call until release, then detects a silent prompt", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent], promptIdleTimeoutMs: 100, promptWorkIdleTimeoutMs: 1000
		});
		try {
			const session = await connection.newSession(process.cwd());
			const pending = connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hang" }] });
			const rejection = expect(pending).rejects.toThrow("no progress for 100ms");
			const release = connection.holdPromptWatchdog(session.sessionId);
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(connection.process.alive).toBe(true);
			release(); release(); await rejection;
		} finally { await connection.close(); }
	});

	it("surfaces redacted stderrTail on prompt watchdog and operation timeouts", async () => {
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			promptIdleTimeoutMs: 40,
		});
		try {
			await connection.initialize();
			const session = await connection.newSession(process.cwd());
			connection.process.child.stderr.push(
				"WARNING: System step error (HTTP 502): The model is currently unreachable. api_key=AIza1234567890abcdefghijkl\n",
			);
			const error = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hang" }],
			}).catch((cause: unknown) => cause);
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toContain(
				"Antigravity ACP session/prompt timed out: no progress for 40ms: WARNING: System step error (HTTP 502): The model is currently unreachable.",
			);
			expect((error as Error).message).toContain("<redacted>");
			expect((error as Error).message).not.toContain("AIza1234567890abcdefghijkl");
		} finally {
			await connection.close();
		}
	});

	describe("when agy silently retries 429 RESOURCE_EXHAUSTED", () => {
		const exhaustedAgent = (stepMs = 20) => new AntigravityAcpConnection({
			cwd: process.cwd(), command: process.execPath,
			args: [fakeAgent, "resource-exhausted"], env: { ...process.env, FAKE_RETRY_STEP_MS: String(stepMs) }
		});
		const prompt = (connection: AntigravityAcpConnection, sessionId: string, text: string, signal?: AbortSignal) =>
			connection.prompt({ sessionId, prompt: [{ type: "text", text }] }, signal);

		it("fails the prompt fast with a redacted quota error", async () => {
			const connection = exhaustedAgent();
			try {
				const session = await connection.newSession(process.cwd());
				const started = Date.now();
				const error = await prompt(connection, session.sessionId, "Reply with exactly: PONG").catch((cause: unknown) => cause);
				expect(Date.now() - started).toBeLessThan(2_000);
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("quota");
				expect((error as Error).message).toBe(
					"Antigravity quota exceeded: the model path refused requests with HTTP 429 RESOURCE_EXHAUSTED (rate limit or entitlement); agy retried 3 times, next retry in 10.74s, without a reply. Retry later or switch to another provider.",
				);
				await connection.process.exited;
				expect(connection.process.alive).toBe(false);
				expect(connection.process.stderrTail).toContain("access_token=<redacted>");
				expect(connection.process.stderrTail).not.toContain("ya29.fake-secret-access-token");
			} finally { await connection.close(); }
		});

		it.each([
			"retries 1",
			"retries 2",
			"retries 0 with the model name on stderr",
			"echo Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED retries 0",
		])("completes a turn that recovers: %s", async (text) => {
			const updates: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, text)).stopReason).toBe("end_turn");
				expect(updates).toEqual(["agent_message_chunk"]);
				expect(connection.process.alive).toBe(true);
			} finally { await connection.close(); }
		});

		it("starts the retry count over once the model streams an update", async () => {
			const updates: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "retries 2 progress")).stopReason).toBe("end_turn");
				expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
			} finally { await connection.close(); }
		});

		it("starts the retry count over once agy asks for permission", async () => {
			const updates: string[] = [];
			let permissions = 0;
			const connection = exhaustedAgent();
			connection.setHandlers({
				onUpdate: (notification) => { updates.push(notification.update.sessionUpdate); },
				onPermission: async () => { permissions++; return { outcome: { outcome: "selected", optionId: "allow-once" } }; },
			});
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "retries 2 permission")).stopReason).toBe("end_turn");
				expect(permissions).toBe(1);
				expect(updates).toEqual(["agent_message_chunk"]);
			} finally { await connection.close(); }
		});

		it("still cancels and closes an unresponsive agent within the abort grace", async () => {
			const connection = exhaustedAgent(1_000);
			const controller = new AbortController();
			try {
				const session = await connection.newSession(process.cwd());
				const pending = prompt(connection, session.sessionId, "Reply with exactly: PONG", controller.signal);
				await new Promise((resolve) => setTimeout(resolve, 1_100));
				const started = Date.now();
				controller.abort();
				const error = await pending.catch((cause: unknown) => cause);
				expect((error as AntigravityAcpError).code).toBe("aborted");
				await connection.process.exited;
				expect(Date.now() - started).toBeLessThan(3_500);
				expect(connection.process.alive).toBe(false);
			} finally { await connection.close(); }
		});

		it("emits retry notes and fails fast on repeated dropped-stream EOF retries", async () => {
			const notes: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onRetryNote: (_sessionId, note) => { notes.push(note); } });
			try {
				const session = await connection.newSession(process.cwd());
				const error = await prompt(connection, session.sessionId, "stream-eof").catch((cause: unknown) => cause);
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("model");
				expect((error as Error).message).toMatch(/^Antigravity stream dropped:/u);
				expect(notes).toEqual([
					"Antigravity restarted the model call after a dropped stream (next retry in 4s)",
					"Antigravity restarted the model call after a dropped stream (next retry in 7.26s)",
				]);
				await connection.process.exited;
				expect(connection.process.alive).toBe(false);
			} finally { await connection.close(); }
		});

		it("recovers after two dropped-stream EOF retries", async () => {
			const notes: string[] = [];
			const connection = exhaustedAgent();
			connection.setHandlers({ onRetryNote: (_sessionId, note) => { notes.push(note); } });
			try {
				const session = await connection.newSession(process.cwd());
				expect((await prompt(connection, session.sessionId, "stream-eof retries 2")).stopReason).toBe("end_turn");
				expect(notes).toHaveLength(2);
				expect(connection.process.alive).toBe(true);
			} finally { await connection.close(); }
		});

		it("cancels and fails fast when the tailed agy log shows a 429 safety pre-check fallback", async () => {
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-precheck-log-"));
			const logFile = path.join(directory, "agy.log");
			// Pre-existing 429 before the prompt starts must be ignored.
			fs.writeFileSync(
				logFile,
				'I1125 09:00:00.000000 1 runner.go:957] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: RESOURCE_EXHAUSTED (code 429)"\n' +
				"I1125 09:00:00.001000 1 monitor.go:316] Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway\n",
			);
			const connection = new AntigravityAcpConnection({
				cwd: path.dirname(fakeAgent),
				command: process.execPath,
				args: [fakeAgent, "resource-exhausted"],
				env: { ...process.env, FAKE_RETRY_STEP_MS: "5000" },
				logFile,
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const session = await connection.newSession(process.cwd());
				const pending = prompt(connection, session.sessionId, "Reply with exactly: PONG");
				timer = setTimeout(() => {
					fs.appendFileSync(
						logFile,
						'I1125 09:01:18.087145 355050 runner.go:957] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: RESOURCE_EXHAUSTED (code 429): Your quota will reset after 42.5s."\n' +
						"I1125 09:01:18.087500 355050 monitor.go:316] Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway\n",
					);
				}, 80);
				const error = await pending.catch((cause: unknown) => cause);
				expect(error).toBeInstanceOf(AntigravityAcpError);
				expect((error as AntigravityAcpError).code).toBe("quota");
				expect((error as Error).message).toContain("sir_flash_lite");
				expect((error as Error).message).toContain("Your quota will reset after 42.5s.");
				await connection.process.exited;
				expect(connection.process.alive).toBe(false);
			} finally {
				if (timer) clearTimeout(timer);
				await connection.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});

		it("keeps the turn running on a 429 safety pre-check fallback when AGY_BRIDGE_PRECHECK_CANCEL=0", async () => {
			const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agy-precheck-skip-"));
			const logFile = path.join(directory, "agy.log");
			fs.writeFileSync(logFile, "");
			const previous = process.env.AGY_BRIDGE_PRECHECK_CANCEL;
			process.env.AGY_BRIDGE_PRECHECK_CANCEL = "0";
			const connection = new AntigravityAcpConnection({
				cwd: path.dirname(fakeAgent),
				command: process.execPath,
				args: [fakeAgent, "resource-exhausted"],
				env: { ...process.env, FAKE_RETRY_STEP_MS: "250" },
				logFile,
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const session = await connection.newSession(process.cwd());
				const pending = prompt(connection, session.sessionId, "retries 1");
				timer = setTimeout(() => {
					fs.appendFileSync(
						logFile,
						'I1125 09:01:18.087145 355050 runner.go:957] Monitor sir_flash_lite FINISHED: triggered=false, reason="Failed: RESOURCE_EXHAUSTED (code 429): Your quota will reset after 42.5s."\n' +
						"I1125 09:01:18.087500 355050 monitor.go:316] Monitor severe_internal_risks_agy: parent sir_flash_lite failed, running it anyway\n",
					);
				}, 40);
				expect((await pending).stopReason).toBe("end_turn");
				expect(connection.process.alive).toBe(true);
			} finally {
				if (timer) clearTimeout(timer);
				if (previous === undefined) delete process.env.AGY_BRIDGE_PRECHECK_CANCEL;
				else process.env.AGY_BRIDGE_PRECHECK_CANCEL = previous;
				await connection.close();
				fs.rmSync(directory, { recursive: true, force: true });
			}
		});
	});

	it("rejects invalid inactivity options before starting a child", () => {
		expect(() => new AntigravityAcpConnection({ cwd: process.cwd(), command: process.execPath, args: [fakeAgent], promptIdleTimeoutMs: Infinity })).toThrow(RangeError);
	});

	it("uses the official SDK against a real child process", async () => {
		const updates: string[] = [];
		const connection = new AntigravityAcpConnection({
			cwd: path.dirname(fakeAgent),
			command: process.execPath,
			args: [fakeAgent],
			handlers: {
				onUpdate: (notification) => {
					updates.push(notification.update.sessionUpdate);
				},
			},
		});
		try {
			const initialize = await connection.initialize();
			expect(initialize.agentInfo?.name).toBe("fake-gemini");
			await connection.authenticate({ methodId: "api", _meta: { "api-key": "secret" } });
			const session = await connection.newSession(process.cwd());
			expect(session.models?.availableModels).toHaveLength(2);
			await connection.setModel(session.sessionId, "gemini-test");
			const response = await connection.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hello" }],
			});
			expect(response.stopReason).toBe("end_turn");
			expect(updates).toEqual(["agent_thought_chunk", "agent_message_chunk"]);
		} finally {
			await connection.close();
		}
		expect(connection.process.alive).toBe(false);
	});
});
