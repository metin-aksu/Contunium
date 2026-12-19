import type { Readable } from "node:stream";

export interface StdinText {
  text: string;
  /** Only the first part was read: over the size limit, or a signal ended the read. */
  cut?: "size" | "signal";
}

export interface ReadInputOptions {
  /** Bytes kept; the rest is still read, and dropped, so the writer never blocks. */
  maxBytes?: number;
  /**
   * Where termination signals arrive (the process). When given, SIGTERM,
   * SIGINT or SIGHUP ends the read with what has arrived instead of killing
   * the process, so the caller can still report it.
   */
  signals?: SignalSource;
}

export interface SignalSource {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
}

const STOP_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];

/** Reads a stream to its end (or to a signal) as UTF-8 text. */
export function readInput(stream: Readable, options: ReadInputOptions = {}): Promise<StdinText> {
  const maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY;
  const signals = options.signals;
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let kept = 0;
    let cut: StdinText["cut"];
    let settled = false;

    const onData = (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const room = maxBytes - kept;
      if (buffer.length > room) {
        cut = "size";
        if (room > 0) chunks.push(buffer.subarray(0, room));
        kept = maxBytes;
        return;
      }
      chunks.push(buffer);
      kept += buffer.length;
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      stream.off("data", onData);
      stream.off("end", finish);
      stream.off("error", finish);
      // From here on a signal does what it normally does.
      for (const name of STOP_SIGNALS) signals?.off(name, onSignal);
      resolve(cut ? { text: Buffer.concat(chunks).toString("utf8"), cut } : { text: Buffer.concat(chunks).toString("utf8") });
    };
    const onSignal = () => {
      cut ??= "signal";
      finish();
      // Nothing more is read; let the process end once the caller is done.
      stream.destroy();
    };

    stream.on("data", onData);
    stream.on("end", finish);
    stream.on("error", finish);
    for (const name of STOP_SIGNALS) signals?.on(name, onSignal);
  });
}
