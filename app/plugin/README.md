# Contunium

Keeps large tool output out of your coding agent's context window. A Claude Code plugin with a CLI and an MCP server. Everything stays on your machine.

When a command or a file read prints more than a few KB, Contunium stores the whole output in a local index and gives the agent a short view of it instead, with a source number to search for the rest. Output of tools it knows gets a view made for that tool:

- **Test runs** (Vitest, Jest): every failed test with its name, error and place; passing tests counted, not listed.
- **Type checks** (tsc): every different error, each repeated error once with the number of places and the folders they are in.
- **Linters** (ESLint): every rule broken, at its first place, the rest counted by rule.
- **Package installs** (npm, pnpm): the errors, with compiler output kept.
- **Logs**: each kind of record once, errors first, with how many more like it, the range of the numbers that differ (durations, ids and which of them are missing) and when the last came; the first line says when a record of each kind and every error are shown; library frames are named, not shown; a log read from a file keeps its line numbers.

Other long output shows its start, the lines that look like errors, and its end. A view always says what it left out, so the agent knows when it has everything it needs. Patches, source code and output the agent shaped itself (`grep`, `sed -n`, a range of a file) are left alone.

Failing test, build, lint and install commands keep their output too: Claude Code cuts a failing command's output from the middle, so Contunium runs known commands through `contunium capture`, with your permission rules respected. The exit status stays the command's.

## Requirements

- Claude Code 2.1.121 or later
- Node.js 22.13 or later, as the first `node` on the PATH Claude Code starts with

## Install

```bash
claude plugin marketplace add metin-aksu/Contunium
claude plugin install contunium@contunium
```

Start a new session. To check the setup, type `/contunium:doctor`: it checks Node.js, the plugin, its hook and MCP server, the data folder and your settings, and Claude explains anything wrong. It changes nothing.

For the `contunium` command in your terminal: `npm install -g contunium`. Then `contunium search "refund failed"`, `contunium stats`, `contunium doctor`, and `contunium help` for the rest.

## What the agent gets

Besides the shorter views, an MCP server with seven tools: `execute` (run code or a command; long output comes back as a view), `search` and `read` (find and read stored output), `index`, `fetch` (a web page into the index), `stats` (how much was kept out, in bytes and tokens) and `purge`.

## Your data

- One database per project in `~/.contunium/projects/`; folders `0700`, files `0600`.
- API keys, tokens and passwords are masked before anything is written to disk.
- Stored output expires after 7 days (web pages 14, text 30).
- Nothing is sent anywhere. `fetch` refuses local and private network addresses.

Settings live in `~/.contunium/config.json`:

```json
{
  "retentionDays": { "output": 3 },
  "inlineOutputBytes": 6144,
  "replyBytes": 4096
}
```

`inlineOutputBytes`: output up to this size reaches the agent unchanged. `replyBytes`: the size of a view.

When something goes wrong, Contunium steps aside: the agent gets the output as it was, and one line (never the output) goes to `~/.contunium/hook-errors.log`.

## Running beside other plugins

Do not run it next to another plugin that rewrites tool output: when two hooks replace the same output, which one the agent sees is not defined. Turn one of them off.

## License

MIT. The bundled files include code from other packages under their own licenses; `dist/THIRD_PARTY_LICENSES.txt` lists them.
