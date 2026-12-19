import { describe, expect, test } from "vitest";
import { assemble, type Piece, type Segment } from "../src/compress/assemble.ts";

const marker = (key: string, count = 1) => ({ key, count, text: (n: number) => `… ${n} ${key}` });

describe("assemble", () => {
  test("markers with no shown line between them make one line for each key, in the order they came", () => {
    const pieces: Piece[] = [{ rank: 0 }, { rank: 1 }];
    const segments: Segment[] = [{ piece: 0, lines: ["start"] }];
    for (let i = 0; i < 30; i++) {
      segments.push({ piece: 1, lines: [`failure ${i}`], marker: marker("failures") });
      segments.push({ piece: 1, lines: [`other ${i}`], marker: marker("others") });
    }
    segments.push({ piece: 0, lines: ["end"] });
    expect(assemble(segments, pieces, 40)).toBe("start\n… 30 failures\n… 30 others\nend");
  });

  test("a pulled piece goes in only with a piece that needs it, and never alone", () => {
    const pieces: Piece[] = [{ rank: 0 }, { rank: 9, pulled: true }, { rank: 1, needs: 1 }, { rank: 9, pulled: true }, { rank: 2, needs: 3 }];
    const segments: Segment[] = [
      { piece: 0, lines: ["start"] },
      { piece: 1, lines: ["a.js"], marker: marker("problems", 1) },
      { piece: 2, lines: ["  1:1  error  first"] },
      { piece: 3, lines: ["b.js"], marker: marker("problems", 1) },
      { piece: 4, lines: ["  1:1  error  a long line that will not fit"] },
    ];
    expect(assemble(segments, pieces, 50)).toBe("start\na.js\n  1:1  error  first\n… 1 problems");
    expect(assemble(segments, pieces, 1000)).toBe(segments.map((segment) => segment.lines[0]).join("\n"));
    // A piece with no lines of its own pulls nothing in.
    const empty: Piece[] = [{ rank: 0 }, { rank: 9, pulled: true }, { rank: 1, needs: 1 }];
    expect(assemble([{ piece: 0, lines: ["start"] }, { piece: 1, lines: ["a.js"], marker: marker("problems", 1) }, { piece: 2, lines: [] }], empty, 1000)).toBe("start\n… 1 problems");
  });

  test("a piece that goes after another is tried only once that one is in, and is counted either way", () => {
    // Piece 2 is small enough to fit where piece 1 does not, but goes in only after it.
    const pieces: Piece[] = [{ rank: 0 }, { rank: 1 }, { rank: 2, after: 1 }];
    const segments: Segment[] = [
      { piece: 0, lines: ["start"] },
      { piece: 1, lines: ["a line that takes some room"], marker: marker("files", 1) },
      { piece: 2, lines: ["short"] },
      { piece: 2, lines: [], marker: marker("full", 3) },
    ];
    expect(assemble(segments, pieces, 30)).toBe("start\n… 1 files\n… 3 full");
    expect(assemble(segments, pieces, 1000)).toBe("start\na line that takes some room\nshort");
  });

  test("a marker that counts nothing leaves no line", () => {
    const pieces: Piece[] = [{ rank: 0 }, { rank: 1 }];
    const segments: Segment[] = [
      { piece: 0, lines: ["start"] },
      { piece: 1, lines: ["a long line that will not fit in the budget"], marker: marker("places", 0) },
      { piece: 0, lines: ["end"] },
    ];
    expect(assemble(segments, pieces, 20)).toBe("start\nend");
  });
});
