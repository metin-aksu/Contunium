export interface Chunk {
  /** Markdown heading path at the start of the chunk ("Install > macOS"), or "". */
  heading: string;
  /** An exact slice of the input: joining every chunk gives the input back. */
  content: string;
}

export type ChunkFormat = "markdown" | "text" | "auto";

export interface ChunkOptions {
  maxBytes?: number;
  format?: ChunkFormat;
}

const DEFAULT_MAX_BYTES = 4096;
const HEADING = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;

/**
 * Splits text into searchable pieces of at most `maxBytes` UTF-8 bytes.
 *
 * Chunks are lossless slices of the input, so stored output can always be
 * rebuilt exactly. Markdown starts a new chunk at each heading and prefers
 * to cut between paragraphs, never inside a code fence when the fence fits;
 * plain text is cut between lines. A single line longer than the limit is
 * the only thing ever cut mid-line.
 */
export function chunkText(text: string, options: ChunkOptions = {}): Chunk[] {
  const maxBytes = Math.max(64, options.maxBytes ?? DEFAULT_MAX_BYTES);
  if (!text) return [];
  const markdown = resolveFormat(text, options.format ?? "auto") === "markdown";

  const chunks: Chunk[] = [];
  const headingStack: string[] = [];
  let current: string[] = [];
  let currentBytes = 0;
  let currentHeading = "";
  // Index in `current` after which a cut keeps paragraphs and fences whole.
  let lastBreak = -1;
  let inFence: string | null = null;

  const headingPath = () => headingStack.filter(Boolean).join(" > ");

  const emit = (lines: string[], heading: string) => {
    if (lines.length) chunks.push({ heading, content: lines.join("") });
  };

  const flushAll = () => {
    emit(current, currentHeading);
    current = [];
    currentBytes = 0;
    lastBreak = -1;
  };

  for (const line of splitLines(text)) {
    const bare = line.replace(/\n$/, "");

    if (markdown && inFence === null) {
      const heading = HEADING.exec(bare);
      if (heading) {
        flushAll();
        const level = heading[1]!.length;
        headingStack.length = level - 1;
        headingStack[level - 1] = cleanHeading(heading[2]!);
      }
    }

    const lineBytes = byteLength(line);

    if (lineBytes > maxBytes) {
      flushAll();
      const heading = markdown ? headingPath() : "";
      for (const piece of splitByBytes(line, maxBytes)) chunks.push({ heading, content: piece });
      continue;
    }

    if (currentBytes + lineBytes > maxBytes) {
      if (markdown && lastBreak >= 0 && lastBreak < current.length - 1) {
        // Cut after the last paragraph or fence end; carry the rest over.
        const carried = current.slice(lastBreak + 1);
        emit(current.slice(0, lastBreak + 1), currentHeading);
        current = carried;
        currentBytes = carried.reduce((sum, l) => sum + byteLength(l), 0);
        lastBreak = -1;
        if (currentBytes + lineBytes > maxBytes) flushAll();
      } else {
        flushAll();
      }
    }

    if (current.length === 0) currentHeading = markdown ? headingPath() : "";
    current.push(line);
    currentBytes += lineBytes;

    if (markdown) {
      const fence = FENCE.exec(bare);
      if (fence) {
        const marker = fence[1]!;
        if (inFence === null) {
          inFence = marker[0]!.repeat(marker.length);
        } else if (marker[0] === inFence[0] && marker.length >= inFence.length) {
          inFence = null;
          lastBreak = current.length - 1;
        }
      } else if (inFence === null && bare.trim() === "") {
        lastBreak = current.length - 1;
      }
    }
  }
  flushAll();
  return chunks;
}

/**
 * Heading text without link syntax: docs sites put permalink anchors in
 * headings ("SQLite[#](#sqlite)"), which would repeat in every path.
 */
export function cleanHeading(text: string): string {
  return (
    text
      .replace(/\[[#¶§]?\]\([^)]*\)/g, "") // bare permalink anchors
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](url) → text
      .replace(/\s+/g, " ")
      .trim() || text.trim()
  );
}

function resolveFormat(text: string, format: ChunkFormat): "markdown" | "text" {
  if (format !== "auto") return format;
  if (text.startsWith("#!")) return "text";
  const sample = text.slice(0, 64 * 1024);
  const headings = sample.match(/^#{1,6}[ \t]+\S/gm)?.length ?? 0;
  const fences = sample.match(/^[ \t]{0,3}(?:`{3,}|~{3,})/gm)?.length ?? 0;
  return headings >= 2 || (headings >= 1 && fences >= 2) ? "markdown" : "text";
}

/** Lines with their trailing "\n" kept, so they join back to the input. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Cuts one long string into pieces of at most maxBytes, on character boundaries. */
function splitByBytes(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest) {
    if (byteLength(rest) <= maxBytes) {
      pieces.push(rest);
      break;
    }
    // Start from a guess in UTF-16 units and shrink until it fits.
    let end = Math.min(rest.length, maxBytes);
    while (end > 1 && byteLength(rest.slice(0, end)) > maxBytes) {
      end = Math.max(1, Math.floor(end * 0.9));
    }
    // Do not split a surrogate pair.
    const code = rest.charCodeAt(end - 1);
    if (end > 1 && code >= 0xd800 && code <= 0xdbff) end--;
    pieces.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return pieces;
}
