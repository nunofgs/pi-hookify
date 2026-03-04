/**
 * pi-hookify — Hook enforcement extension for pi coding agent
 *
 * Creates and enforces shell-command hooks that run before/after tool calls.
 * If a hook command exits non-zero, the operation is blocked.
 *
 * Usage:
 *   /hookify Don't allow git push -f
 *   /hookify-list
 *   /hookify-remove
 *   /hookify-toggle
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { StringEnum } from "@mariozechner/pi-ai";
import * as fs from "node:fs";
import * as path from "node:path";
import { execFile } from "node:child_process";

// ─── Configuration ──────────────────────────────────────────────────────────

const HOOKS_DIR = path.join(process.env.HOME || "", ".pi", "hookify");
const HOOKS_FILE = path.join(HOOKS_DIR, "hooks.json");
const HOOK_TIMEOUT_MS = 10_000;

// ─── Types ──────────────────────────────────────────────────────────────────

interface Hook {
	id: string;
	description: string;
	event: "tool_call" | "tool_result";
	matcher: string;
	command: string;
	enabled: boolean;
}

interface HooksConfig {
	hooks: Hook[];
}

// ─── Storage helpers ────────────────────────────────────────────────────────

function loadHooks(): HooksConfig {
	try {
		if (fs.existsSync(HOOKS_FILE)) {
			return JSON.parse(fs.readFileSync(HOOKS_FILE, "utf-8"));
		}
	} catch {
		// Corrupt file — start fresh
	}
	return { hooks: [] };
}

function saveHooks(config: HooksConfig): void {
	fs.mkdirSync(HOOKS_DIR, { recursive: true });
	fs.writeFileSync(HOOKS_FILE, JSON.stringify(config, null, 2));
}

// ─── Hook execution helpers ─────────────────────────────────────────────────

function matchesTool(matcher: string, toolName: string): boolean {
	if (matcher === "*" || matcher === ".*") return true;
	try {
		return new RegExp(matcher).test(toolName);
	} catch {
		return matcher === toolName;
	}
}

function execHook(
	command: string,
	env: NodeJS.ProcessEnv,
	stdin?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		const child = execFile("bash", ["-c", command], { env, timeout: HOOK_TIMEOUT_MS }, (error, stdout, stderr) => {
			if (error) {
				const killed = (error as any).killed === true;
				const code = killed ? 124 : typeof (error as any).code === "number" ? (error as any).code : 1;
				resolve({
					code,
					stdout: (stdout ?? "").toString(),
					stderr: killed ? `Hook timed out (${HOOK_TIMEOUT_MS / 1000}s limit)` : (stderr ?? "").toString(),
				});
			} else {
				resolve({
					code: 0,
					stdout: (stdout ?? "").toString(),
					stderr: (stderr ?? "").toString(),
				});
			}
		});

		// Also pipe tool input via stdin for hooks that need large payloads
		if (stdin && child.stdin) {
			child.stdin.write(stdin);
			child.stdin.end();
		}
	});
}

function buildEnv(toolName: string, input: Record<string, any>): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	env.PI_TOOL_NAME = toolName;

	try {
		env.PI_TOOL_INPUT = JSON.stringify(input);
	} catch {
		env.PI_TOOL_INPUT = "{}";
	}

	// Convenience variables per tool type
	if (toolName === "bash" && input?.command) {
		env.PI_TOOL_INPUT_COMMAND = String(input.command);
	}
	if (input?.path) {
		env.PI_TOOL_INPUT_PATH = String(input.path);
	}
	if (toolName === "write" && input?.content) {
		env.PI_TOOL_INPUT_CONTENT = String(input.content);
	}
	if (toolName === "edit") {
		if (input?.oldText) env.PI_TOOL_INPUT_OLD_TEXT = String(input.oldText);
		if (input?.newText) env.PI_TOOL_INPUT_NEW_TEXT = String(input.newText);
	}

	return env;
}

// ─── Prompt template ────────────────────────────────────────────────────────

const HOOKIFY_PROMPT = `Create a hookify rule for the following request. Call the hookify_save tool immediately. Do not ask clarifying questions — just create the most reasonable rule.

**Request:** "$ARGS"

**Hook command rules:**
- Exit 0 → allow the operation
- Exit non-zero → block the operation
- Write a descriptive error message to stderr before blocking: \`echo "message" >&2; exit 1\`

**Environment variables available in the hook command:**
- \`PI_TOOL_NAME\` — tool name (bash, read, write, edit, grep, find, ls, mcp, etc.)
- \`PI_TOOL_INPUT\` — full JSON of tool input parameters
- \`PI_TOOL_INPUT_COMMAND\` — the command string (bash tool only)
- \`PI_TOOL_INPUT_PATH\` — file path (read, write, edit tools)
- \`PI_TOOL_INPUT_CONTENT\` — content being written (write tool only)
- \`PI_TOOL_INPUT_OLD_TEXT\` / \`PI_TOOL_INPUT_NEW_TEXT\` — edit text (edit tool only)
- Tool input is also available via stdin as JSON

**Guidelines:**
- Use \`grep -qE\` for regex matching (portable extended regex)
- Keep commands simple and portable (bash built-ins, grep, test)
- Use double quotes around variable expansions
- Most rules use event "tool_call" and match a specific tool name

Call hookify_save now.`;

// ─── Extension entry point ──────────────────────────────────────────────────

export default function hookifyExtension(pi: ExtensionAPI) {
	// ═════════════════════════════════════════════════════════════════════════
	// Hook enforcement — runs on every tool call/result
	// ═════════════════════════════════════════════════════════════════════════

	pi.on("tool_call", async (event, _ctx) => {
		const config = loadHooks();
		const hooks = config.hooks.filter(
			(h) => h.enabled && h.event === "tool_call" && matchesTool(h.matcher, event.toolName),
		);

		for (const hook of hooks) {
			const env = buildEnv(event.toolName, event.input as Record<string, any>);
			env.PI_HOOK_EVENT = "tool_call";

			const result = await execHook(hook.command, env, JSON.stringify(event.input));

			if (result.code !== 0) {
				const reason = result.stderr.trim() || result.stdout.trim() || `Blocked by hookify: ${hook.description}`;
				return { block: true, reason };
			}
		}

		return undefined;
	});

	pi.on("tool_result", async (event, _ctx) => {
		const config = loadHooks();
		const hooks = config.hooks.filter(
			(h) => h.enabled && h.event === "tool_result" && matchesTool(h.matcher, event.toolName),
		);

		if (hooks.length === 0) return undefined;

		for (const hook of hooks) {
			const env = buildEnv(event.toolName, event.input as Record<string, any>);
			env.PI_HOOK_EVENT = "tool_result";

			// Pass tool output as env var
			if (Array.isArray(event.content)) {
				env.PI_TOOL_OUTPUT = event.content
					.filter((c: any) => c.type === "text")
					.map((c: any) => c.text)
					.join("\n");
			}

			const result = await execHook(hook.command, env, JSON.stringify(event.input));

			if (result.code !== 0) {
				const reason = result.stderr.trim() || result.stdout.trim() || `Flagged by hookify: ${hook.description}`;
				return {
					content: [{ type: "text" as const, text: `⚠️ Hookify: ${reason}` }],
					isError: true,
				};
			}
		}

		return undefined;
	});

	// ═════════════════════════════════════════════════════════════════════════
	// Tools — callable by the LLM
	// ═════════════════════════════════════════════════════════════════════════

	pi.registerTool({
		name: "hookify_save",
		label: "Hookify Save",
		description:
			"Save a hookify rule that runs a shell command before/after tool execution. Non-zero exit code blocks the operation.",
		promptSnippet: "Save a hookify enforcement rule (shell command hook)",
		promptGuidelines: [
			"Use hookify_save when the user asks to create a hook, guard, or enforcement rule for tool usage.",
			"Hook commands receive context via env vars: PI_TOOL_NAME, PI_TOOL_INPUT (JSON), PI_TOOL_INPUT_COMMAND (bash), PI_TOOL_INPUT_PATH (file tools), and stdin (JSON).",
			"Use grep -qE for portable regex matching in hook commands. Exit 0 to allow, non-zero to block.",
		],
		parameters: Type.Object({
			description: Type.String({
				description: "Human-readable description of what this hook enforces",
			}),
			event: StringEnum(["tool_call", "tool_result"] as const, {
				description: "When to run: tool_call (before, can block) or tool_result (after)",
			}),
			matcher: Type.String({
				description: 'Tool name regex to match. Examples: "bash", "write", "edit", "bash|write", ".*" for all',
			}),
			command: Type.String({
				description:
					'Shell command. Exit 0 = allow, non-zero = block. Use env vars PI_TOOL_NAME, PI_TOOL_INPUT_COMMAND, PI_TOOL_INPUT_PATH. Write errors to stderr: echo "msg" >&2; exit 1',
			}),
		}),
		async execute(_toolCallId, params) {
			const config = loadHooks();
			const id = `hook_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

			const hook: Hook = {
				id,
				description: params.description,
				event: params.event,
				matcher: params.matcher,
				command: params.command,
				enabled: true,
			};

			config.hooks.push(hook);
			saveHooks(config);

			return {
				content: [
					{
						type: "text",
						text: [
							`✅ Hookify rule saved!`,
							``,
							`**ID:** ${id}`,
							`**Description:** ${params.description}`,
							`**Event:** ${params.event}`,
							`**Matcher:** ${params.matcher}`,
							`**Command:** \`${params.command}\``,
							``,
							`Stored in: ${HOOKS_FILE}`,
						].join("\n"),
					},
				],
				details: { id, hook },
			};
		},
	});

	pi.registerTool({
		name: "hookify_remove",
		label: "Hookify Remove",
		description: "Remove a hookify rule by its ID",
		promptSnippet: "Remove a hookify rule by ID",
		parameters: Type.Object({
			id: Type.String({ description: "The hook ID to remove" }),
		}),
		async execute(_toolCallId, params) {
			const config = loadHooks();
			const idx = config.hooks.findIndex((h) => h.id === params.id);

			if (idx === -1) {
				return {
					content: [{ type: "text", text: `Hook not found: ${params.id}` }],
					isError: true,
				};
			}

			const removed = config.hooks.splice(idx, 1)[0];
			saveHooks(config);

			return {
				content: [{ type: "text", text: `✅ Removed: "${removed.description}" (${params.id})` }],
				details: { removed },
			};
		},
	});

	pi.registerTool({
		name: "hookify_list",
		label: "Hookify List",
		description: "List all configured hookify rules",
		promptSnippet: "List all hookify rules",
		parameters: Type.Object({}),
		async execute() {
			const config = loadHooks();

			if (config.hooks.length === 0) {
				return {
					content: [{ type: "text", text: "No hookify rules configured." }],
				};
			}

			const lines = config.hooks.map((h) => {
				const status = h.enabled ? "✅" : "❌";
				return [
					`${status} **${h.description}**`,
					`  ID: ${h.id}`,
					`  Event: ${h.event} | Matcher: ${h.matcher}`,
					`  Command: \`${h.command}\``,
				].join("\n");
			});

			return {
				content: [
					{
						type: "text",
						text: `**Hookify Rules** (${config.hooks.length}):\n\n${lines.join("\n\n")}`,
					},
				],
				details: { hooks: config.hooks },
			};
		},
	});

	// ═════════════════════════════════════════════════════════════════════════
	// Slash commands — user-facing
	// ═════════════════════════════════════════════════════════════════════════

	pi.registerCommand("hookify", {
		description: "Create a hook rule (e.g., /hookify Don't allow git push -f)",
		handler: async (args, ctx) => {
			if (!args?.trim()) {
				ctx.ui.notify(
					[
						"Usage: /hookify <behavior to enforce>",
						"",
						"Examples:",
						"  /hookify Don't allow git push -f",
						"  /hookify Block editing .env files",
						"  /hookify Prevent rm -rf commands",
					].join("\n"),
					"warning",
				);
				return;
			}

			const prompt = HOOKIFY_PROMPT.replace("$ARGS", args.trim());
			pi.sendUserMessage(prompt);
		},
	});

	pi.registerCommand("hookify-list", {
		description: "List all hookify rules",
		handler: async (_args, ctx) => {
			const config = loadHooks();

			if (config.hooks.length === 0) {
				ctx.ui.notify("No hookify rules configured.\nUse /hookify to create one.", "info");
				return;
			}

			const lines = config.hooks.map((h) => {
				const status = h.enabled ? "✅" : "❌";
				return `${status} ${h.description} [${h.id}]`;
			});

			ctx.ui.notify(`Hookify Rules:\n\n${lines.join("\n")}\n\nFile: ${HOOKS_FILE}`, "info");
		},
	});

	pi.registerCommand("hookify-remove", {
		description: "Remove a hookify rule interactively",
		handler: async (_args, ctx) => {
			const config = loadHooks();

			if (config.hooks.length === 0) {
				ctx.ui.notify("No hookify rules to remove.", "info");
				return;
			}

			if (!ctx.hasUI) {
				ctx.ui.notify("Interactive removal requires UI mode. Use the hookify_remove tool instead.", "warning");
				return;
			}

			const options = config.hooks.map((h) => `${h.enabled ? "✅" : "❌"} ${h.description} (${h.id})`);
			const choice = await ctx.ui.select("Select a hook to remove:", options);
			if (!choice) return;

			const idMatch = choice.match(/\(([^)]+)\)$/);
			if (!idMatch) return;

			const id = idMatch[1];
			const hook = config.hooks.find((h) => h.id === id);
			if (!hook) return;

			const confirmed = await ctx.ui.confirm("Remove this hook?", `"${hook.description}"\n${hook.command}`);
			if (!confirmed) return;

			config.hooks = config.hooks.filter((h) => h.id !== id);
			saveHooks(config);
			updateStatus(ctx);
			ctx.ui.notify(`Removed: ${hook.description}`, "info");
		},
	});

	pi.registerCommand("hookify-toggle", {
		description: "Enable or disable a hookify rule",
		handler: async (_args, ctx) => {
			const config = loadHooks();

			if (config.hooks.length === 0) {
				ctx.ui.notify("No hookify rules to toggle.", "info");
				return;
			}

			if (!ctx.hasUI) {
				ctx.ui.notify("Interactive toggle requires UI mode.", "warning");
				return;
			}

			const options = config.hooks.map(
				(h) => `${h.enabled ? "✅ Enabled" : "❌ Disabled"} — ${h.description} (${h.id})`,
			);
			const choice = await ctx.ui.select("Select a hook to toggle:", options);
			if (!choice) return;

			const idMatch = choice.match(/\(([^)]+)\)$/);
			if (!idMatch) return;

			const id = idMatch[1];
			const hook = config.hooks.find((h) => h.id === id);
			if (!hook) return;

			hook.enabled = !hook.enabled;
			saveHooks(config);
			updateStatus(ctx);

			const status = hook.enabled ? "enabled" : "disabled";
			ctx.ui.notify(`${hook.description}: now ${status}`, "info");
		},
	});

	// ═════════════════════════════════════════════════════════════════════════
	// Status bar indicator
	// ═════════════════════════════════════════════════════════════════════════

	function updateStatus(ctx: { ui: { setStatus: (id: string, text: string | undefined) => void } }) {
		const config = loadHooks();
		const active = config.hooks.filter((h) => h.enabled).length;
		if (active > 0) {
			ctx.ui.setStatus("hookify", `🪝 ${active} hook${active !== 1 ? "s" : ""}`);
		} else {
			ctx.ui.setStatus("hookify", undefined);
		}
	}

	pi.on("session_start", async (_event, ctx) => {
		updateStatus(ctx);
	});
}
