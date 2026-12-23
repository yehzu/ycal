// A piece of a meeting note, rendered. Every block and list item carries
// `data-nb` ("decisions.2", "decisions.2.0"): its place in the section, for
// whatever has to point at one part of a note later on.

import DOMPurify from 'dompurify';
import { useMemo } from 'react';
import { noteHtml, noteInlineHtml } from '../noteHtml';

const purify = DOMPurify(window);
purify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName !== 'A') return;
  node.setAttribute('target', '_blank');   // → the system browser (setWindowOpenHandler)
  node.setAttribute('rel', 'noopener noreferrer');
});
const clean = (html: string): string => purify.sanitize(html, {
  ALLOWED_TAGS: [
    'a', 'p', 'br', 'strong', 'em', 'del', 'code', 'pre', 'ul', 'ol', 'li', 'blockquote', 'hr',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  ALLOWED_ATTR: ['href', 'start', 'align'],
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:https?|mailto|tel):/i,
});

function withPlaces(html: string, id: string): string {
  const t = document.createElement('template');
  t.innerHTML = html;
  const items = (list: Element, at: string): void => {
    [...list.children].forEach((li, i) => {
      li.setAttribute('data-nb', `${at}.${i}`);
      for (const c of li.children) if (c.tagName === 'UL' || c.tagName === 'OL') items(c, `${at}.${i}`);
    });
  };
  [...t.content.children].forEach((el, i) => {
    el.setAttribute('data-nb', `${id}.${i}`);
    if (el.tagName === 'UL' || el.tagName === 'OL') items(el, `${id}.${i}`);
  });
  return t.innerHTML;
}

export function NoteMarkdown({ text, id, className }: { text: string; id: string; className?: string }) {
  const html = useMemo(() => withPlaces(clean(noteHtml(text)), id), [text, id]);
  return <div className={'nt-md' + (className ? ' ' + className : '')} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function NoteInline({ text }: { text: string }) {
  const html = useMemo(() => clean(noteInlineHtml(text)), [text]);
  return <span className="nt-mdi" dangerouslySetInnerHTML={{ __html: html }} />;
}
