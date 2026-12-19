// Writes the test projects the large Vitest and Jest fixtures were recorded in.
// Usage: node test/fixtures/output/projects.mjs <folder>
// Makes <folder>/vitest/store, <folder>/vitest/api, <folder>/jest/store,
// <folder>/jest/api, <folder>/tsc/shop, <folder>/eslint/shop, <folder>/install/npm,
// <folder>/install/pnpm and the log writers under <folder>/logs/; the README next to this file says
// how to record them.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const root = process.argv[2];
if (!root) {
  console.error("usage: node projects.mjs <folder>");
  process.exit(2);
}

function write(project, path, text) {
  const file = join(resolve(root), project, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** 150 files of passing tests; every 50th prints, and `failing` adds a failing test to some. */
function modules(project, extension, header, failing = {}) {
  for (let m = 1; m <= 150; m++) {
    const cases = [];
    for (let c = 1; c <= 6; c++) cases.push(`  test("handles case ${c} with the default settings", () => { expect(${c} * ${m}).toBe(${c * m}); });`);
    if (m % 50 === 0) cases.push(`  test("prints progress", () => { for (let i = 0; i < 5; i++) console.log("module ${m} step", i, "done"); });`);
    if (failing[m]) cases.push(failing[m]);
    write(project, `src/modules/module${m}.test.${extension}`, `${header}describe("module ${m}", () => {\n${cases.join("\n")}\n});\n`);
  }
}

const packageJson = (name, script, extra) => JSON.stringify({ name, version: "1.0.0", private: true, ...extra, scripts: { test: script } }) + "\n";

// ---------------------------------------------------------------- Vitest 5.1.2, 154 files: vitest-large*.txt

const VITEST = 'import { describe, expect, test } from "vitest";\n';
write("vitest/store", "package.json", packageJson("store", "vitest run", { type: "module", devDependencies: { vitest: "5.1.2" } }));
write("vitest/store", "src/orders/pricing.ts", `export interface Line { sku: string; price: number; qty: number }
export interface Order { id: number; lines: Line[]; coupon?: { code: string; percent: number } }
export function subtotal(order: Order): number {
  return order.lines.reduce((sum, line) => sum + line.price * line.qty, 0);
}
export function applyCoupon(order: Order): number {
  const base = subtotal(order);
  return base - base * (order.coupon!.percent / 100);
}
export function taxFor(order: Order, rates: Record<string, number>): number {
  return order.lines.reduce((sum, line) => sum + line.price * line.qty * rates[line.sku.slice(0, 2)].rate, 0);
}
`);
write("vitest/store", "src/orders/pricing.test.ts", `import { describe, expect, test } from "vitest";
import { applyCoupon, subtotal, taxFor, type Order } from "./pricing.ts";
const order: Order = { id: 1, lines: [{ sku: "BK-1", price: 12.5, qty: 2 }, { sku: "PN-7", price: 3, qty: 4 }] };
describe("pricing", () => {
  test("subtotal adds every line", () => { expect(subtotal(order)).toBe(37); });
  test("coupon takes its percent off", () => {
    expect(applyCoupon({ ...order, coupon: { code: "TEN", percent: 10 } })).toBe(33.3);
  });
  test("no coupon means full price", () => { expect(applyCoupon(order)).toBe(37); });
  test("tax uses the rate of the sku prefix", () => {
    expect(taxFor(order, { BK: { rate: 0.1 } } as never)).toBeCloseTo(2.5 + 1.2);
  });
  test.skip("multi-currency orders", () => {});
  test.todo("rounding per line");
});
`);
write("vitest/store", "src/orders/invoice.test.ts", `import { describe, expect, test } from "vitest";
function invoice(id: number) {
  return { id, number: \`INV-\${id}\`, status: "open", lines: [{ sku: "BK-1", qty: 2 }], totals: { net: 25, tax: 2.5, gross: 27.5 } };
}
describe("invoice", () => {
  test("is created open with totals", () => {
    expect(invoice(7)).toEqual({ id: 7, number: "INV-0007", status: "open", lines: [{ sku: "BK-1", qty: 2 }], totals: { net: 25, tax: 2.5, gross: 27.5 } });
  });
  test("sends the email in time", async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }, 100);
  test("background sync does not throw", () => {
    setTimeout(() => { throw new Error("sync worker crashed: connection refused 127.0.0.1:5432"); }, 1);
  });
});
`);
write("vitest/store", "src/catalog/search.test.ts", `import { describe, expect, test } from "vitest";
const index = ["red shoe", "blue shoe", "red hat"];
const find = (q: string) => index.filter((item) => item.includes(q));
describe("catalog search", () => {
  for (const [q, n] of [["red", 3], ["shoe", 3], ["hat", 2]] as const) {
    test(\`finds \${n} items for "\${q}"\`, () => { expect(find(q)).toHaveLength(n); });
  }
  test("logs slow queries", () => {
    for (let i = 0; i < 12; i++) console.log(\`[search] query #\${i} took \${200 + i}ms: SELECT * FROM items WHERE title LIKE '%red%'\`);
    console.warn("[search] index is stale, rebuilding in background");
    expect(find("red")).toHaveLength(2);
  });
});
`);
write("vitest/store", "src/catalog/import.test.ts", `import { expect, test } from "vitest";
import { parseCsv } from "./csv.ts";
test("imports a csv", () => { expect(parseCsv("a,b")).toEqual([["a", "b"]]); });
`);
modules("vitest/store", "ts", VITEST);

// ---------------------------------------------------------------- Vitest, 60 failing tests: vitest-many-failures-agent.txt

write("vitest/api", "package.json", packageJson("api", "vitest run", { type: "module", devDependencies: { vitest: "5.1.2" } }));
write("vitest/api", "src/client.ts", `export async function get(path: string): Promise<{ status: number; body: unknown }> {
  throw new Error(\`connect ECONNREFUSED 127.0.0.1:8080 (GET \${path.split("/")[1]})\`);
}
`);
write("vitest/api", "src/routes.test.ts", `import { describe, expect, test } from "vitest";
import { get } from "./client.ts";
describe("routes", () => {
  for (let i = 1; i <= 40; i++) {
    test(\`GET /orders/\${i} answers 200\`, async () => {
      expect((await get(\`/orders/\${i}\`)).status).toBe(200);
    });
  }
});
`);
write("vitest/api", "src/rules.test.ts", `import { describe, expect, test } from "vitest";
const limit = (tier: string, n: number) => (tier === "gold" ? n * 2 : n);
describe("rate limit rules", () => {
  for (let i = 1; i <= 20; i++) {
    test(\`tier \${i} gets \${i * 10} requests\`, () => {
      expect(limit(i % 2 ? "silver" : "gold", i * 10)).toBe(i * 10 + 1);
    });
  }
});
`);

// ---------------------------------------------------------------- Jest 30.5.2, 154 files: jest-large*.txt, jest-passing.txt
// The Vitest project in CommonJS, with a snapshot that no longer matches in place of the unhandled error.

write("jest/store", "package.json", packageJson("store", "jest", { devDependencies: { jest: "30.5.2" } }));
write("jest/store", "src/orders/pricing.js", `function subtotal(order) {
  return order.lines.reduce((sum, line) => sum + line.price * line.qty, 0);
}
function applyCoupon(order) {
  const base = subtotal(order);
  return base - base * (order.coupon.percent / 100);
}
function taxFor(order, rates) {
  return order.lines.reduce((sum, line) => sum + line.price * line.qty * rates[line.sku.slice(0, 2)].rate, 0);
}
module.exports = { subtotal, applyCoupon, taxFor };
`);
write("jest/store", "src/orders/pricing.test.js", `const { applyCoupon, subtotal, taxFor } = require("./pricing");
const order = { id: 1, lines: [{ sku: "BK-1", price: 12.5, qty: 2 }, { sku: "PN-7", price: 3, qty: 4 }] };
describe("pricing", () => {
  test("subtotal adds every line", () => { expect(subtotal(order)).toBe(37); });
  test("coupon takes its percent off", () => {
    expect(applyCoupon({ ...order, coupon: { code: "TEN", percent: 10 } })).toBe(33.4);
  });
  test("no coupon means full price", () => { expect(applyCoupon(order)).toBe(37); });
  test("tax uses the rate of the sku prefix", () => {
    expect(taxFor(order, { BK: { rate: 0.1 } })).toBeCloseTo(2.5 + 1.2);
  });
  test.skip("multi-currency orders", () => {});
  test.todo("rounding per line");
});
`);
write("jest/store", "src/orders/invoice.test.js", `function invoice(id) {
  return { id, number: \`INV-\${id}\`, status: "open", lines: [{ sku: "BK-1", qty: 2 }], totals: { net: 25, tax: 2.5, gross: 27.5 } };
}
describe("invoice", () => {
  test("is created open with totals", () => {
    expect(invoice(7)).toEqual({ id: 7, number: "INV-0007", status: "open", lines: [{ sku: "BK-1", qty: 2 }], totals: { net: 25, tax: 2.5, gross: 27.5 } });
  });
  test("sends the email in time", async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }, 100);
  test("renders the pdf header", () => {
    expect({ title: "Invoice INV-7", issuer: "Store Ltd", lines: 1 }).toMatchSnapshot();
  });
});
`);
write("jest/store", "src/orders/__snapshots__/invoice.test.js.snap", `// Jest Snapshot v1, https://jestjs.io/docs/snapshot-testing

exports[\`invoice renders the pdf header 1\`] = \`
{
  "issuer": "Store Inc",
  "lines": 1,
  "title": "Invoice INV-7",
}
\`;
`);
write("jest/store", "src/catalog/search.test.js", `const index = ["red shoe", "blue shoe", "red hat"];
const find = (q) => index.filter((item) => item.includes(q));
describe("catalog search", () => {
  for (const [q, n] of [["red", 3], ["shoe", 3], ["hat", 2]]) {
    test(\`finds \${n} items for "\${q}"\`, () => { expect(find(q)).toHaveLength(n); });
  }
  test("logs slow queries", () => {
    for (let i = 0; i < 12; i++) console.log(\`[search] query #\${i} took \${200 + i}ms: SELECT * FROM items WHERE title LIKE '%red%'\`);
    console.warn("[search] index is stale, rebuilding in background");
    expect(find("red")).toHaveLength(2);
  });
});
`);
write("jest/store", "src/catalog/import.test.js", `const { parseCsv } = require("./csv");
test("imports a csv", () => { expect(parseCsv("a,b")).toEqual([["a", "b"]]); });
`);
modules("jest/store", "js", "", { 77: '  test("keeps the cache warm", () => { expect(new Map([["a", 1]]).get("b")).toBeDefined(); });' });

// ---------------------------------------------------------------- Jest, 60 failing tests: jest-many-failures-agent.txt

write("jest/api", "package.json", packageJson("api", "jest", { devDependencies: { jest: "30.5.2" } }));
write("jest/api", "src/client.js", `async function get(path) {
  throw new Error(\`connect ECONNREFUSED 127.0.0.1:8080 (GET \${path.split("/")[1]})\`);
}
module.exports = { get };
`);
write("jest/api", "src/routes.test.js", `const { get } = require("./client");
describe("routes", () => {
  for (let i = 1; i <= 40; i++) {
    test(\`GET /orders/\${i} answers 200\`, async () => {
      expect((await get(\`/orders/\${i}\`)).status).toBe(200);
    });
  }
});
`);
write("jest/api", "src/rules.test.js", `const limit = (tier, n) => (tier === "gold" ? n * 2 : n);
describe("rate limit rules", () => {
  for (let i = 1; i <= 20; i++) {
    test(\`tier \${i} gets \${i * 10} requests\`, () => {
      expect(limit(i % 2 ? "silver" : "gold", i * 10)).toBe(i * 10 + 1);
    });
  }
});
`);

// ---------------------------------------------------------------- TypeScript 7.0.2, 72 files with errors: tsc-large*.txt
// A refactor left half done: Order.total became grandTotal and formatMoney became format, so two
// errors repeat across the order files; the report files each have a different one.

write("tsc/shop", "package.json", JSON.stringify({ name: "shop", version: "1.0.0", private: true, type: "module", devDependencies: { typescript: "7.0.2" }, scripts: { typecheck: "tsc --noEmit -p ." } }) + "\n");
write("tsc/shop", "tsconfig.json", JSON.stringify({ compilerOptions: { target: "es2024", module: "nodenext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: [] }, include: ["src"] }) + "\n");
write("tsc/shop", "src/types.ts", `export interface Money { amount: number; currency: string }
export interface Line { sku: string; qty: number; price: Money }
export interface Customer { name: string; email: string }
export interface Order { id: number; lines: Line[]; grandTotal: Money; status: "open" | "paid" | "refunded"; customer?: Customer }
export interface Ticket { id: string; subject: string }
`);
write("tsc/shop", "src/money.ts", `import type { Money } from "./types.ts";
export function format(money: Money): string {
  return \`\${money.amount.toFixed(2)} \${money.currency}\`;
}
export function add(a: Money, b: Money): Money {
  return { amount: a.amount + b.amount, currency: a.currency };
}
`);
for (let n = 1; n <= 60; n++) {
  const name = n <= 24 ? "formatMoney" : "format";
  const customer = n % 10 === 0 ? `\n  console.log(\`for \${order.customer.name}\`);` : "";
  write("tsc/shop", `src/orders/order${n}.ts`, `import type { Order } from "../types.ts";
import { ${name} } from "../money.ts";
export function summary${n}(order: Order): string {${customer}
  return \`#\${order.id}: \${order.lines.length} lines, \${${name}(order.total)}\`;
}
`);
}
const reports = [
  // An argument of the wrong type, with the reason under it.
  `import type { Order, Ticket } from "../types.ts";
function open(ticket: Ticket): string { return ticket.subject; }
export function escalate(order: Order): string {
  return open(order);
}
`,
  // A property of the wrong type deep in a literal.
  `import type { Line } from "../types.ts";
export const sample: Line[] = [{ sku: "BK-1", qty: "2", price: { amount: 10, currency: "EUR" } }];
`,
  // A missing property.
  `import type { Money } from "../types.ts";
export const fee: Money = { amount: 2 };
`,
  // No overload matches.
  `export const days = Array.from(7);
`,
  // Too few arguments.
  `import { add } from "../money.ts";
export const total = add({ amount: 1, currency: "EUR" });
`,
  // Parameters with no type.
  `export function byStatus(orders, status) {
  return orders.filter((order) => order.status === status);
}
`,
  // A module that does not exist.
  `import { exportCsv } from "../legacy/export.ts";
export const csv = exportCsv([]);
`,
  // A literal that is not one of the union.
  `import type { Order } from "../types.ts";
export const initial: Order["status"] = "pending";
`,
  // A directive with nothing to expect (a syntax error would hide every other error: tsc stops after those).
  `// @ts-expect-error
export const weights = { small: 1, large: 3 };
`,
  // A long reason: a generic type that does not match.
  `import type { Order } from "../types.ts";
export const pending: Map<string, Order[]> = new Map([["a", [{ id: 1, lines: [], grandTotal: { amount: 1, currency: "EUR" }, status: "pending" }]]]);
`,
];
reports.forEach((text, i) => write("tsc/shop", `src/reports/report${i + 1}.ts`, text));

// ---------------------------------------------------------------- ESLint 10.17.0, 89 files: eslint-large*.txt

write("eslint/shop", "package.json", JSON.stringify({ name: "shop", version: "1.0.0", private: true, type: "module", devDependencies: { eslint: "10.17.0", "@eslint/js": "10.0.1", globals: "17.15.0" }, scripts: { lint: "eslint src" } }) + "\n");
write("eslint/shop", "eslint.config.js", `import js from "@eslint/js";
import globals from "globals";

export default [
  js.configs.recommended,
  {
    languageOptions: { globals: globals.node },
    rules: { eqeqeq: "error", "no-var": "error", "prefer-const": "warn", "no-console": "warn", curly: "warn" },
  },
];
`);
// The same few problems in every handler, as a codebase that never ran its linter has them.
for (let n = 1; n <= 80; n++) {
  const lines = [`import { readFile } from "node:fs/promises";`, `import { join } from "node:path";`, ``];
  lines.push(`export async function handle${n}(request, response, next) {`);
  lines.push(`  let path = join("data", request.params.id + ".json");`);
  if (n % 7 === 0) lines.push(`  var retries = 3;`, `  if (retries > 0) response.setHeader("x-retries", String(retries));`);
  if (n % 5 === 0) lines.push(`  if (request.query.format == "csv") return next();`);
  if (n % 4 === 0) lines.push(`  if (!request.params.id) return response.status(400).end();`);
  if (n % 3 === 0) lines.push(`  console.log("handler ${n}", path);`);
  lines.push(`  const body = await readFile(path, "utf8");`, `  let parsed = JSON.parse(body);`, `  response.json({ id: request.params.id, items: parsed.items });`, `}`, ``);
  write("eslint/shop", `src/handlers/handler${n}.js`, lines.join("\n"));
}
// One of each rarer problem.
const legacy = {
  "audit.js": `export function audit(entries) {\n  let entry;\n  while (entry = entries.shift()) {\n    if (true) console.info(entry);\n  }\n}\n`,
  "config.js": `export const defaults = { port: 8080, host: "0.0.0.0", port: 8081 };\n`,
  "report.js": `export function report(rows) {\n  return rows.length;\n  console.log("done");\n}\n`,
  "retry.js": `export function retry(fn) {\n  try {\n    return fn();\n  } catch (error) {}\n}\n`,
  "owners.js": `export function owns(map, key) {\n  return map.hasOwnProperty(key);\n}\n`,
  "session.js": `export function session(request) {\n  return currentUser(request) || anonymous;\n}\n`,
  "broken.js": `export function broken(items) {\n  return items.map((item) => { item.id );\n}\n`,
  "cache.js": `export function lookup(cache, key) {\n  if (key = "") return null;\n  return cache[key];\n}\n`,
  "export.js": `export function toCsv(rows) {\n  const header = Object.keys(rows[0]).join(",");\n  const header = "id";\n  return header;\n}\n`,
};
for (const [name, text] of Object.entries(legacy)) write("eslint/shop", `src/legacy/${name}`, text);

// ---------------------------------------------------------------- npm 11.19.1 and pnpm 12.29.0: install-*-gyp*.txt

// A native addon written for an old V8: it no longer compiles. Our own code, so installing it runs nothing from the registry.
const addon = {
  "package.json": JSON.stringify({ name: "native-hash", version: "1.0.0", main: "index.js", scripts: { install: "node-gyp rebuild" }, gypfile: true }) + "\n",
  "binding.gyp": JSON.stringify({ targets: [{ target_name: "hash", sources: ["src/hash.cc", "src/digest.cc"] }] }) + "\n",
  "src/digest.h": "const char* digest(const char* input);\n",
  "src/digest.cc": `#include "digest.h"\n#include <string>\n\nconst char* digest(const char* input) {\n  std::string out = input\n  return out.c_str();\n}\n`,
  "src/hash.cc": `#include <node.h>
#include "digest.h"

namespace hash {
using v8::FunctionCallbackInfo;
using v8::Handle;
using v8::Isolate;
using v8::Local;
using v8::Number;
using v8::Object;
using v8::String;
using v8::Value;

void Hash(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();
  String::Utf8Value input(args[0]);
  args.GetReturnValue().Set(String::NewFromUtf8(isolate, digest(*input)));
}

void Length(const FunctionCallbackInfo<Value>& args) {
  Local<String> text = args[0]->ToString();
  args.GetReturnValue().Set(Number::New(args.GetIsolate(), text->Length()));
}

void Rounds(const FunctionCallbackInfo<Value>& args) {
  int rounds = args[1]->Int32Value();
  bool fast = args[2]->BooleanValue();
  args.GetReturnValue().Set(rounds * (fast ? 1 : 2));
}

void Options(const FunctionCallbackInfo<Value>& args) {
  Isolate* isolate = args.GetIsolate();
  Local<Object> options = args[0]->ToObject();
  Local<Value> salt = options->Get(String::NewFromUtf8(isolate, "salt"));
  options->Set(String::NewFromUtf8(isolate, "used"), salt);
  args.GetReturnValue().Set(options);
}

Handle<Value> Legacy(const FunctionCallbackInfo<Value>& args) {
  return args[0]->ToNumber();
}

void Init(Handle<Object> exports) {
  NODE_SET_METHOD(exports, "hash", Hash);
  NODE_SET_METHOD(exports, "length", Length);
  NODE_SET_METHOD(exports, "rounds", Rounds);
  NODE_SET_METHOD(exports, "options", Options);
}

NODE_MODULE(NODE_GYP_MODULE_NAME, Init)
}
`,
};
for (const [path, text] of Object.entries(addon)) {
  write("install/npm", `native/${path}`, text);
  write("install/pnpm", `native/${path}`, text);
}
write("install/npm", "package.json", JSON.stringify({ name: "app", version: "1.0.0", private: true }) + "\n");
write("install/pnpm", "package.json", JSON.stringify({ name: "app", version: "1.0.0", private: true }) + "\n");
// pnpm runs no install script it was not allowed to.
write("install/pnpm", "pnpm-workspace.yaml", 'allowBuilds:\n  "native-hash@file:native": true\n');

// ---------------------------------------------------------------- Logs: log-python.txt, log-java.txt, log-go.txt, log-node.txt, log-compose-real.txt
// One order worker in four languages: 200 orders, the same pseudo-random
// numbers, debug, info and warning lines, a payment error every 37th order,
// one error through the language's own library, and a crash at the end.

write("logs/python", "worker.py", `import json
import logging
import sys
import time

logging.basicConfig(level=logging.DEBUG, stream=sys.stdout, format="%(asctime)s %(levelname)s [%(name)s] %(message)s")
orders = logging.getLogger("orders")
cache = logging.getLogger("cache")
db = logging.getLogger("db")

seed = 7


def rand(n):
    global seed
    seed = (seed * 1103515245 + 12345) % 2147483648
    return (seed >> 16) % n


class PaymentError(Exception):
    pass


def charge(order):
    if order % 37 == 0:
        raise PaymentError(f"card_declined for order {order}")


def handle_webhook(body):
    return json.loads(body)["order"]


def load_config(path):
    with open(path) as f:
        return json.load(f)


for i in range(200):
    order = 4000 + i
    r = rand(100)
    if r < 10:
        cache.debug("hit ratio 0.%d", 80 + rand(20))
    try:
        charge(order)
    except PaymentError:
        orders.exception("charge failed for order %d", order)
        continue
    if i == 120:
        try:
            handle_webhook('{"order": 4120, "status": ')
        except json.JSONDecodeError:
            orders.exception("could not parse webhook payload")
    orders.info("processed order %d in %dms", order, 10 + rand(90))
    if 10 <= r < 22:
        db.warning("slow query took %dms", 1000 + rand(900))
    if i % 15 == 0:
        orders.info("queue depth %d", rand(40))
    time.sleep(0.005)

workers = load_config("config.json")["workers"]
`);
write("logs/python", "config.json", '{"workers": 4,}\n');

write("logs/java", "Worker.java", `import java.util.logging.Level;
import java.util.logging.Logger;

public class Worker {
    static long seed = 7;

    static int rand(int n) {
        seed = (seed * 1103515245L + 12345) % 2147483648L;
        return (int) ((seed >> 16) % n);
    }

    static class PaymentException extends RuntimeException {
        PaymentException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    static void charge(int order) {
        if (order % 37 != 0) return;
        try {
            Integer.parseInt("declined-" + order);
        } catch (NumberFormatException e) {
            throw new PaymentException("could not read the gateway's answer for order " + order, e);
        }
    }

    static int workers(String value) {
        return Integer.parseInt(value.trim());
    }

    public static void main(String[] args) throws Exception {
        System.setProperty("java.util.logging.SimpleFormatter.format", "%1$tFT%1$tT.%1$tLZ %4$s [%3$s] %5$s%6$s%n");
        Logger orders = Logger.getLogger("orders");
        Logger cache = Logger.getLogger("cache");
        Logger db = Logger.getLogger("db");
        for (int i = 0; i < 200; i++) {
            int order = 4000 + i;
            int r = rand(100);
            if (r < 10) cache.info("hit ratio 0." + (80 + rand(20)));
            try {
                charge(order);
            } catch (PaymentException e) {
                orders.log(Level.SEVERE, "charge failed for order " + order, e);
                continue;
            }
            orders.info("processed order " + order + " in " + (10 + rand(90)) + "ms");
            if (r >= 10 && r < 22) db.warning("slow query took " + (1000 + rand(900)) + "ms");
            if (i % 15 == 0) orders.info("queue depth " + rand(40));
            Thread.sleep(5);
        }
        System.out.println("workers: " + workers(System.getenv().getOrDefault("WORKERS", "four")));
    }
}
`);

write("logs/go", "go.mod", "module worker\n\ngo 1.27\n");
write("logs/go", "main.go", `package main

import (
	"errors"
	"fmt"
	"log/slog"
	"os"
	"sort"
	"time"
)

var seed uint32 = 7

func rand(n int) int {
	seed = seed*1103515245 + 12345
	return int((seed>>16)&0x7fff) % n
}

type job struct {
	order int
	tags  []string
}

var errDeclined = errors.New("card_declined")

func charge(order int) error {
	if order%37 == 0 {
		return fmt.Errorf("charge order %d: %w", order, errDeclined)
	}
	return nil
}

func tagsFor(order int) []string {
	if order == 4150 {
		return nil
	}
	return []string{"priority"}
}

func main() {
	log := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelDebug}))
	var jobs []job
	for i := 0; i < 200; i++ {
		order := 4000 + i
		r := rand(100)
		if r < 10 {
			log.Debug("cache hit", "ratio", 0.8+float64(rand(20))/100)
		}
		if err := charge(order); err != nil {
			log.Error("charge failed", "order", order, "err", err)
			continue
		}
		log.Info("processed order", "order", order, "ms", 10+rand(90))
		if r >= 10 && r < 22 {
			log.Warn("slow query", "ms", 1000+rand(900))
		}
		if i%15 == 0 {
			log.Info("queue depth", "jobs", rand(40))
		}
		jobs = append(jobs, job{order: order, tags: tagsFor(order)})
		time.Sleep(5 * time.Millisecond)
	}
	sort.Slice(jobs, func(a, b int) bool { return jobs[a].tags[0] < jobs[b].tags[0] })
}
`);

write("logs/node", "server.mjs", `import { readFileSync } from "node:fs";

let seed = 7;
const rand = (n) => {
  seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
  return (seed >>> 16) % n;
};
const line = (level, scope, message) => \`\${new Date().toISOString()} \${level.padEnd(5)} [\${scope}] \${message}\`;

class PaymentError extends Error {
  constructor(message) {
    super(message);
    this.name = "PaymentError";
    this.code = "card_declined";
  }
}

function charge(order) {
  if (order % 37 === 0) throw new PaymentError(\`card_declined for order \${order}\`);
}

function handleWebhook(body) {
  return JSON.parse(body).order;
}

for (let i = 0; i < 200; i++) {
  const order = 4000 + i;
  const r = rand(100);
  if (r < 10) console.log(line("DEBUG", "cache", \`hit ratio 0.\${80 + rand(20)}\`));
  try {
    charge(order);
  } catch (error) {
    console.error(line("ERROR", "orders", \`charge failed for order \${order}\`), error);
    continue;
  }
  if (i === 120) {
    try {
      handleWebhook('{"order": 4120, "status": ');
    } catch (error) {
      console.error(line("ERROR", "orders", "could not parse webhook payload"), error);
    }
  }
  console.log(line("INFO", "orders", \`processed order \${order} in \${10 + rand(90)}ms\`));
  if (r >= 10 && r < 22) console.log(line("WARN", "db", \`slow query took \${1000 + rand(900)}ms\`));
  if (i % 15 === 0) console.log(line("INFO", "orders", \`queue depth \${rand(40)}\`));
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const config = JSON.parse(readFileSync(new URL("./config.json", import.meta.url), "utf8"));
console.log(line("INFO", "orders", \`workers: \${config.workers}\`));
`);

write("logs/compose", "compose.yaml", `services:
  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: app
      POSTGRES_DB: shop
    command: ["postgres", "-c", "log_min_duration_statement=0"]
  cache:
    image: redis:8.8-alpine
`);

// ---------------------------------------------------------------- Coverage: coverage-*.txt
// 100 modules in 10 folders, the same for Vitest (TypeScript, v8) and Jest
// (CommonJS, Babel): by the last digit of their number, modules 0-4 are
// fully tested, 5-6 lack a test of one function, 7 takes one branch of
// three, 8 is tested in one function only, 9 has no test at all. The
// thresholds are not met.

const AREAS = ["billing", "catalog", "inventory", "notify", "orders", "payments", "reports", "search", "shipping", "users"];
function coverageModule(m, typed) {
  const t = (type) => (typed ? `: ${type}` : "");
  const exported = (name, params, type, body) =>
    typed ? `export function ${name}(${params})${t(type)} {\n${body}\n}\n` : `function ${name}(${params.replace(/\??: \w+/g, "")}) {\n${body}\n}\n`;
  const code = [
    exported(`price${m}`, "qty: number, unit: number", "number", "  if (qty <= 0) return 0;\n  return qty * unit;"),
    exported(`discount${m}`, "total: number, code?: string", "number", '  if (code === "HALF") return total / 2;\n  if (code === "TENTH") return total * 0.9;\n  return total;'),
    exported(`label${m}`, "name: string", "string", `  return \`#${m} \${name}\`;`),
  ].join("\n");
  return typed ? code : `${code}\nmodule.exports = { price${m}, discount${m}, label${m} };\n`;
}
function coverageTest(m, header, from) {
  const kind = m % 10;
  const cases = [];
  if (kind <= 6 || kind === 7) cases.push(`  test("prices", () => { expect(price${m}(2, 5)).toBe(10); expect(price${m}(0, 5)).toBe(0); });`);
  if (kind <= 4) cases.push(`  test("discounts", () => { expect(discount${m}(10, "HALF")).toBe(5); expect(discount${m}(10, "TENTH")).toBe(9); expect(discount${m}(10)).toBe(10); });`);
  if (kind === 7) cases.push(`  test("discounts", () => { expect(discount${m}(10, "HALF")).toBe(5); });`);
  if (kind !== 7) cases.push(`  test("labels", () => { expect(label${m}("x")).toBe("#${m} x"); });`);
  return `${header(m, from)}describe("module ${m}", () => {\n${cases.join("\n")}\n});\n`;
}
for (let m = 1; m <= 100; m++) {
  const area = AREAS[Math.floor((m - 1) / 10)];
  write("coverage/vitest", `src/${area}/m${m}.ts`, coverageModule(m, true));
  write("coverage/jest", `src/${area}/m${m}.js`, coverageModule(m, false));
  if (m % 10 === 9) continue;
  write(
    "coverage/vitest",
    `test/${area}/m${m}.test.ts`,
    coverageTest(m, (n) => `import { describe, expect, test } from "vitest";\nimport { price${n}, discount${n}, label${n} } from "../../src/${area}/m${n}.ts";\n`),
  );
  write("coverage/jest", `test/${area}/m${m}.test.js`, coverageTest(m, (n) => `const { price${n}, discount${n}, label${n} } = require("../../src/${area}/m${n}");\n`));
}
write("coverage/vitest", "package.json", packageJson("shop", "vitest run --coverage", { type: "module", devDependencies: { vitest: "5.1.2", "@vitest/coverage-v8": "5.1.2" } }));
write(
  "coverage/vitest",
  "vitest.config.ts",
  `import { defineConfig } from "vitest/config";\n\nexport default defineConfig({\n  test: {\n    coverage: { provider: "v8", include: ["src/**/*.ts"], reporter: ["text"], thresholds: { lines: 90, branches: 85 } },\n  },\n});\n`,
);
write(
  "coverage/jest",
  "package.json",
  packageJson("shop", "jest --coverage", {
    devDependencies: { jest: "30.5.2" },
    jest: { collectCoverageFrom: ["src/**/*.js"], coverageReporters: ["text"], coverageThreshold: { global: { lines: 90, branches: 85 } } },
  }),
);
