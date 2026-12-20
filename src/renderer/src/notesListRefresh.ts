// The Notes list refresh, kept pure so its order of updates can be tested.
//
// Two lists come back: the local one fast, the full one (local ∪ Drive
// archives) after a network round trip. A row that lives only on Drive is
// in the full list and not in the local one, so painting the local list
// over what is already on screen made every such row vanish and come back
// a few seconds later — the list "flashing" on each refresh. The local
// list therefore only paints an EMPTY list (first load); after that it only
// updates rows it carries, and rows are added or removed only when the full
// list lands. A failed full list leaves the last complete list on screen.
import type { MeetingNoteSummary } from '@shared/types';

type ListRes = { ok: true; notes: MeetingNoteSummary[] } | { ok: false; error: string };

/** Local rows over what is shown: update rows both have, add nothing, drop nothing — unless nothing is shown yet. */
export function overlayLocal(shown: MeetingNoteSummary[], local: MeetingNoteSummary[]): MeetingNoteSummary[] {
  if (shown.length === 0) return local;
  const byId = new Map(local.map((n) => [n.eventId, n]));
  let changed = false;
  const out = shown.map((n) => {
    const l = byId.get(n.eventId);
    if (l && l !== n) { changed = true; return l; }
    return n;
  });
  return changed ? out : shown;
}

export async function refreshNotesList(io: {
  listLocal: () => Promise<ListRes>;
  listFull: () => Promise<ListRes>;
  update: (fn: (shown: MeetingNoteSummary[]) => MeetingNoteSummary[]) => void;
  onLocalReady: () => void;
  onFull: (notes: MeetingNoteSummary[]) => void;
  onError: (error: string | null) => void;
}): Promise<void> {
  const local = await io.listLocal();
  if (local.ok) {
    io.update((shown) => overlayLocal(shown, local.notes));
    io.onError(null);
    io.onLocalReady();
  }
  const full = await io.listFull();
  if (full.ok) {
    io.update(() => full.notes);
    io.onFull(full.notes);
    io.onError(null);
  } else if (!local.ok) {
    io.onError(full.error);
  }
}
