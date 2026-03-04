# pi-hookify

Hook enforcement extension for [pi](https://github.com/badlogic/pi-mono) coding agent. Create rules from natural language that block or allow tool calls via shell commands.

Inspired by the [Claude Code hookify plugin](https://github.com/anthropics/claude-code/tree/main/plugins/hookify).

## Install

```bash
pi install git:github.com/nunofgs/pi-hookify
```

Or for a quick test without installing:

```bash
pi -e git:github.com/nunofgs/pi-hookify
```

## Quick Start

```
/hookify Don't allow git push -f
```

That's it. The LLM generates a shell command hook and saves it. From now on, any `git push -f` (or `--force`, `--force-with-lease`) will be blocked before it runs.

## How It Works

1. **You describe a rule** in natural language via `/hookify`
2. **The LLM generates a shell command** that checks the condition
3. **The hook runs before every matching tool call** — if the command exits non-zero, the operation is blocked

Hooks are stored in `~/.pi/hookify/hooks.json`:

```json
{
  "hooks": [
    {
      "id": "hook_1709553600_a1b2c3",
      "description": "Block git force push",
      "event": "tool_call",
      "matcher": "bash",
      "command": "if echo \"$PI_TOOL_INPUT_COMMAND\" | grep -qE 'git\\s+push\\s+.*(-f\\b|--force)'; then echo \"Force push is not allowed\" >&2; exit 1; fi",
      "enabled": true
    }
  ]
}
```

### Hook Execution

When pi calls a tool:

1. All enabled hooks matching the tool name are loaded
2. Each hook's shell command runs with context in environment variables
3. **Exit 0** → operation is allowed
4. **Non-zero exit** → operation is blocked and the stderr message is shown

## Commands

| Command | Description |
|---------|-------------|
| `/hookify <rule>` | Create a new hook from natural language |
| `/hookify-list` | List all configured hooks |
| `/hookify-remove` | Interactively select and remove a hook |
| `/hookify-toggle` | Enable or disable a hook |

## LLM Tools

The extension also registers tools the LLM can call directly:

| Tool | Description |
|------|-------------|
| `hookify_save` | Save a hook rule |
| `hookify_remove` | Remove a hook by ID |
| `hookify_list` | List all hooks |

## Environment Variables

Hook commands receive context via environment variables:

| Variable | Description | Available For |
|----------|-------------|---------------|
| `PI_TOOL_NAME` | Tool name (`bash`, `read`, `write`, `edit`, etc.) | All hooks |
| `PI_TOOL_INPUT` | Full JSON of tool input parameters | All hooks |
| `PI_TOOL_INPUT_COMMAND` | The bash command string | `bash` tool |
| `PI_TOOL_INPUT_PATH` | File path | `read`, `write`, `edit` tools |
| `PI_TOOL_INPUT_CONTENT` | Content being written | `write` tool |
| `PI_TOOL_INPUT_OLD_TEXT` | Text being replaced | `edit` tool |
| `PI_TOOL_INPUT_NEW_TEXT` | Replacement text | `edit` tool |
| `PI_TOOL_OUTPUT` | Tool output (text content) | `tool_result` hooks only |
| `PI_HOOK_EVENT` | `tool_call` or `tool_result` | All hooks |

Tool input is also available via **stdin** as JSON, useful for large payloads that might exceed env var limits.

## Hook Events

| Event | When | Can Block? |
|-------|------|------------|
| `tool_call` | Before tool executes | ✅ Yes — blocks the tool call |
| `tool_result` | After tool executes | ⚠️ Marks result as error |

## Matcher Patterns

The `matcher` field is a regex tested against the tool name:

| Matcher | Matches |
|---------|---------|
| `bash` | Bash tool only |
| `write` | Write tool only |
| `edit` | Edit tool only |
| `write\|edit` | Write or Edit |
| `mcp__.*` | All MCP tools |
| `.*` or `*` | All tools |

## Examples

### Block force push

```
/hookify Don't allow git push -f or --force
```

### Protect .env files

```
/hookify Block writing to .env files
```

### Prevent rm -rf

```
/hookify Block rm -rf commands
```

### Block writes to node_modules

```
/hookify Don't allow writing to files in node_modules/
```

### Log all bash commands

```
/hookify Log all bash commands to ~/pi-commands.log (don't block anything)
```

### Manual Hook

You can also edit `~/.pi/hookify/hooks.json` directly:

```json
{
  "hooks": [
    {
      "id": "my-custom-hook",
      "description": "Block sudo commands",
      "event": "tool_call",
      "matcher": "bash",
      "command": "if echo \"$PI_TOOL_INPUT_COMMAND\" | grep -qE '\\bsudo\\b'; then echo \"sudo is not allowed\" >&2; exit 1; fi",
      "enabled": true
    }
  ]
}
```

## Status Bar

When hooks are active, you'll see a status indicator:

```
🪝 3 hooks
```

## How It Differs from Claude Code Hookify

| Feature | Claude Code Hookify | pi-hookify |
|---------|-------------------|------------|
| **Format** | Markdown files with YAML frontmatter | JSON config with shell commands |
| **Matching** | Regex patterns on tool input fields | Shell commands with env vars |
| **Rule creation** | LLM generates markdown rules | LLM generates shell commands |
| **Blocking** | Regex match → block/warn | Command exit code → block |
| **Storage** | `.claude/hookify.*.local.md` per project | `~/.pi/hookify/hooks.json` global |
| **Events** | PreToolUse, PostToolUse, Stop, UserPromptSubmit | tool_call, tool_result |

The key difference is that pi-hookify uses **shell commands** instead of regex patterns. This gives you the full power of bash, grep, jq, python, or any other tool to implement your rules.

## Troubleshooting

**Hook not blocking:**
- Run `/hookify-list` to verify the hook exists and is enabled
- Check the shell command works: `PI_TOOL_INPUT_COMMAND="git push -f" bash -c '<your command>'`
- Verify the matcher matches the tool name

**Hook blocking everything:**
- The hook command might have a syntax error (bash exits non-zero on syntax errors)
- Run `/hookify-toggle` to disable the problematic hook
- Check `~/.pi/hookify/hooks.json` directly

**Hook timing out:**
- Hooks have a 10-second timeout
- Ensure the command completes quickly
- Avoid network calls in hooks

## License

MIT
