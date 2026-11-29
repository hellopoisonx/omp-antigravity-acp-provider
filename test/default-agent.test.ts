import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
	IDE_TOOL_PATTERN,
	prepareDefaultAgentWorkspace,
	TOOL_GATE_PATH,
	toolGateCommand,
} from "../src/acp/agent.js";
import { resolveAntigravityAcpLaunch } from "../src/acp/antigravity.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
	for (const dir of tempDirs.splice(0)) {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

function runToolGate(stdin: string, allowed: string[] = [IDE_TOOL_PATTERN]): { decision: string; reason?: string } {
	const result = spawnSync(process.execPath, [TOOL_GATE_PATH, ...allowed], {
		input: stdin,
		encoding: "utf8",
	});
	expect(result.status).toBe(0);
	return JSON.parse(result.stdout) as { decision: string; reason?: string };
}

describe("tool-gate.mjs PreToolUse hook", () => {
	it("allows matching prefix and exact tool names", () => {
		expect(runToolGate(JSON.stringify({ toolCall: { name: "mcp_ide-tools_pi_read" } }))).toEqual({
			decision: "allow",
		});
		expect(runToolGate(JSON.stringify({ toolCall: { name: "exact_tool" } }), ["exact_tool"])).toEqual({
			decision: "allow",
		});
	});

	it("denies agy native tools and fails closed on malformed or missing input", () => {
		for (const name of ["run_command", "read_file", "write_file", "edit_file", "search_web"]) {
			expect(runToolGate(JSON.stringify({ toolCall: { name } }))).toEqual({
				decision: "deny",
				reason: expect.stringContaining(name),
			});
		}
		expect(runToolGate("not-json").decision).toBe("deny");
		expect(runToolGate(JSON.stringify({})).decision).toBe("deny");
	});
});

describe("prepareDefaultAgentWorkspace", () => {
	it("writes AGENTS.md, skills.json, and hooks.json, and removes legacy custom agents", () => {
		const agentDir = makeTempDir("omp-agent-dir-");
		const appDataDir = makeTempDir("agy-appdata-");
		const projectDir = makeTempDir("project-");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

		fs.mkdirSync(path.join(appDataDir, "builtin", "skills", "future-skill"), { recursive: true });
		const initial = prepareDefaultAgentWorkspace(projectDir, {
			appDataDir,
			execPath: "/usr/bin/node",
			platform: "linux",
		});

		// Simulate a legacy custom agent left behind by an earlier version.
		const legacyAgent = path.join(initial.cwd, ".agents", "agents", "omp-bridge", "agent.md");
		fs.mkdirSync(path.dirname(legacyAgent), { recursive: true });
		fs.writeFileSync(legacyAgent, "legacy");

		const prepared = prepareDefaultAgentWorkspace(projectDir, {
			appDataDir,
			execPath: "/usr/bin/node",
			platform: "linux",
		});
		expect(prepared.cwd).toBe(initial.cwd);
		expect(prepared.env).toBeUndefined();
		expect(fs.existsSync(path.join(prepared.cwd, ".agents", "agents"))).toBe(false);

		const agentsMd = fs.readFileSync(path.join(prepared.cwd, "AGENTS.md"), "utf8");
		expect(agentsMd).toContain("Use only the provided tools.");
		expect(agentsMd).toContain(IDE_TOOL_PATTERN);

		const skills = JSON.parse(
			fs.readFileSync(path.join(prepared.cwd, ".agents", "skills.json"), "utf8"),
		) as { exclude: string[] };
		expect(skills.exclude).toContain("run-workflow");
		expect(skills.exclude).toContain("antigravity-guide");
		expect(skills.exclude).toContain("antigravity_guide");
		expect(skills.exclude).toContain("future-skill");

		const hooks = JSON.parse(
			fs.readFileSync(path.join(prepared.cwd, ".agents", "hooks.json"), "utf8"),
		) as Record<string, { PreToolUse: Array<{ matcher: string; hooks: Array<{ command: string }> }> }>;
		const command = hooks["omp-tool-gate"]?.PreToolUse[0]?.hooks[0]?.command;
		expect(command).toContain("'/usr/bin/node'");
		expect(command).toContain(`'${IDE_TOOL_PATTERN}'`);

		// Unchanged re-prepare preserves file mtime.
		const mtimeBefore = fs.statSync(path.join(prepared.cwd, "AGENTS.md")).mtimeMs;
		prepareDefaultAgentWorkspace(projectDir, { appDataDir, execPath: "/usr/bin/node", platform: "linux" });
		expect(fs.statSync(path.join(prepared.cwd, "AGENTS.md")).mtimeMs).toBe(mtimeBefore);

		// allowed: null removes hooks.json.
		prepareDefaultAgentWorkspace(projectDir, { appDataDir, allowed: null, platform: "linux" });
		expect(fs.existsSync(path.join(prepared.cwd, ".agents", "hooks.json"))).toBe(false);
	});

	it("writes a Windows batch wrapper and passes non-ASCII paths via environment", () => {
		const agentDir = makeTempDir("omp-agent-win-");
		const projectDir = makeTempDir("project-win-");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

		const prepared = prepareDefaultAgentWorkspace(projectDir, {
			appDataDir: makeTempDir("appdata-win-"),
			execPath: "C:\\Users\\测试\\node.exe",
			gatePath: "C:\\tools\\tool-gate.mjs",
			platform: "win32",
		});
		const wrapper = path.join(prepared.cwd, ".agents", "tool-gate.cmd");
		expect(fs.existsSync(wrapper)).toBe(true);
		const content = fs.readFileSync(wrapper, "utf8");
		expect(content).toContain("\"%PI_AGY_HOOK_RUNTIME%\"");
		expect(content).toContain("\"C:\\tools\\tool-gate.mjs\"");
		expect(prepared.env).toEqual({ PI_AGY_HOOK_RUNTIME: "C:\\Users\\测试\\node.exe" });
		expect(() => toolGateCommand([IDE_TOOL_PATTERN], { platform: "win32", wrapper: "C:\\bad&path\\gate.cmd" })).toThrow();
	});
});

describe("resolveAntigravityAcpLaunch for agy CLI", () => {
	it("runs agy on its default agent without --agent or --add-dir", () => {
		const binDir = makeTempDir("fake-agy-bin-");
		const agyBin = path.join(binDir, process.platform === "win32" ? "agy.exe" : "agy");
		fs.writeFileSync(agyBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		vi.stubEnv("AGY_ACP_BIN", agyBin);

		const launch = resolveAntigravityAcpLaunch({
			autoApprove: true,
			ideMcpPort: 41234,
			logFile: "/tmp/test-agy.log",
		});
		expect(launch.command).toBe(agyBin);
		expect(launch.args).toEqual([
			"acp",
			"--app_data_dir=antigravity-acp",
			"--include-default-customizations=false",
			"--log-file",
			"/tmp/test-agy.log",
			"--ide-mcp-port",
			"41234",
			"--dangerously-skip-permissions",
		]);
		expect(launch.args).not.toContain("--agent");
		expect(launch.args).not.toContain("--add-dir");
	});
});
