// agy's PreToolUse hook for a session on agy's default agent (agent.ts).
// agy invokes this before every tool call with the call as JSON on stdin; the
// arguments are allowed tool names, a trailing * matching a prefix. Any other
// call is denied so agy fails it without running it.
// Zero non-builtin imports: agy runs this on every tool call.
import fs from "node:fs";

const allowed = process.argv.slice(2);
let name = "";
try {
	const input = JSON.parse(fs.readFileSync(0, "utf8"));
	if (typeof input?.toolCall?.name === "string") name = input.toolCall.name;
} catch {
	// Fail closed on unreadable or malformed hook input.
}
const ok =
	name.length > 0 &&
	allowed.some((pattern) =>
		pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
	);
process.stdout.write(
	JSON.stringify(
		ok
			? { decision: "allow" }
			: {
				decision: "deny",
				reason: `${name || "This tool"} is turned off in this session. Use only the tools you were given.`,
			},
	),
);
