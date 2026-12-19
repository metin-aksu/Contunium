import { describe, expect, it } from "vitest";
import { BlockedAddressError, guardedLookup, isBlockedAddress } from "../src/fetch/guard.ts";
import { fetchPage } from "../src/fetch/fetch.ts";

describe("isBlockedAddress", () => {
  const blocked = [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd12:3456::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::10.0.0.1", "[::1]", "not-an-ip",
  ];
  const allowed = ["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"];

  for (const address of blocked) it(`blocks ${address}`, () => expect(isBlockedAddress(address)).toBe(true));
  for (const address of allowed) it(`allows ${address}`, () => expect(isBlockedAddress(address)).toBe(false));
});

describe("guardedLookup", () => {
  it("refuses a host name that resolves to loopback", async () => {
    const error = await new Promise<Error | null>((resolve) => guardedLookup("localhost", { all: true }, (err) => resolve(err)));
    expect(error).toBeInstanceOf(BlockedAddressError);
  });
});

describe("fetchPage refuses unsafe targets before connecting", () => {
  const cases: Array<[string, RegExp]> = [
    ["http://127.0.0.1:9/", /local or private/],
    ["http://[::1]:9/", /local or private/],
    ["http://169.254.169.254/latest/meta-data/", /local or private/],
    ["http://localhost:9/", /local/],
    ["http://app.localhost:9/", /local/],
    ["file:///etc/passwd", /Only http and https/],
    ["https://user:pass@example.com/", /user name or password/],
    ["not a url", /Not a valid URL/],
  ];
  for (const [url, message] of cases) {
    it(url, async () => {
      await expect(fetchPage(url)).rejects.toThrow(message);
    });
  }
});
