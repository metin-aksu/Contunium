<p align="center"><img src="app/plugin/.claude-plugin/icon.png" width="96" alt=""></p>

<h1 align="center">Contunium</h1>

<p align="center"><b>All the errors. Fewer tokens.</b><br>A Claude Code plugin that keeps long tool output out of your agent's context.<br><a href="https://contunium.com">contunium.com</a></p>

When Claude Code runs your tests, type checks, linters or installs, or reads a long log, the whole output lands in its context window, and most of it is passing tests, repeated errors and routine lines. Contunium gives the agent a short view made for that tool instead: failures first, everything left out counted. The full output stays on your machine, and the agent can search it for any line the view left out.

It works with the tools Claude Code already uses. There are no new commands to learn, no account, and nothing leaves your machine.

## Install

```bash
claude plugin marketplace add metin-aksu/Contunium
claude plugin install contunium@contunium
```

Start a new session. To check the setup, type `/contunium:doctor`: it checks Node.js, the plugin, its hook and MCP server, the data folder and your settings, and says how to fix anything wrong. It changes nothing.

Requirements: Claude Code 2.1.121 or later, and Node.js 22.13 or later as the first `node` on the PATH Claude Code starts with.

For the `contunium` command in your terminal (`search`, `stats`, `doctor`): `npm install -g contunium`.

## What the agent sees

A type check with 102 errors in 70 files prints 10 KB. The agent gets this view of it (trimmed here):

```text
[contunium] Output was 10 KB (112 lines); the full text is indexed as source #3.

> shop@1.0.0 typecheck
> tsc --noEmit

src/orders/order1.ts(2,10): error TS2305: Module '"../money.ts"' has no exported member 'formatMoney'.
… 24 places in all have this error, all in src/orders/ (24 files); 23 of them not shown
src/orders/order1.ts(4,74): error TS2339: Property 'total' does not exist on type 'Order'.
… 60 places in all have this error, all in src/orders/ (60 files); 59 of them not shown
⋮
… 102 errors in all, in 70 files
… every different error is shown above; the places left out repeat one of them

More: the contunium search tool (source: 3) finds any part; its read tool returns it whole.
```

Each tool it knows gets a view of its own:

- **Test runs** (Vitest, Jest): every failed test with its name, error and place; passing tests counted, not listed.
- **Type checks** (tsc): every different error, and how many places repeat it, in which folders.
- **Linters** (ESLint): every rule broken, at its first place, the rest counted by rule.
- **Package installs** (npm, pnpm): the errors, with compiler output kept.
- **Logs**: each kind of record once, errors first, with how many more like it; a log read from a file keeps its line numbers.

Other long output shows its start, the lines that look like errors, and its end. Output the agent shaped itself (`grep`, `sed -n`, a range of a file), source code and patches are left alone.

Two more things the agent would otherwise lose:

- **Failing commands keep their output.** Claude Code cuts a long failing output from the middle. Contunium runs known test, build, lint and install commands through its own `capture`, so nothing is lost. The exit code stays the command's, and your permission rules are respected: it never approves a command your rules would not.
- **No blind cuts.** When the agent pipes a test run through `tail -150`, the first failure is often in the part it cut. It gets the view of the whole run instead.

## Results

The same tasks in real Claude Code sessions with Contunium on and off: real test runners, type checker and linter, Claude Opus, three runs of each, medians (19 December 2026).

| Task | Correct answers, off → on | Tool output the agent read, off → on |
|---|---|---|
| Vitest run | 3/3 → 3/3 | 7.3 → 4.0 KB |
| Jest run | 2/3 → 3/3 | 9.8 → 4.0 KB |
| tsc | 3/3 → 3/3 | 10.2 → 3.5 KB |
| ESLint | 1/3 → 3/3 | 9.8 KB, cut short → 4.0 KB |
| A log file | 3/3 → 3/3 | 24.7 → 10.2 KB |
| A full checkup: tests, type check, lint and a log | 2/3 → 3/3 | 52.4 → 17.4 KB |

- Without Contunium, long output was cut from the middle: in two lint runs the agent said it could not give the counts, and a Jest run lost part of a failure. With it, the same commands kept their whole output and the views gave the counts exactly.
- In the full checkup the session used 41% fewer input tokens (434k → 257k) and about half the turns (13 → 7).
- On a single short task the total input stays about the same, since most of it is Claude Code's own system prompt. The gain grows with the session.

The tasks, their projects and the script are in this repository: `pnpm bench` in `app/`.

## Your data

- One database per project in `~/.contunium/projects/`; folders `0700`, files `0600`.
- API keys, tokens and passwords are masked before anything is written to disk. `pnpm security` sends 14 kinds of fake secrets in by every path and looks for them on disk, in searches and in what the agent gets back.
- Stored output expires after 7 days (web pages 14, text 30).
- Nothing is sent anywhere. The `fetch` tool refuses local and private network addresses.
- When something goes wrong, Contunium steps aside: the agent gets the output as it was.

Settings, the MCP tools and the CLI are described in the [plugin's README](app/plugin/README.md).

## Repository

| Folder | What is in it |
|---|---|
| [`app/`](app) | The plugin's source: hooks, MCP server and CLI, in TypeScript. How to build, test and run it: [app/README.md](app/README.md). |
| [`app/plugin/`](app/plugin) | What Claude Code installs and what is published to npm. Its [README](app/plugin/README.md) is the user guide. |
| [`website/`](website) | The landing page, a static site. |
| [`.claude-plugin/`](.claude-plugin) | The plugin marketplace this repository serves. |

To work on it:

```bash
cd app
pnpm install
pnpm check      # type check, tests and build
claude --plugin-dir ./plugin   # try the plugin in one session without installing it
```

## License

[MIT](LICENSE). The bundled files include code from other packages under their own licenses; `dist/THIRD_PARTY_LICENSES.txt` in the package lists them.
