---
name: doctor
description: Check Contunium's setup (Node.js, the plugin, its hook and MCP server, the data folder, settings) and explain any problem.
disable-model-invocation: true
allowed-tools: Bash(node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" doctor --exit-zero)
---

Contunium checked its own setup in this session's environment, with the Node.js and PATH its hooks get:

!`node "${CLAUDE_PLUGIN_ROOT}/dist/cli.mjs" doctor --exit-zero`

Tell the user what this report says, briefly and in plain words. For each problem (✗) and warning (!), say what it means for them and give its fix as written; do not run a fix unless they ask. If the report is missing or says `node` was not found, Contunium's hooks cannot run either: Node.js 22.13 or later has to be installed and on the PATH Claude Code starts with. If nothing is wrong, say so in one sentence.
