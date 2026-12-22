/** "+1" on a merged note's row: recordings of its event that are not in the note (they can be added from the note). */
export function OutsideBadge({ count }: { count?: number }) {
  return count ? <span className="nt-more" title="Recordings of this event that are not in its merged note — open the note to add them">+{count}</span> : null;
}
