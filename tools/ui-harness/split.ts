// Notes split by intent in the browser harness: the REAL splitter and store
// rules around a fake model, in memory. `?split=on`: "Standups" is a format
// with four standups (split, split and one part moved, failed, not yet split).
// window.__split drives the rest: fail the next one, reword a note.
import type { IntentState, LwwFile } from '@shared/intents';
import { applyLwwOps, applyIntentCommand, emptyLww } from '@shared/intents';
import { applySplitOps, indexSplits, type SplitCommand } from '@shared/intentSegments';
import { splitLines } from '@shared/splitLines';
import type { IntentSplitState } from '@shared/types';
import { IntentSplitter } from '../../src/main/intentSplitter';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

const NOTES: Record<string, Json> = {
  standup_18: { sum: ['The eval harness is stable again; the vendor contract needs a signature.'], dec: ['**Judge model**: keep it pinned until January'], act: [['Send the vendor contract to legal', 'Me'], ['Rerun the tool-call set', 'Person 1']], q: [] },
  standup_17: { sum: ['Rollout to Payments starts Monday; Compass demo moved to Thursday.', '**Team lunch** is on Friday.'], dec: ['Start the rollout with the on-call team'], act: [['Move the Compass demo invite', 'Me'], ['Write the rollout checklist', 'Person 2'], ['Book a table for the team lunch', 'Person 3']], q: ['Who covers support during the rollout?'] },
  standup_16: { sum: ['The agent pipeline is blocked on test data.'], dec: [], act: [['Export anonymized test data', 'Person 1'], ['Order new badges', 'Person 3']], q: [] },
  standup_15: { sum: ['Short one: everybody is on the eval harness.'], dec: [], act: [['Fix the flaky judge prompt', 'Person 1']], q: [] },
};
/** The fake model: topic words → intent. */
const TOPICS: Array<[RegExp, string, string | null]> = [
  [/eval|judge|tool-call|agent|test data/i, 'Eval harness', 'studio-agents'], [/rollout|on-call/i, 'Rollout to Payments', 'studio-adopt'],
  [/compass/i, 'Compass demo', 'compass'], [/lunch/i, 'Team lunch', null], [/vendor/i, 'Vendor contract', null],
];
function answer(prompt: string): string {
  const parts = new Map<string, { heading: string; intent: string | null; lines: Json[] }>();
  for (const m of prompt.slice(prompt.lastIndexOf('\nLines (')).matchAll(/^([sdaqf]\d+): (.*)$/gm)) {
    const text = m[2].replace(/ \(owner: .*\)$/, '');
    const pieces = text.split(/;\s*/);
    for (const x of pieces) {
      const t = TOPICS.find(([re]) => re.test(x));
      if (!t) continue;
      const p = parts.get(t[1]) ?? { heading: t[1], intent: t[2], lines: [] };
      p.lines.push(pieces.length > 1 ? { line: m[1], quote: x } : m[1]);
      parts.set(t[1], p);
    }
  }
  return JSON.stringify({ parts: [...parts.values()] });
}

export async function harnessSplit(data: Json, get: () => IntentState, set: (s: IntentState) => void): Promise<Record<string, (...a: never[]) => unknown>> {
  let file: LwwFile = data.splitFile ?? emptyLww();
  let fail: 'timeout' | 'model' | null = null;
  let reply: string | null = null, blocked = false;
  let enabled = true;
  const listeners = new Set<(s: IntentSplitState) => void>();
  const state = (): IntentSplitState => (enabled ? structuredClone({ enabled: true as const, file, running: splitter.running() }) : { enabled: false });
  const changed = (): void => { for (const fn of listeners) fn(state()); };
  const splitter: IntentSplitter = new IntentSplitter({
    enabled: () => enabled, state: get,
    series: (id) => data.events.find((e: Json) => e.id === id)?.recurringEventId ?? null,
    loadNote: async (id) => { const n = data.noteBodies[id]; return n ? { title: n.title, lines: splitLines(n, undefined) } : null; },
    ask: async (prompt) => {
      await new Promise((r) => setTimeout(r, 250));
      if (fail) { const why = fail; fail = null; return { ok: false, why, detail: 'harness' }; }
      const text = reply ?? answer(prompt); reply = null;
      return { ok: true, text, usage: null };
    },
    file: () => file, canSave: () => !blocked, commit: (ops) => { file = applySplitOps(file, ops, Date.now()); return true; },
    now: Date.now, changed, log: () => undefined,
  });
  if (!data.splitFile) {
    const like = data.noteBodies.compass_sync;
    for (const [id, x] of Object.entries(NOTES)) {
      const e = data.events.find((ev: Json) => ev.id === id);
      if (!e) continue;
      const startedAt = Date.parse(e.start);
      const n = { ...like, id, eventId: id, title: e.title, date: e.start.slice(0, 10), startedAt, durationSec: 900, updatedAt: startedAt, intentGuesses: [], summaryHead: x.sum[0],
        // One of them has its full text, as real notes do; the others show from their lists.
        markdown: id === 'standup_18' ? `## TL;DR\n\n${x.sum.map((t: string) => `- ${t}`).join('\n')}\n\n## Decisions\n\n${x.dec.map((t: string) => `- ${t}`).join('\n')}\n\n## Action items\n\n| Owner | What |\n|---|---|\n${x.act.map(([t, o]: string[]) => `| ${o} | ${t} |`).join('\n')}\n` : undefined,
        summary: x.sum, decisions: x.dec, actions: x.act.map(([text, owner]: string[], k: number) => ({ id: `a${k}`, text, owner, done: false })), openQuestions: x.q, followups: [] };
      data.noteBodies[id] = n; data.notes.push(n);
    }
    let st = get();
    for (const c of [{ type: 'create', id: 'standups', name: 'Standups', parent: 'work', color: '#8a6d4f' }, { type: 'format', id: 'standups', format: true }] as const) {
      const r = applyIntentCommand(st, c, Date.now()); if (r.ok) st = { ...st, ...r.state };
    }
    set({ ...st, assign: applyLwwOps(st.assign, [{ key: 's|standup', value: { ids: ['standups'] } }, { key: 'e|standup_15', remove: true }], Date.now()) });
    await splitter.split('standup_18', true); await splitter.split('standup_17', true);
    fail = 'timeout'; await splitter.split('standup_16', true);
  }
  (window as unknown as Json).__split = {
    failNext: (why: 'timeout' | 'model') => { fail = why; }, answerNext: (text: string) => { reply = text; }, block: (on: boolean) => { blocked = on; }, file: () => file, index: () => indexSplits(file),
    move: (id: string, heading: string, to: string) => {
      const s = indexSplits(file).get(id)?.record?.segs.find((x) => x.heading === heading);
      if (s) splitter.command({ type: 'move', eventId: id, refs: s.refs, heading, to, texts: s.refs.map(() => heading) });
    },
    turn: (on: boolean) => { enabled = on; changed(); },
    add: (id: string, line: string) => { const n = data.noteBodies[id]; data.noteBodies[id] = { ...n, followups: [...n.followups, line] }; },
    reword: (id: string, from: string, to: string) => { const n = data.noteBodies[id]; data.noteBodies[id] = { ...n, summary: n.summary.map((s: string) => s.replace(from, to)), actions: n.actions.map((a: Json) => ({ ...a, text: a.text.replace(from, to) })) }; },
  };
  return {
    intentSplitGet: () => Promise.resolve(state()),
    onIntentSplitChanged: (fn: (s: IntentSplitState) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    intentSplitCommand: (cmd: SplitCommand) => Promise.resolve(splitter.command(cmd)),
    intentSplitRun: (id: string) => splitter.split(id, true),
  };
}
