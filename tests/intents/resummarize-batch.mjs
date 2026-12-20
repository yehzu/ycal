// The intent page's Re-summarize batch (@shared/resummarizeBatch), with fake
// deps standing in for main's recorder:
//   - every item goes through the summary-only path, never a full reprocess;
//   - foreground post-processing goes first: no item starts while it is busy;
//   - cancel drops what has not started; the running item finishes;
//   - an event already queued / running / being processed is "already
//     processing" (not a failure) and never runs twice;
//   - a failing item is reported and the batch moves on.
//
//   part of: npm run test:intents
import { checker, loadShared } from './store-harness.mjs';

const B = await loadShared('src/shared/resummarizeBatch.ts');
const T = checker();
const tick = () => new Promise((r) => setTimeout(r, 0));
const item = (id) => ({ eventId: id, audioFile: `/r/${id}.m4a`, title: `T ${id}` });

function harness() {
  const calls = [];
  const h = { calls, busy: false, processing: new Set(), gates: new Map(), statuses: [] };
  let idleWaiters = [];
  h.setBusy = (b) => { h.busy = b; if (!b) { const w = idleWaiters; idleWaiters = []; w.forEach((r) => r()); } };
  h.batch = B.createResummarizeBatch({
    resummarize: (it) => { calls.push(['summary', it.eventId]); return new Promise((res, rej) => h.gates.set(it.eventId, { res, rej })); },
    waitForegroundIdle: () => (h.busy ? new Promise((r) => idleWaiters.push(r)) : Promise.resolve()),
    isProcessing: (id) => h.processing.has(id),
    onStatus: (s) => h.statuses.push(s),
  });
  h.finish = async (id, err) => { await tick(); const g = h.gates.get(id); if (err) g.rej(new Error(err)); else g.res(); await tick(); await tick(); };
  return h;
}

{
  const h = harness();
  const r = h.batch.enqueue([item('a'), item('b'), item('c')]);
  await tick();
  T.check('enqueue: 3 queued, first one running', r.queued === 3 && h.calls.length === 1);
  T.check('summary only: the batch calls the summary-only path, never a full reprocess', h.calls.every(([k]) => k === 'summary'), h.calls);
  await h.finish('a');
  h.setBusy(true);                       // a meeting just ended: foreground post-processing
  await h.finish('b');
  T.check('foreground first: while post-processing is busy no new item starts', h.calls.length === 2, h.calls);
  h.setBusy(false); await tick(); await tick();
  T.check('foreground idle again: the next item starts', h.calls.length === 3);
  await h.finish('c', 'boom');
  await h.batch.idle();
  const s = h.batch.status();
  T.check('a failure is reported and the batch still completes', s.done === 3 && s.failed.length === 1 && s.failed[0].eventId === 'c' && s.ok.join() === 'a,b' && !s.active, s);
}
{
  const h = harness();
  h.processing.add('p');                 // being reprocessed from the note right now
  h.batch.enqueue([item('a'), item('b'), item('p')]);
  const again = h.batch.enqueue([item('a'), item('b'), item('d')]);   // left the page and pressed again
  T.check('dedupe: already queued / running / processing → "already", not queued twice, not a failure',
    again.queued === 1 && again.already === 2 && h.batch.status().already.some((x) => x.eventId === 'p') && h.batch.status().failed.length === 0, again);
  await tick();
  const n = h.batch.cancel();
  T.check('cancel: drops the items not started (b, d), keeps the running one', n === 2 && h.batch.status().queued === 0);
  await h.finish('a');
  await h.batch.idle();
  T.check('cancel: nothing else ran after the running item finished', h.calls.map((c) => c[1]).join() === 'a' && h.batch.status().cancelled === 2);
  h.batch.enqueue([item('x')]);
  T.check('after idle a new press starts a fresh count', h.batch.status().total === 1 && h.batch.status().cancelled === 0);
}
T.done();
