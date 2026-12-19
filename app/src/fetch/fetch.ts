import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";
import { VERSION } from "../version.ts";
import { BlockedAddressError, guardedLookup, isBlockedAddress } from "./guard.ts";
import { htmlToMarkdown } from "./html.ts";

export interface FetchOptions {
  /** Allow localhost and private networks. */
  allowPrivate?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
}

export interface FetchedPage {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string | null;
  /** Markdown for HTML pages, the body as is for other text. */
  text: string;
  format: "markdown" | "text";
  bytes: number;
}

export class FetchError extends Error {
  override name = "FetchError";
}

const DEFAULTS = { timeoutMs: 20_000, maxBytes: 10 * 1024 * 1024, maxRedirects: 5 };
const TEXT_TYPES = /^(text\/|application\/(json|xml|xhtml\+xml|javascript|x-javascript|ld\+json|x-ndjson|yaml|x-yaml|toml)|[^;]*\+(json|xml))/i;

/** Downloads a page and turns it into searchable text. */
export async function fetchPage(url: string, options: FetchOptions = {}): Promise<FetchedPage> {
  const settings = { ...DEFAULTS, ...options };
  let current = parseUrl(url);
  const deadline = Date.now() + settings.timeoutMs;

  for (let hop = 0; ; hop++) {
    checkTarget(current, settings.allowPrivate ?? false);
    const response = await get(current, settings.allowPrivate ?? false, deadline);
    const status = response.statusCode ?? 0;

    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      if (hop >= settings.maxRedirects) throw new FetchError(`Too many redirects (more than ${settings.maxRedirects})`);
      current = parseUrl(new URL(response.headers.location, current).toString());
      continue;
    }

    if (status >= 400) {
      response.resume();
      throw new FetchError(`${current} answered HTTP ${status}`);
    }

    const contentType = String(response.headers["content-type"] ?? "text/plain");
    if (!TEXT_TYPES.test(contentType)) {
      response.resume();
      throw new FetchError(`${current} is ${contentType.split(";")[0]}, not text`);
    }
    const body = await readBody(response, settings.maxBytes, deadline);
    const charset = /charset=([^;]+)/i.exec(contentType)?.[1]?.trim().replace(/^"|"$/g, "") ?? "utf-8";
    const raw = decode(body, charset);
    const isHtml = /html/i.test(contentType) || /^\s*<(!doctype html|html)[\s>]/i.test(raw);

    if (isHtml) {
      const { title, markdown } = htmlToMarkdown(raw);
      return { url, finalUrl: current.toString(), status, contentType, title, text: markdown, format: "markdown", bytes: body.length };
    }
    const pretty = /json/i.test(contentType) ? prettyJson(raw) : raw;
    return { url, finalUrl: current.toString(), status, contentType, title: null, text: pretty, format: "text", bytes: body.length };
  }
}

function parseUrl(value: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new FetchError(`Not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new FetchError(`Only http and https URLs can be fetched, not ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) throw new FetchError("URLs with a user name or password are not fetched");
  return parsed;
}

/** Literal IPs skip DNS, so they are checked here; host names are checked in the lookup. */
function checkTarget(url: URL, allowPrivate: boolean): void {
  if (allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedAddress(host)) {
    throw new BlockedAddressError(`${host} is a local or private address; set allowPrivateFetch in ~/.contunium/config.json to allow it`);
  }
  if (/^localhost$|\.localhost$/i.test(host)) {
    throw new BlockedAddressError(`${host} is local; set allowPrivateFetch in ~/.contunium/config.json to allow it`);
  }
}

function get(url: URL, allowPrivate: boolean, deadline: number): Promise<IncomingMessage> {
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        headers: {
          "user-agent": `contunium/${VERSION}`,
          accept: "text/html,text/markdown,text/plain,application/json;q=0.9,*/*;q=0.5",
          "accept-encoding": "gzip, deflate, br",
        },
        ...(allowPrivate ? {} : { lookup: guardedLookup }),
        timeout: Math.max(1, deadline - Date.now()),
      },
      resolve,
    );
    req.on("timeout", () => req.destroy(new FetchError(`${url} did not answer in time`)));
    req.on("error", (error) => {
      const cause = (error as { cause?: unknown }).cause;
      reject(cause instanceof BlockedAddressError ? cause : error instanceof BlockedAddressError ? error : new FetchError(`${url}: ${error.message}`));
    });
    req.end();
  });
}

function readBody(response: IncomingMessage, maxBytes: number, deadline: number): Promise<Buffer> {
  const encoding = String(response.headers["content-encoding"] ?? "").toLowerCase();
  let stream: Readable = response;
  if (encoding === "gzip" || encoding === "x-gzip") stream = response.pipe(createGunzip());
  else if (encoding === "deflate") stream = response.pipe(createInflate());
  else if (encoding === "br") stream = response.pipe(createBrotliDecompress());

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      response.destroy();
      reject(new FetchError("The page took too long to download"));
    }, Math.max(1, deadline - Date.now()));
    stream.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        clearTimeout(timer);
        response.destroy();
        reject(new FetchError(`The page is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    stream.on("error", (error) => {
      clearTimeout(timer);
      reject(new FetchError(`Could not read the page: ${error.message}`));
    });
  });
}

function decode(body: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString("utf8");
  }
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
