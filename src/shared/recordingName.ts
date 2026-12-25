// `<YYYY-MM-DD_HHMM>__<safe-title>__<eventId>[.<ext>]`: where the event id starts.
//
// Not simply after the last `__`: an event that came from an invitation has an
// id that itself starts with `_`, so its name holds `___` and the last `__`
// would eat that `_`. The id then matched nothing: the note was listed twice
// (this Mac's and Drive's), and a backfill took it for never uploaded.
//
// A title can end in `_` too. An id Google or yCal made up (26 characters, or
// `meet-…`) never starts with one, so there the `_` is the title's.
const MADE_ID = /^(?:meet-|[a-z0-9]{26}(?:_\d{8}(?:T\d{6}Z)?)?(?:\.|$))/;

/** Index of the `__` in front of the event id, or -1. */
export function eventIdSeparator(name: string): number {
  const last = name.lastIndexOf('__');
  if (last > 0 && name[last - 1] === '_' && !MADE_ID.test(name.slice(last + 2))) return last - 1;
  return last;
}

/** The event id in a recording's file name without its extension, or null. */
export function eventIdInName(baseName: string): string | null {
  const sep = eventIdSeparator(baseName);
  return sep >= 0 ? baseName.slice(sep + 2) : null;
}
