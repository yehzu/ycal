// The window shows an answer the moment it is chosen; Google hears of it
// seconds later. This is what keeps that from becoming a reply shown as sent
// that never was: a window closed, or yCal quit, in between. What was chosen
// is on disk until Google confirmed it or the user was told it didn't work.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app } from 'electron';
import { answerAtGoogle, calendarWriteEnabled, replyToInvite } from './calendarWrite';
import type { AskedReply, MissedReply, WriteResult } from '@shared/calendarWrite';

/** How long quitting waits for Google. */
const QUIT_WAIT_MS = 6_000;

type Failure = Extract<WriteResult, { ok: false }>;
/** failed: null while it waits or is on its way. */
interface Entry { req: AskedReply; heard: boolean; failed: Failure | null }

let entries: Entry[] | null = null;
/** The one that can still be undone; the window has the clock. */
let waiting: Entry | null = null;
const onTheirWay = new Set<Promise<unknown>>();
/** Quitting: a window still there won't be read any more. */
let leaving = false;
interface Hooks {
  sent: (r: WriteResult) => void;
  /** No window heard of it. */
  unheard: (title: string, body: string) => void;
  /** There is something for missedReplies(), if a window is open by now. */
  missed: () => void;
}
let hooks: Hooks = { sent: () => {}, unheard: () => {}, missed: () => {} };
export const onReplies = (h: Hooks): void => { hooks = h; };

const file = (): string => path.join(app.getPath('userData'), 'reply-outbox.json');

function all(): Entry[] {
  if (!entries) {
    let kept: AskedReply[] = [];
    try { kept = JSON.parse(fs.readFileSync(file(), 'utf-8')) as AskedReply[]; } catch { /* none */ }
    // Left by a yCal that was killed, or quit before Google answered.
    entries = (Array.isArray(kept) ? kept : []).filter((r) => r?.event && r.eventId && r.accountId)
      .map((req) => ({ req, heard: false, failed: { ok: false, reason: 'offline', message: 'yCal was closed before it went out.' } }));
  }
  return entries;
}

function save(next: Entry[]): void {
  entries = next;
  try {
    if (next.length === 0) { fs.rmSync(file(), { force: true }); return; }
    const tmp = `${file()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next.map((e) => e.req)), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tmp, file());
  } catch (e) { console.error('[yCal] reply outbox write failed:', e); }
}

/** Shown as answered, not sent: the window sends it, or takes it back (null). */
export function replyWaits(req: AskedReply | null): void {
  const rest = all().filter((e) => e !== waiting);
  waiting = req ? { req, heard: true, failed: null } : null;
  save(waiting ? [...rest, waiting] : rest);
}

/** `heard`: a window is waiting for the outcome. */
export async function sendReply(req: AskedReply, heard = true): Promise<WriteResult> {
  const was = waiting?.req;
  if (was && was.accountId === req.accountId && was.eventId === req.eventId && was.answer === req.answer) replyWaits(null);
  const entry: Entry = { req, heard, failed: null };
  save([...all(), entry]);
  const going = replyToInvite(req);
  onTheirWay.add(going);
  const r = await going;
  onTheirWay.delete(going);
  if (r.ok || entry.heard) save(all().filter((e) => e !== entry));
  else {
    entry.failed = r;
    hooks.unheard('yCal — reply not confirmed', `“${req.event.title}” — ${r.message}`);
    if (!leaving) hooks.missed();
  }
  if (r.ok) hooks.sent(r);
  return r;
}

/** Closed, crashed or reloaded: nobody is left to send what waits, or to hear how it went. */
export function replyWindowGone(): void {
  for (const e of all()) e.heard = false;
  // Without the note, if one is half written.
  if (waiting) void sendReply(waiting.req, false);
}

/** What has to be waited for before quitting; null = nothing. */
export function repliesBeforeQuit(): Promise<unknown> | null {
  replyWindowGone();
  if (onTheirWay.size === 0) return null;
  leaving = true;
  return Promise.race([Promise.allSettled(onTheirWay), new Promise((r) => setTimeout(r, QUIT_WAIT_MS))]);
}

/** What went wrong with no window to say it, each told once. One that did reach Google is left out. */
export async function missedReplies(): Promise<MissedReply[]> {
  if (!calendarWriteEnabled()) return [];
  const failed = all().filter((e) => e.failed);
  if (failed.length === 0) return [];
  save(all().filter((e) => !e.failed));
  const out = await Promise.all(failed.map(async ({ req, failed: result }): Promise<MissedReply | null> => {
    const now = await answerAtGoogle(req.accountId, req.eventId).catch(() => null);
    if (now === req.answer) return null;
    return { req, result: now === null ? { ok: false, reason: 'unknown', message: 'yCal was closed before Google confirmed your reply, and can’t tell whether it went out. Sending it again is safe.' } : result! };
  }));
  return out.filter((m) => m !== null);
}
