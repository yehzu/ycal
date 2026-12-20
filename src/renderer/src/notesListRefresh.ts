// The Notes list refresh, kept pure so its order of updates can be tested.
//
// Two lists come back: the local one fast, the full one (local ∪ Drive
// archives) after a network round trip. A row that lives only on Drive is
// in the full list and not in the local one, so painting the local list
// over what is already on screen made every such row vanish and come back
// a few seconds later — the list "flashing" on each refresh. So:
//   - the local list only paints an EMPTY list (first load); after that it
//     only updates rows it carries;
//   - rows are removed only by a full list whose Drive read succeeded for
//     every account (`remoteComplete !== false`). A full list that is
//     missing some Drive rows (main tolerates an offline / failed account
//     and still answers ok) only updates and adds; it never drops;
//   - a refresh started later wins: an older refresh's late answer is
//     ignored (`isCurrent`), or it could bring back a row deleted since.
import type { MeetingNoteSummary } from '@shared/types';

type ListRes =
  | { ok: true; notes: MeetingNoteSummary[]; remoteComplete?: boolean }
  | { ok: false; error: string };

/** `incoming` rows over what is shown: update rows both have; add the new ones only when `add`. Never drops. */
export function overlayRows(shown: MeetingNoteSummary[], incoming: MeetingNoteSummary[], add: boolean): MeetingNoteSummary[] {
  if (shown.length === 0) return incoming;
  const byId = new Map(incoming.map((n) => [n.eventId, n]));
  let changed = false;
  const out = shown.map((n) => {
    const l = byId.get(n.eventId);
    byId.delete(n.eventId);
    if (l && l !== n) { changed = true; return l; }
    return n;
  });
  if (add && byId.size) {
    // New rows go where the full list would put them: newest start first
    // (main's order), not at the end. Shown rows keep their relative order.
    changed = true;
    for (const n of byId.values()) {
      const at = n.startedAt ?? 0;
      const i = out.findIndex((x) => (x.startedAt ?? 0) < at);
      if (i < 0) out.push(n); else out.splice(i, 0, n);
    }
  }
  return changed ? out : shown;
}

export async function refreshNotesList(io: {
  listLocal: () => Promise<ListRes>;
  listFull: () => Promise<ListRes>;
  update: (fn: (shown: MeetingNoteSummary[]) => MeetingNoteSummary[]) => void;
  onLocalReady: () => void;
  onFull: (notes: MeetingNoteSummary[]) => void;
  onError: (error: string | null) => void;
  isCurrent?: () => boolean;
}): Promise<void> {
  const current = io.isCurrent ?? (() => true);
  const local = await io.listLocal();
  if (!current()) return;
  if (local.ok) {
    io.update((shown) => overlayRows(shown, local.notes, false));
    io.onError(null);
    io.onLocalReady();
  }
  const full = await io.listFull();
  if (!current()) return;
  if (full.ok) {
    if (full.remoteComplete === false) io.update((shown) => overlayRows(shown, full.notes, true));
    else io.update(() => full.notes);
    io.onFull(full.notes);
    io.onError(null);
  } else if (!local.ok) {
    io.onError(full.error);
  }
}
