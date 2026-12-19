// Sums up `claude -p --output-format stream-json --verbose` transcripts from
// real-session trials: the model, each tool call, the size of each tool
// result (what the agent saw), turns, time, and the total size of the tool
// results. Run it on the session with the plugin and on the one without it.
//
//   node scripts/trial-report.mjs with.jsonl without.jsonl
//   node scripts/trial-report.mjs --text with.jsonl      # also what the agent wrote
//   node scripts/trial-report.mjs --result 1 with.jsonl  # the text of the first tool result
//
// The report stays short on purpose: in this repo, Bash output over 6 KB is
// itself summarized by Contunium's hook.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const text = args.includes("--text");
const resultAt = args.includes("--result") ? Number(args[args.indexOf("--result") + 1]) : 0;
const files = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--result");
if (!files.length) {
  console.error("usage: node scripts/trial-report.mjs [--text] [--result N] <transcript.jsonl>...");
  process.exit(1);
}

const cut = (value, max) => (value.length > max ? `${value.slice(0, max)}…` : value);
const resultText = (content) => (Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : (content ?? ""));

for (const file of files) {
  console.log(`===== ${file}`);
  let total = 0;
  let results = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "system" && event.subtype === "init") console.log(`model ${event.model}`);
    if (event.type === "assistant") {
      for (const part of event.message.content ?? []) {
        if (part.type === "tool_use") console.log(`tool  ${part.name} ${cut(JSON.stringify(part.input), 200)}`);
        if (part.type === "text" && text) console.log(`text  ${cut(part.text.replaceAll("\n", " | "), 600)}`);
      }
    }
    if (event.type === "user" && Array.isArray(event.message.content)) {
      for (const part of event.message.content) {
        if (part.type !== "tool_result") continue;
        const body = resultText(part.content);
        const bytes = Buffer.byteLength(body);
        total += bytes;
        results++;
        console.log(`  ->  ${bytes} B${part.is_error ? " (error)" : ""}`);
        if (results === resultAt) console.log(body);
      }
    }
    if (event.type === "result") console.log(`turns ${event.num_turns}, ${(event.duration_ms / 1000).toFixed(1)} s`);
  }
  console.log(`tool results: ${total} B`);
}
