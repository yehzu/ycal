// The tree `ycal intents` prints, as a pure function (the CLI supplies the
// state, the fetched events and which of them have a note). Assignments go
// through the op log's merge alias, so a merged intent's events count for
// its target; event-intents.json is never rewritten. Output shape is the
// CLI's JSON contract — tested byte-for-byte across the op-log upgrade by
// tests/intents/cli-report.mjs.

import {
  flattenIntentTree, intentPath, intentsFromFile, isIntentArchived, resolveAssignment, type IntentState,
} from './intents';

export interface IntentsReportEvent { id: string; title: string; start: string; end: string; recurringEventId?: string }

export interface IntentsReportRow {
  id: string;
  name: string;
  path: string;
  parent: string | null;
  depth: number;
  color: string;
  archived: boolean;
  createdAt: string;
  events: Array<{ id: string; title: string; start: string; end: string; hasNote: boolean; via: 'event' | 'series' }>;
}

/** Which intents are shown (the CLI fetches events only when any are). */
export function reportIntents(state: IntentState, includeArchived: boolean) {
  const all = intentsFromFile(state.intents);
  return { all, shown: includeArchived ? all : all.filter((i) => !isIntentArchived(all, i.id)) };
}

export function buildIntentsReport(
  state: IntentState, events: readonly IntentsReportEvent[], noteIds: ReadonlySet<string>, includeArchived: boolean,
): IntentsReportRow[] {
  const { all, shown } = reportIntents(state, includeArchived);
  const byIntent = new Map<string, IntentsReportRow['events']>();
  for (const ev of events) {
    const a = resolveAssignment(state.assign, ev.id, ev.recurringEventId, state.alias);
    if (a.state !== 'filed') continue;
    for (const id of a.ids) {
      const list = byIntent.get(id) ?? [];
      list.push({ id: ev.id, title: ev.title, start: ev.start, end: ev.end, hasNote: noteIds.has(ev.id), via: a.via });
      byIntent.set(id, list);
    }
  }
  return flattenIntentTree(shown).map((i) => ({
    id: i.id,
    name: i.name,
    path: intentPath(all, i.id),
    parent: i.parent,
    depth: i.depth,
    color: i.color,
    archived: isIntentArchived(all, i.id),
    createdAt: new Date(i.createdAt).toISOString(),
    events: byIntent.get(i.id) ?? [],
  }));
}
