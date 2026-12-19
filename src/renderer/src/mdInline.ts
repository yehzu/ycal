// Render a lightweight subset of inline markdown (**bold**, __bold__,
// `code`) to safe HTML for the editorial note body (summary / decisions /
// actions). The LLM emits **bold** in these fields; without this they'd
// show the literal asterisks. Everything is HTML-escaped first — only our
// own <strong>/<code> markup is injected.
//
// Shared by the Notes view and the intent page's Decisions / To do, which
// show the same LLM-written strings.
export function mdInline(s: string): string {
  const esc = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+?)__/g, '<strong>$1</strong>');
}
