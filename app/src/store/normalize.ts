// Terminal escape sequences: CSI (colors, cursor moves), OSC (titles, links)
// and the remaining two-byte escapes.
const ANSI_PATTERN =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

// Control characters other than tab and newline.
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Turns raw terminal output into the text a person would see:
 * no color codes, Unix newlines, and progress lines that redraw
 * themselves with `\r` reduced to their final state.
 */
export function normalizeOutput(text: string): string {
  if (!text) return "";
  const withoutAnsi = text.replace(ANSI_PATTERN, "").replace(/\r\n/g, "\n");
  const lines = withoutAnsi.split("\n").map(lastRedraw);
  return lines.join("\n").replace(CONTROL_PATTERN, "");
}

function lastRedraw(line: string): string {
  if (!line.includes("\r")) return line;
  const frames = line.split("\r");
  for (let i = frames.length - 1; i >= 0; i--) {
    const frame = frames[i];
    if (frame) return frame;
  }
  return "";
}
