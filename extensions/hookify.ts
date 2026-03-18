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
	/** Where this hook was loaded from. "local" for ~/.pi/hookify, package name otherwise. */
	source?: string;
}

interface HooksConfig {
	hooks: Hook[];
}

// ─── Storage helpers ────────────────────────────────────────────────────────

class HooksFileError extends Error {
	constructor(cause: unknown) {
		const message = `Failed to load ${HOOKS_FILE}: ${cause instanceof Error ? cause.message : cause}. Please fix the file or remove it and try again.`;
		super(message);
		this.name = "HooksFileError";
	}
}

function loadLocalHooks(): HooksConfig {
	if (!fs.existsSync(HOOKS_FILE)) {
		return { hooks: [] };
	}

	try {
		return JSON.parse(fs.readFileSync(HOOKS_FILE, "utf-8"));
	} catch (e) {
		throw new HooksFileError(e);
	}
}

/**
 * Discover hooks.json files from pi package directories.
 * Scans ~/.pi/agent/git/ and .pi/git/ for installed packages containing hooks.json.
 */
function discoverPackageHooks(): Hook[] {
	const hooks: Hook[] = [];
	const home = process.env.HOME || "";

	const searchDirs = [
		path.join(home, ".pi", "agent", "git"),
		path.join(process.cwd(), ".pi", "git"),
	];

	for (const searchDir of searchDirs) {
		if (!fs.existsSync(searchDir)) continue;

		// Walk host directories (e.g. github.com/)
		for (const host of safeReaddir(searchDir)) {
			const hostDir = path.join(searchDir, host);
			if (!fs.statSync(hostDir).isDirectory()) continue;

			// Walk org/repo directories
			for (const org of safeReaddir(hostDir)) {
				const orgDir = path.join(hostDir, org);
				if (!fs.statSync(orgDir).isDirectory()) continue;

				for (const repo of safeReaddir(orgDir)) {
					const repoDir = path.join(orgDir, repo);
					if (!fs.statSync(repoDir).isDirectory()) continue;

					// Skip our own package
					const pkgJsonPath = path.join(repoDir, "package.json");
					if (fs.existsSync(pkgJsonPath)) {
						try {
							const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
							if (pkg.name === "pi-hookify") continue;
						} catch {}
					}

					const hooksFile = path.join(repoDir, "hooks.json");
					if (!fs.existsSync(hooksFile)) continue;

					try {
						const config: HooksConfig = JSON.parse(fs.readFileSync(hooksFile, "utf-8"));
						const source = `${org}/${repo}`;
						for (const hook of config.hooks) {
							hooks.push({ ...hook, source, enabled: hook.enabled !== false });
						}
					} catch {
						// Skip malformed package hooks
					}
				}
			}
		}
	}

	return hooks;
}

function safeReaddir(dir: string): string[] {
	try {
		return fs.readdirSync(dir);
	} catch {
		return [];
	}
}

function loadHooks(): HooksConfig {
	const local = loadLocalHooks();
	const localHooks = local.hooks.map((h) => ({ ...h, source: "local" }));
	const packageHooks = discoverPackageHooks();

	// Deduplicate: local hooks with the same ID take precedence
	const localIds = new Set(localHooks.map((h) => h.id));
	const merged = [...localHooks, ...packageHooks.filter((h) => !localIds.has(h.id))];

	return { hooks: merged };
}

function saveHooks(config: HooksConfig): void {
	// Only persist local hooks — package hooks are read-only
	const localOnly: HooksConfig = {
		hooks: config.hooks.filter((h) => !h.source || h.source === "local").map(({ source, ...rest }) => rest),
	};
	fs.mkdirSync(HOOKS_DIR, { recursive: true });
	fs.writeFileSync(HOOKS_FILE, JSON.stringify(localOnly, null, 2));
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
		let config: HooksConfig;
		try {
			config = loadHooks();
		} catch (e) {
			return { block: true, reason: (e as Error).message };
		}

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
		let config: HooksConfig;
		try {
			config = loadHooks();
		} catch (e) {
			return {
				content: [{ type: "text" as const, text: `⚠️ Hookify: ${(e as Error).message}` }],
				isError: true,
			};
		}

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

			const hook = config.hooks[idx];
			if (hook.source && hook.source !== "local") {
				return {
					content: [{ type: "text", text: `Cannot remove hook from package "${hook.source}" — it is read-only. Remove it from the package's hooks.json instead.` }],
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
				const sourceLabel = h.source && h.source !== "local" ? ` | Source: ${h.source} (read-only)` : "";
				return [
					`${status} **${h.description}**`,
					`  ID: ${h.id}`,
					`  Event: ${h.event} | Matcher: ${h.matcher}${sourceLabel}`,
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

	pi.registerTool({
		name: "hookify_toggle",
		label: "Hookify Toggle",
		description: "Enable or disable a hookify rule by its ID",
		promptSnippet: "Toggle a hookify rule on/off",
		parameters: Type.Object({
			id: Type.String({ description: "The hook ID to toggle" }),
			enabled: Type.Boolean({ description: "true to enable, false to disable" }),
		}),
		async execute(_toolCallId, params) {
			const config = loadHooks();
			const hook = config.hooks.find((h) => h.id === params.id);

			if (!hook) {
				return {
					content: [{ type: "text", text: `Hook not found: ${params.id}` }],
					isError: true,
				};
			}

			if (hook.source && hook.source !== "local") {
				return {
					content: [{ type: "text", text: `Cannot toggle hook from package "${hook.source}" — it is read-only. Modify it in the package's hooks.json instead.` }],
					isError: true,
				};
			}

			hook.enabled = params.enabled;
			saveHooks(config);

			const status = params.enabled ? "enabled" : "disabled";
			return {
				content: [{ type: "text", text: `✅ "${hook.description}" is now ${status}` }],
				details: { hook },
			};
		},
	});

	// ═════════════════════════════════════════════════════════════════════════
	// Slash command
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
						"",
						"To list, remove, or toggle hooks, just ask naturally.",
					].join("\n"),
					"warning",
				);
				return;
			}

			const prompt = HOOKIFY_PROMPT.replace("$ARGS", args.trim());
			pi.sendUserMessage(prompt);
		},
	});
}
