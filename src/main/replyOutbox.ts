// The window shows an answer the moment it is chosen; Google confirms it a
// moment later. This is what keeps that from becoming a reply shown as sent
// that never was: a window closed, or yCal quit, in between. What was chosen
// is on disk until Google confirmed it or the user was told it didn't work.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { app } from 'electron';
import { calendarWriteEnabled, hasReply, replyToInvite } from './calendarWrite';
import type { AskedReply, MissedReply, WriteResult } from '@shared/calendarWrite';

/** How long quitting waits for Google. */
const QUIT_WAIT_MS = 6_000;

type Failure = Extract<WriteResult, { ok: false }>;
/** failed: null while it is on its way. */
interface Entry { req: AskedReply; heard: boolean; failed: Failure | null }

let entries: Entry[] | null = null;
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
      .map((req) => ({ req, heard: false, failed: req.following
        ? { ok: false, reason: 'partial', message: 'yCal was closed before every date had your reply. Trying again answers only the rest.' }
        : { ok: false, reason: 'offline', message: 'yCal was closed before it went out.' } }));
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

/** `heard`: a window is waiting for the outcome. */
export async function sendReply(req: AskedReply, heard = true): Promise<WriteResult> {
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
  if (r.ok || r.events?.length) hooks.sent(r);
  return r;
}

/** Closed, crashed or reloaded: nobody is left to hear how it went. */
export function replyWindowGone(): void {
  for (const e of all()) e.heard = false;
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
    const there = await hasReply(req).catch(() => null);
    if (there) return null;
    return { req, result: there === null ? { ok: false, reason: 'unknown', message: 'yCal was closed before Google confirmed your reply, and can’t tell whether it went out. Sending it again is safe.' } : result! };
  }));
  return out.filter((m) => m !== null);
}
