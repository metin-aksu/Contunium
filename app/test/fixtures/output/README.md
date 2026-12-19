# Output fixtures

Real output of the tools Contunium recognizes, used by `test/classify.test.ts` and by the compressors' tests (`test/compress-*.test.ts`). Each file is the command's stdout and stderr together (`2>&1`), as a pipe receives them, so the same as `contunium capture` sees. Recorded 2026-12-16 on macOS with Node 24.

Paths were rewritten to `/home/dev/<project>`; nothing else was changed. Files that keep ANSI color codes are as the tool printed them; tests pass every file through `normalizeOutput` first, as the real pipeline does.

## Agent mode

Jest 30.5 and Vitest 5.1 notice an AI agent (environment variables such as `AI_AGENT` and `CLAUDECODE`, which Claude Code sets) and print less: Jest switches to its `AgentReporter` (failing files and the summary only), Vitest to its `minimal` reporter. Files named `*-agent*` were recorded that way, as a Claude Code session gets them; the others with those variables unset, as a person or an older version gets them.

## Files

| File | Command | Tool | Exit |
|---|---|---|---|
| `vitest-agent-failing.txt` | `vitest run` | Vitest 5.1.2 | 1 |
| `vitest-failing.txt` | `vitest run` | Vitest 5.1.2 | 1 |
| `vitest-verbose.txt` | `vitest run --reporter=verbose` | Vitest 5.1.2 | 1 |
| `vitest-pnpm-test-agent.txt` | `pnpm test` (`vitest run`) | Vitest 5.1.2, pnpm 12.29 | 1 |
| `vitest-repo-check-agent.txt` | `pnpm check` in this repo (tsc, vitest, esbuild) | Vitest 5.1.2 | 0 |
| `vitest-repo-passing.txt` | `pnpm test` in this repo | Vitest 5.1.2 | 0 |
| `vitest-large-agent.txt` | `vitest run` in the 154-file project | Vitest 5.1.2 | 1 |
| `vitest-large.txt` | `vitest run` in the 154-file project | Vitest 5.1.2 | 1 |
| `vitest-large-verbose.txt` | `vitest run --reporter=verbose` in the 154-file project | Vitest 5.1.2 | 1 |
| `vitest-many-failures-agent.txt` | `vitest run`: 60 failing tests, 40 of them the same way | Vitest 5.1.2 | 1 |
| `jest-agent-failing.txt` | `npx jest` | Jest 30.5.2 | 1 |
| `jest-failing.txt` | `npx jest` | Jest 30.5.2 | 1 |
| `jest-verbose.txt` | `npx jest --verbose` | Jest 30.5.2 | 1 |
| `jest-npm-test-agent.txt` | `npm test` (`jest`) | Jest 30.5.2, npm 11.19 | 1 |
| `jest-large-agent.txt` | `npx jest` in the 154-file project | Jest 30.5.2 | 1 |
| `jest-large.txt` | `npx jest` in the 154-file project | Jest 30.5.2 | 1 |
| `jest-large-verbose.txt` | `npx jest --verbose` in the 154-file project | Jest 30.5.2 | 1 |
| `jest-many-failures-agent.txt` | `npx jest`: 60 failing tests, 40 of them the same way | Jest 30.5.2 | 1 |
| `jest-passing.txt` | `npx jest src/modules --testPathIgnorePatterns module77` in the 154-file project | Jest 30.5.2 | 0 |
| `coverage-vitest.txt` | `npx vitest run --coverage` in the coverage project: 100 modules in 10 folders, 50 of them fully covered, 10 with no test, two thresholds not met | Vitest 5.1.2, @vitest/coverage-v8 5.1.2 | 1 |
| `coverage-vitest-agent.txt` | the same, agent mode: files at 100% left out, a `Coverage summary` block added | Vitest 5.1.2, @vitest/coverage-v8 5.1.2 | 1 |
| `coverage-jest.txt` | `npx jest --coverage` in the coverage project (JavaScript) | Jest 30.5.2 | 1 |
| `coverage-jest-agent.txt` | the same, agent mode: the table comes before the summary, the passed files are not listed | Jest 30.5.2 | 1 |
| `tsc-errors.txt` | `tsc --noEmit -p .` | TypeScript 7.0.2 | 1 |
| `tsc-errors-pretty.txt` | `tsc --noEmit -p . --pretty` | TypeScript 7.0.2 | 1 |
| `tsc-large.txt` | `tsc --noEmit -p .` in the 72-file project | TypeScript 7.0.2 | 1 |
| `tsc-large-pretty.txt` | `tsc --noEmit -p . --pretty` in the 72-file project | TypeScript 7.0.2 | 1 |
| `tsc-large-ts5-pretty.txt` | `tsc --noEmit -p . --pretty` in the 72-file project | TypeScript 5.9.3 | 1 |
| `eslint-problems.txt` | `npx eslint src` | ESLint 10.17.0 | 1 |
| `eslint-noconfig.txt` | `npx eslint src` with no config file | ESLint 10.17.0 | 2 |
| `eslint-large.txt` | `npx eslint src` in the 89-file project (the same with and without `AI_AGENT`/`CLAUDECODE`) | ESLint 10.17.0 | 1 |
| `install-npm.txt` | `npm install --save-dev jest eslint @eslint/js globals` | npm 11.19.1 | 0 |
| `install-npm-404.txt` | `npm install --save-dev <missing package>` | npm 11.19.1 | 1 |
| `install-pnpm.txt` | `pnpm add -D vitest typescript @types/node` | pnpm 12.29.0 | 0 |
| `install-pnpm-404.txt` | `pnpm add -D <missing package>` | pnpm 12.29.0 | 1 |
| `install-bun.txt` | `bun add -d left-pad is-number` | Bun 1.3.14 | 0 |
| `install-npm-gyp.txt` | `npm install ./native`: a native addon that does not compile (13 errors, 1 warning) | npm 11.19.1, node-gyp 12.4.0 | 1 |
| `install-pnpm-gyp.txt` | `pnpm add file:native`: the same addon | pnpm 12.29.0, node-gyp 12.3.0 | 1 |
| `install-npm-force.txt` | `npm install --ignore-scripts --force react@18 react-dom@18 react-redux@5 react-router-dom@4 react-select@2 @material-ui/core@4 enzyme-adapter-react-16 react-helmet@5` in an empty `npm init -y` folder: 18 peer dependency overrides | npm 11.19.1 | 0 |
| `log-python.txt` | `python3 worker.py`: 200 orders, a payment error every 37th, a JSON error in a webhook, a crash on a broken `config.json` | Python 3.15.2 | 1 |
| `log-java.txt` | `java Worker.java`: the same worker, `java.util.logging` on one line, a cause under each payment error, a crash on `parseInt` | OpenJDK 25.0.4 | 1 |
| `log-go.txt` | `go run main.go`: the same worker with `log/slog`, a panic inside `sort.Slice` | Go 1.27.3 | 1 |
| `log-node.txt` | `node server.mjs`: the same worker with `console`, a crash on a missing `config.json` | Node 24.22.0 | 1 |
| `log-compose-postgres.txt` | `docker compose logs --no-color`: PostgreSQL with every statement logged (pgbench, a missing table, a wrong password) and Redis restarted once | PostgreSQL 16.16, Redis 8.8.6, Docker 29.6 | 0 |
| `other-npm-build-failing.txt` | `npm run build`: a script that prints an esbuild-style error | npm 11.19.1 | 1 |
| `other-pnpm-build-failing.txt` | `pnpm run build`: the same script | pnpm 12.29.0 | 1 |
| `other-git-log.txt` | `git log --format='%h %ad %s' --date=iso -60` in this repo | git | 0 |
| `other-find.txt` | `find src test -type f` in this repo | find | 0 |

The test projects were small on purpose: a cart module with a float rounding failure, a refund test that expects a missing field, a test file importing a module that does not exist, and six passing files. The 154-file project (`vitest-large*`, recorded 2026-12-17) has 150 passing files and every kind of failure Vitest reports differently: assertion diffs, a `TypeError` thrown in application code, a timeout, a file that cannot be imported, an unhandled error thrown from a timer, console output, a skipped and a todo test. Its Jest version (`jest-large*`, 2026-12-17, CommonJS) has the same failures, a snapshot that no longer matches in place of the unhandled error, and console output from three passing files. Past 20 test files Jest prints every failure a second time under "Summary of all failing tests". The many-failures projects (`*-many-failures-agent.txt`) have 20 tests that fail each with its own values and 40 that fail with one error; Vitest groups the 40 under one error, Jest prints each.

## Recording the large ones again

`pnpm bench` builds its projects from these too (`scripts/bench.ts`): a change to one changes what the benchmark's agent runs, so record its output again and check the scenario's facts.

`projects.mjs` writes the ten projects the `*-large*`, `*-many-failures-agent.txt`, `jest-passing.txt`, `install-*-gyp.txt` and `coverage-*.txt` files were recorded in, with the tool versions pinned, and the five programs under `logs/` that wrote the recorded `log-*.txt` files:

```bash
node test/fixtures/output/projects.mjs /tmp/fx      # …, install/npm, install/pnpm, coverage/{vitest,jest}, logs/{python,java,go,node,compose}
cd /tmp/fx/jest/store && npm install
npx jest > jest-large-agent.txt 2>&1                 # from a Claude Code session: agent mode
env -u AI_AGENT -u CLAUDECODE npx jest > jest-large.txt 2>&1
cd /tmp/fx/tsc/shop && npm install
npx tsc --noEmit -p . > tsc-large.txt 2>&1
npx tsc --noEmit -p . --pretty > tsc-large-pretty.txt 2>&1
npx -p typescript@5.9.3 tsc --noEmit -p . --pretty > tsc-large-ts5-pretty.txt 2>&1
cd /tmp/fx/eslint/shop && npm install
npx eslint src > eslint-large.txt 2>&1
cd /tmp/fx/install/npm && npm install ./native > install-npm-gyp.txt 2>&1
cd /tmp/fx/install/pnpm && pnpm add file:native > install-pnpm-gyp.txt 2>&1
cd /tmp/fx/coverage/vitest && npm install
npx vitest run --coverage > coverage-vitest-agent.txt 2>&1
env -u AI_AGENT -u CLAUDECODE npx vitest run --coverage > coverage-vitest.txt 2>&1
cd /tmp/fx/coverage/jest && npm install
npx jest --coverage > coverage-jest-agent.txt 2>&1
env -u AI_AGENT -u CLAUDECODE npx jest --coverage > coverage-jest.txt 2>&1
export TZ=UTC                                        # the logs: times in UTC
cd /tmp/fx/logs/python && python3 worker.py > log-python.txt 2>&1
cd /tmp/fx/logs/java && java Worker.java > log-java.txt 2>&1
cd /tmp/fx/logs/go && go run main.go > log-go.txt 2>&1
cd /tmp/fx/logs/node && node server.mjs > log-node.txt 2>&1
cd /tmp/fx/logs/compose && docker compose up -d --wait && sleep 12   # PostgreSQL restarts once after initdb
docker compose exec -T db pgbench -U app -i -s 1 shop
docker compose exec -T db pgbench -U app -c 2 -t 10 shop
docker compose exec -T db psql -U app shop -c "SELECT * FROM orders WHERE status = 'open'"
docker compose exec -T db psql -U app shop -c "SELECT pg_sleep(1.2)"
docker compose exec -T -e PGPASSWORD=wrong db psql -h db -U app shop -c "SELECT 1"
docker compose restart cache
docker compose logs --no-color > log-compose-postgres.txt 2>&1
docker compose down -v
```

The commands for each file are in the table above. Vitest and ESLint print the project's absolute path: rewrite it to `/home/dev/store`, `/home/dev/api` or `/home/dev/shop` (the coverage project too). The install files name the home folder and the project: rewrite them to `/home/dev` and `/home/dev/app`. The pnpm project allows the addon's build script in `pnpm-workspace.yaml`; without it pnpm 12 skips the build and exits 1 with `ERR_PNPM_IGNORED_BUILDS`. TypeScript 7's `--pretty` output names its own lib files with a relative path that climbs out of the project to your home folder: rewrite it to start at `node_modules/`. The tsc project has one error of each kind in `src/reports/` and an unused `@ts-expect-error` instead of a syntax error, because a syntax error makes tsc report nothing else. File order and timings change from run to run, and some compressor tests name exact lines, so a file recorded again may need those tests updated.

The worker logs name the project folder: rewrite it to `/home/dev/app`. Write them to a file, not a pipe: on macOS Node writes to a pipe asynchronously, and stdout and stderr lines can come out of order. Times change from run to run; the numbers do not.

`log-app.txt`, `log-compose.txt` and `log-nginx-access.txt` are generated, not recorded, in formats taken from the tools that write them: an application log with ISO times, levels and a stack trace (`log-app.txt`); `docker compose logs` with pino JSON lines from one service and PostgreSQL lines from another (`log-compose.txt`); an nginx access log in the combined format (`log-nginx-access.txt`).
