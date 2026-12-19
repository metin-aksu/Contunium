import { NodeHtmlMarkdown } from "node-html-markdown";

const converter = new NodeHtmlMarkdown({
  ignore: ["script", "style", "noscript", "template", "svg", "canvas", "iframe", "form", "button", "select", "nav", "footer"],
  keepDataImages: false,
  useLinkReferenceDefinitions: false,
  maxConsecutiveNewlines: 2,
});

export interface Converted {
  title: string | null;
  markdown: string;
}

/** Page title and the page as Markdown, without scripts, styles, navigation and footers. */
export function htmlToMarkdown(html: string): Converted {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeEntities(titleMatch[1]!).replace(/\s+/g, " ").trim() || null : null;
  // Inline images as data URLs are bulk without meaning for search.
  const markdown = converter.translate(html).replace(/!\[[^\]]*\]\(data:[^)]*\)/g, "").trim();
  return { title, markdown };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (match, code: string) => codePoint(Number(code), match))
    .replace(/&#x([0-9a-f]+);/gi, (match, code: string) => codePoint(Number.parseInt(code, 16), match))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function codePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}
