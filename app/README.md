# Contunium

Keeps large tool output out of your AI coding agent's context window. The full output stays in a local SQLite index on your machine, and the agent gets back only the part it needs.

This file is for working on Contunium; the README for people who install it is [plugin/README.md](plugin/README.md), which is also the npm package's.

## Requirements

- Node.js 22.13 or later (uses the built-in `node:sqlite`, no native build step). The hooks and the MCP server run the first `node` on the PATH Claude Code starts with; with an older one the hooks do nothing and the server does not start (`/contunium:doctor` says so).
- pnpm for development

## Develop

```bash
pnpm install
pnpm test        # unit tests
pnpm typecheck
pnpm build       # bundles dist/{cli,server,hook}.mjs and copies them into plugin/dist/
pnpm dev -- help # run the CLI from source
pnpm package     # build, then make the npm package in pack/ (publishes nothing)
```

The npm package is also the Claude Code plugin: its root is the plugin folder (manifest, hooks, MCP definition, skills, `dist/`), and a marketplace entry with an `npm` source installs it as a plugin. Its `package.json` is written by `scripts/package.mjs` and lists no dependencies, as the bundles carry them; `npm install -g contunium` gives the `contunium` command.

`pnpm bench` runs the same tasks (a Vitest, Jest, tsc and ESLint run, a log to read, and all four in one session) in real `claude -p` sessions with Contunium on and off, and writes a report: whether each answer holds the facts the task needs, what the agent read from its tools, the largest context, input and output tokens, turns and time. Each run gets a fresh project, built from the ones the test fixtures were recorded in, and the agent runs the real Vitest, Jest, tsc and ESLint at the versions the fixtures pin: they are installed from npm once and reused. It uses your Claude Code login and its usage limits. Options: `--runs`, `--model`, `--scenarios`, `--modes`, `--parallel`, `--dir`, and `--config '{"replyBytes": 8192}'` to compare a setting with the default.

`pnpm security` sends 14 kinds of fake secrets in by every path that brings data into the store (`execute`, `index`, `fetch`, the Bash and Read hooks, `capture`; in the output and in the command line, label or URL alone), each in a folder of its own, then looks for them in what the agent gets back, in what a later search returns and in every file left on disk, and checks that folders are 0700 and files 0600. No agent and no network: the hooks get Claude Code's payloads on stdin, the servers are called over stdio, pages come from 127.0.0.1.

## Claude Code plugin

Once installed, nothing needs to be started or asked for:

- **Long Bash output** (over `inlineOutputBytes`, 6 KB by default) is indexed whole. The agent gets the start, the lines that look like errors or failures, the end and a source number it can search. Output of a tool Contunium knows is shortened its own way instead (so far Vitest, Jest, tsc, ESLint, npm/pnpm installs and logs): every failed test keeps its name, its error, where it was thrown and its own line in the test file; passing tests are counted, not listed; an error several tests failed with is shown once, under their names, and before the others; a failure the tool prints twice (Jest's summary of failing tests) is shown once; when room runs short, every failure keeps its error first, then the first failures keep their places, diffs and code frames; a failure named without its error is counted; Jest output that starts inside a failure (its start cut off by a `tail`) keeps that failure's error and says the stored text starts there too. A coverage table (`--coverage`) keeps its head, the "All files" row and every threshold that was not met; its rows lose their padding, files below 100% follow under their folder, the least covered first, and files at 100% come all together or are counted. Every different tsc error keeps its line, its reason and what related places say; an error repeated at many places is shown once with the number of places and the folders they are in, and the places come all together or not at all; with errors left out, the view counts them by error code, with the folders each code's errors are in, and says how many there are in all. Every rule ESLint reports is shown at its first place, errors first, each problem under the name of its file, and the problems left out are counted by rule, with the folders (or the one or two files) each rule's problems are in. A failed package install keeps every compiler error with its code line and the package manager's own error lines; node-gyp's build steps are counted, not listed. A log shows each kind of record once, where it first came, with the number of later ones like it and when the last was: records that differ only in numbers and ids are one kind, and a later one folded under its first line says what its other lines have that the first one's do not, when that is short (`apart from 4070`); errors go in first, then warnings, then the kinds most of the log is made of; stack frames inside libraries are counted; the last records are always shown. A view's last line names what else it left out (the per-file results, timings), and a test run's view says when the output holds nothing more, such as console output or warnings. The same goes for `contunium capture` and for `execute`. Output Claude Code itself saved to a file (over 30,000 characters) is read from that file, so nothing is lost. Patches (`git diff`, `git show`, `git log -p`) stay whole. So does output the agent shaped itself, as long as Claude Code shows it whole (under 30,000 characters): a read of source code or docs with `cat`, `sed`, `head`, `tail` or `nl`, a read of any file with a range (`sed -n 100,200p`, `tail -n 300`), a `grep` of a log or data file, and what code written into the command prints (`python3 -c`, `node -e`, a heredoc, `awk`, a `jq` filter), filtered or not. A summary of those only sends the agent back for the same lines. A known tool stays known when trimmed: `pnpm test 2>&1 | tail -80` is still summarized.
- **Failing test, build, lint and install commands** keep their output too. Claude Code shows a failing command's output cut down to about 10,000 characters from the middle, where a test failure usually is, and a hook cannot change it afterwards. So known commands (`pnpm test`, `npm run build`, `vitest`, `tsc`, `pytest`, `cargo test`, `go test`, `make test`, `npm install`, `pnpm add` and similar) run as `set -o pipefail; <command> 2>&1 | contunium capture`: short output passes through unchanged, long output is indexed and summarized, and the exit status stays the command's. Only one simple command (optionally after `cd <subfolder> &&`) is wrapped; pipes, redirects, watch mode and background commands run as written. The exception is a blind cut: agents often run such a command as `npx jest 2>&1 | tail -150` and lose the failures in the part they cut. A known command cut with `| head` or `| tail` and a line count of 30 or more runs as `<command> 2>&1 | contunium capture --tail 150`: long output gets the summary in place of the cut, short output is cut as the agent asked, and the exit status is the pipeline's, as it would have been. A shorter cut (`| tail -5`) asks for one part, such as the totals, and is left alone. When such a cut command ran as written (see [Permissions](#permissions) for when), its output starts with a line saying what the cut dropped, so the agent does not take the end of a test run for all of it.
- **Whole-file reads of logs and data** (`.log`, `.json`, `.csv`, `.txt`, lock files, minified files and similar) are summarized the same way, a log file with the log view above: each line it shows starts with its line number in the file, and its first line counts the records by level as the log names them (`6 ERROR, 24 WARNING, 209 INFO`) over the time they span. Source code and Markdown are never touched, and a read with `offset`/`limit` is left as it is.
- The plugin also brings the MCP server below.

The hook that wraps commands starts only for commands it may wrap (its `if` filters list their first words), so `ls`, `git status` and the like run without an extra process.

It needs Claude Code 2.1.121 or later. Users install the published package (see the [repository's README](../README.md)). To work on it, install it from this folder instead: the `contunium-dev` marketplace here reads `plugin/` in place, so a change needs only `pnpm build` and a new session.

```bash
cd app && pnpm install && pnpm build
claude plugin marketplace add ./ --scope local
claude plugin install contunium@contunium-dev --scope local
```

To try it for one session without installing: `claude --plugin-dir ./app/plugin`.

To check the setup, type `/contunium:doctor` in Claude Code. It runs `contunium doctor` with the Node.js and PATH the hooks get and has Claude explain the report; it changes nothing. The command costs no context until you type it.

### Permissions

Contunium reads the permission rules in your Claude Code settings files (user, project, local and managed) and keeps to them:

- **Wrapping never asks you anything new.** In auto and bypassPermissions mode a known command is wrapped as it is. In default, acceptEdits and dontAsk mode it is wrapped only when one of your allow rules approves the command as written (`Bash(pnpm test *)` approves `pnpm test`), and the hook then approves the wrapped form for you. A command that a deny or ask rule covers is never wrapped, so Claude Code applies that rule to the command the agent wrote. Plan mode wraps nothing.
- **In auto mode only the last tool call of a Claude response is wrapped.** Auto mode reviews the calls of a response as Claude wrote them and denies every call that comes after a changed one, even an unchanged call. So the hook looks up the call in the session transcript, waiting up to 3 seconds for it to be written, and wraps it only when no call follows it. When it cannot tell, the command runs as written; its output, if it succeeds, is still summarized after it runs. The MCP server's instructions ask the agent to run such commands one per message, as the last call. If one ran beside others, failed, and Claude Code cut the middle of its output, the agent is told so and how to run it again.
- **The hook approves nothing it cannot be sure of.** If a settings file cannot be read, a managed policy exists that Contunium cannot read (a macOS configuration profile, the Windows registry) or managed settings set `allowManagedPermissionRulesOnly`, commands are not wrapped in the modes that need an approval. Managed allow rules are never used for approval. Rules passed on the command line (`--allowedTools`, `--settings`) are not visible to it.
- **`execute` keeps your Bash deny and ask rules.** Shell code that a deny or ask rule matches, in any of its commands, is not run; the agent is told which rule stopped it. JavaScript, TypeScript and Python code is not checked against Bash rules.

Do not run it next to another plugin that rewrites tool output: when two hooks replace the same output, which one the agent sees is not defined.

## CLI

```bash
contunium index docs/guide.md             # index files
pnpm test 2>&1 | contunium index - --kind output --label "pnpm test"
pnpm test 2>&1 | contunium capture --label "pnpm test"   # short output as is, long output as a summary
contunium search "refund failed"          # ranked snippets
contunium sources                         # what is indexed
contunium show 3                          # full stored text of source #3
contunium stats                           # with --session <id> (from Claude Code's Bash: this session), also in tokens
contunium purge --expired                 # or --source <id>, --session <id>, --all --yes
contunium where                           # project root and data folder
contunium doctor                          # check the setup; exits 1 on a problem (--exit-zero: 0), --json for scripts
```

`doctor` checks, one line each with a fix for each problem: Node.js (`node:sqlite`), the Claude Code version, whether the plugin is installed and on for this folder (from `claude plugin list --json`), the hook (fed a made-up long Bash output and an `npm test`, in a temporary folder of its own) and the MCP server (started, asked for its tools), the data folder's permissions, `config.json`, whether Claude Code's settings files can be read (see [Permissions](#permissions)), and the hook error log of the last 7 days.

## MCP server

`dist/server.mjs` is a stdio MCP server with seven tools:

| Tool | What it does |
|---|---|
| `execute` | Runs shell, JavaScript, TypeScript or Python in the project folder. Short output comes back as is; long output is indexed and the agent gets a status line, a view of it and a source number. Test runs, type checks, linters, installs and logs get their own view whatever the `intent` (every failure, the rest counted); other output shows the parts matching the `intent`, or its start, error lines and end. Shell code that your Claude Code Bash deny or ask rules cover is not run. |
| `index` | Indexes a file or text without reading it into context. |
| `search` | Searches everything indexed in the project; several queries per call. |
| `read` | Returns a stored source in full, page by page. Without a source number, the newest source of this session. |
| `fetch` | Fetches a web page as Markdown into the index. Local and private network addresses are refused. |
| `stats` | How much output was kept out of context, this session and all time. For this session also in tokens, read from Claude Code's record of it (the transcript): API calls, compactions, how big the context is, and what the kept-out output would have added to it and to later calls. Bytes become tokens at the rate measured on the session's own tool output. Savings count against what Claude Code would have shown anyway: past 30,000 characters it shows a 2 KB preview of Bash output, and a failing command's output cut to about 10,000 characters, so those are the baseline for the hook and for `execute` alike. |
| `purge` | Deletes one source, this session's data, or expired data. |

The plugin registers it. To use the server alone, register it by hand from your project folder:

```bash
pnpm build
claude mcp add contunium -- node /absolute/path/to/app/dist/server.mjs
```

## Where data lives

`~/.contunium/projects/<name>-<hash>/contunium.db`, one database per project (override the root with `CONTUNIUM_HOME`). Folders are `0700`, the database `0600`. API keys, tokens and passwords are masked before anything is written. Sources expire after 7 days (output, files), 14 (URLs) or 30 (text); change this in `~/.contunium/config.json`:

```json
{
  "retentionDays": { "output": 3 },
  "redactSecrets": true,
  "inlineOutputBytes": 6144,
  "replyBytes": 4096,
  "execTimeoutMs": 120000,
  "allowPrivateFetch": false
}
```

`inlineOutputBytes`: output up to this size goes to the agent unchanged. `replyBytes`: budget for the summary of longer output. `allowPrivateFetch`: let `fetch` reach localhost and private networks.

Hook failures never stop the agent: the hook exits 0 and leaves the output as it was, and writes one line (time, event, error; never the output) to `~/.contunium/hook-errors.log`. `contunium capture` does the same: if it cannot index, it prints the output as it came.

## License

MIT, see [LICENSE](../LICENSE). The bundled files include code from other packages under their own licenses (MIT, ISC, BSD); the build lists them, with their texts, in `dist/THIRD_PARTY_LICENSES.txt`, which ships with the plugin and the npm package.

## Environment variables

| Variable | Read by | Meaning |
|---|---|---|
| `CONTUNIUM_HOME` | CLI, server, hook | Data root instead of `~/.contunium`. |
| `CONTUNIUM_PROJECT_DIR` | server | The agent's working folder. Falls back to `CLAUDE_PROJECT_DIR`, then the current folder. The project (and its database) is the nearest parent with `.git`. |
| `CONTUNIUM_SESSION_ID` | server | Session id used by `stats` and `purge`. Default: Claude Code's `CLAUDE_CODE_SESSION_ID` (Claude Code 2.1.154 and later; the hook files its savings under the same id), else a new id per server process. |
| `CLAUDE_CONFIG_DIR` | CLI, server, hook | Where Claude Code keeps your settings and `.claude.json`, as Claude Code reads it; permission rules are read from there, and session transcripts for `stats`. |
| `CONTUNIUM_EXEC` | code run by `execute` | Set to `1`, so a script can tell it runs under Contunium. |

