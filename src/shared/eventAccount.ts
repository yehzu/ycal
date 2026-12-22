// Which signed-in account a calendar event belongs to — pure, the lookups
// injected (calendar.ts has the real ones), so tests/targets can drive it.
//
// The way of being wrong is a personal meeting's note archived in the work
// account's Drive (or the reverse), so an answer that rests on an account or
// a calendar that could not be asked is no answer: the caller tries later.
//
// An invite lands on each invited account's PRIMARY calendar with the same
// id, so that is asked first and settles nearly every event. One that lives
// only on another calendar (a family calendar, one a sync service fills) is
// looked for there next — and since such a calendar is often shared with the
// other accounts, being able to see it is not owning it: the owner wins.

export interface EventAccountDeps {
  accounts: ReadonlyArray<{ id: string; email: string }>;
  /** Every calendar of every account that answered. */
  calendars(): Promise<ReadonlyArray<{ id: string; accountId: string; primary: boolean; accessRole: string }>>;
  /** The event on that calendar, null = not there. Throws when it can't be asked. */
  get(accountId: string, calendarId: string): Promise<{ organizer: string } | null>;
}

interface Hit { accountId: string; email: string; organizer: string }

const RANK = ['owner', 'writer', 'reader'];
const PARALLEL = 6;
const domain = (email: string): string => email.split('@')[1]?.toLowerCase() ?? '';

/** Several accounts see it: the one in the organizer's domain. */
const inOrganizerDomain = (hits: readonly Hit[]): Hit | undefined =>
  hits.find((h) => h.organizer && domain(h.email) === domain(h.organizer));

export async function resolveEventAccount(deps: EventAccountDeps): Promise<string | null> {
  const { accounts } = deps;
  let complete = true;
  const hits: Hit[] = [];
  for (const acc of accounts) {
    try {
      const ev = await deps.get(acc.id, 'primary');
      if (ev) hits.push({ accountId: acc.id, email: acc.email, organizer: ev.organizer });
    } catch { complete = false; }
  }
  if (hits.length > 0) return (inOrganizerDomain(hits) ?? hits[0]).accountId;

  let calendars: Awaited<ReturnType<EventAccountDeps['calendars']>>;
  try { calendars = await deps.calendars(); } catch { return null; }
  if (accounts.some((a) => !calendars.some((c) => c.accountId === a.id))) complete = false;
  for (const role of RANK) {
    const queue = calendars.filter((c) => !c.primary && c.accessRole === role);
    const found: Hit[] = [];
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        const acc = accounts.find((a) => a.id === c!.accountId);
        if (!acc) continue;
        try {
          const ev = await deps.get(acc.id, c.id);
          if (ev) found.push({ accountId: acc.id, email: acc.email, organizer: ev.organizer });
        } catch { complete = false; }
      }
    }));
    if (found.length === 0) continue;
    // Only owning it is certain while somebody else could not be asked.
    if (role !== 'owner' && !complete) return null;
    const ids = (list: readonly Hit[]): string[] => [...new Set(list.map((h) => h.accountId))];
    if (ids(found).length === 1) return found[0].accountId;
    // Two accounts of one domain are still a tie, and which lookup came back
    // first says nothing: not ours to guess.
    const near = ids(found.filter((h) => h.organizer && domain(h.email) === domain(h.organizer)));
    return near.length === 1 ? near[0] : null;
  }
  return null;
}
