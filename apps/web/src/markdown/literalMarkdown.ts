const URL_TEXT = /https?:\/\/[^\s<>"'`]+/g;
const MARKDOWN_PUNCTUATION = /[\\`*_~[\]<>#|$&=+:.)-]/g;

// Character references, because the renderer keeps backslash escapes inside a Windows path.
const escape = (text: string) =>
  text.replace(MARKDOWN_PUNCTUATION, (character) => `&#${character.charCodeAt(0)};`);

/** Markdown that shows `text` exactly as written, apart from its web addresses, which link. */
export function literalMarkdown(text: string): string {
  let markdown = "";
  let cursor = 0;
  for (const match of text.matchAll(URL_TEXT)) {
    markdown += escape(text.slice(cursor, match.index)) + match[0];
    cursor = match.index + match[0].length;
  }
  return markdown + escape(text.slice(cursor));
}
