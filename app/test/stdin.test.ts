import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readInput } from "../src/cli/stdin.ts";

describe("readInput", () => {
  it("reads to the end", async () => {
    const stream = new PassThrough();
    const reading = readInput(stream);
    stream.write("ok 1\n");
    stream.end("ok 2\n");
    expect(await reading).toEqual({ text: "ok 1\nok 2\n" });
  });

  it("keeps the first maxBytes and still drains the rest", async () => {
    const stream = new PassThrough();
    const reading = readInput(stream, { maxBytes: 6 });
    stream.write("abcd");
    stream.write("efgh");
    stream.end("ijkl");
    expect(await reading).toEqual({ text: "abcdef", cut: "size" });
    expect(stream.readableEnded).toBe(true);
  });

  it("stops at a termination signal with what has arrived, then lets signals through again", async () => {
    const stream = new PassThrough();
    const process = new EventEmitter();
    const reading = readInput(stream, { signals: process });
    stream.write("FAIL a.test.ts\n");
    await new Promise((done) => setImmediate(done));
    expect(process.listenerCount("SIGTERM")).toBe(1);
    process.emit("SIGTERM");
    expect(await reading).toEqual({ text: "FAIL a.test.ts\n", cut: "signal" });
    expect(process.listenerCount("SIGTERM")).toBe(0);
    expect(stream.destroyed).toBe(true);
  });
});
