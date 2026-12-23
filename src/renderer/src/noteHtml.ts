// Markdown → HTML for meeting notes, the way any markdown viewer shows it
// (GFM: nested lists, tables, links, emphasis). The result is NOT safe to
// insert as is: NoteMarkdown sanitizes it.
//
// Two differences from plain GFM, both so that no text gets lost:
//   • `**標題（說明）**內文` is bold. CommonMark refuses to close bold between
//     a full-width bracket and a CJK letter and shows the asterisks.
//   • raw HTML is shown as text: "<SPK1>" in a note is words, not a tag.

import { Marked, type TokenizerAndRendererExtension, type Tokens } from 'marked';

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const cjkStrong: TokenizerAndRendererExtension = {
  name: 'cjkStrong',
  level: 'inline',
  start: (src) => src.indexOf('**'),
  tokenizer(src) {
    const m = /^\*\*(?![\s*])([^\n]*?[^\s*\\])\*\*(?!\*)/.exec(src);
    if (!m || m[1].includes('`')) return undefined;
    return { type: 'cjkStrong', raw: m[0], tokens: this.lexer.inlineTokens(m[1]) };
  },
  renderer(token) { return `<strong>${this.parser.parseInline(token.tokens ?? [])}</strong>`; },
};

const md = new Marked({ gfm: true, breaks: false });
md.use({
  extensions: [cjkStrong],
  renderer: {
    html: ({ text }: Tokens.HTML | Tokens.Tag) => escapeHtml(text),
    image: ({ text, href }: Tokens.Image) => `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`,
    checkbox: ({ checked }: Tokens.Checkbox) => (checked ? '☑ ' : '☐ '),
  },
});

export const noteHtml = (text: string): string => md.parse(text, { async: false });
export const noteInlineHtml = (text: string): string => md.parseInline(text, { async: false });
