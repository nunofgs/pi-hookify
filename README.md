# pi-hookify

Hook enforcement extension for [pi](https://github.com/badlogic/pi-mono) coding agent. Create rules from natural language that block or allow tool calls via shell commands.

## Install

```bash
pi install git:github.com/nunofgs/pi-hookify
```

Or try without installing:

```bash
pi -e git:github.com/nunofgs/pi-hookify
```

## Usage

```
/hookify Don't allow git push -f
```

That's it. The LLM generates a shell command hook and saves it. From now on, any `git push -f` will be blocked before it runs.

### More examples

```
/hookify Block editing .env files
/hookify Prevent rm -rf commands
/hookify Don't allow writing to files in node_modules/
/hookify Log all bash commands to ~/pi-commands.log (don't block anything)
```

### Managing hooks

Just ask naturally — the LLM has tools to list, remove, and toggle hooks:

```
List my hooks
Remove the force push hook
Disable the .env hook
```

## How It Works

1. **You describe a rule** in natural language via `/hookify`
2. **The LLM generates a shell command** that checks the condition
3. **The hook runs before every matching tool call** — if the command exits non-zero, the operation is blocked

Hooks are stored in `~/.pi/hookify/hooks.json` and can be edited manually.

When hooks are active, a status indicator shows in the footer: `🪝 3 hooks`

## Troubleshooting

- **Hook not blocking?** — Ask the LLM to list your hooks and verify the rule exists and is enabled.
- **Hook blocking everything?** — The command may have a syntax error (bash exits non-zero on syntax errors). Ask the LLM to disable or remove it, or edit `~/.pi/hookify/hooks.json` directly.
- **Hook timing out?** — Hooks have a 10-second timeout. Avoid network calls or long-running commands.

## Acknowledgements

Inspired by the [Claude Code hookify plugin](https://github.com/anthropics/claude-code/tree/main/plugins/hookify).

## License

MIT
