// "Record this meeting?" as a small window of yCal's own, top right of the
// screen in use: above every app and full-screen space, on every desktop,
// never taking the keyboard, and there until it is answered. A notification
// is none of these once a Focus is on.
//
// The page has no script and no preload: its two buttons are links, and the
// attempt to follow one is the answer.

import * as electron from 'electron';
import { BrowserWindow } from 'electron';

export interface AskPanel { close(): void }

const WIDTH = 340;
const HEIGHT = 124;
const MARGIN = 16;
const LINK = 'https://ask.invalid/';

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

const panels = new Map<BrowserWindow, number>();   // → its place, from the top
/** Not a window of the app proper: with only this open, the calendar is closed. */
export function isAskPanel(win: BrowserWindow): boolean { return panels.has(win); }

interface Wording { question: string; no: string; yes: string }
const recordIt = (title: string): Wording => ({ question: `Record “${title}”?`, no: 'Skip', yes: 'Start recording' });

export function askPanelHtml(title: string, detail: string, say: Wording = recordIt(title)): string {
  return `<!doctype html><meta charset="utf-8"><title>yCal</title><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root { color-scheme: light dark; --bg: #fbf9f4; --ink: #24211c; --soft: #6d675d; --line: #d9d3c6; --go: #b3402a; }
@media (prefers-color-scheme: dark) { :root { --bg: #26241f; --ink: #f1ede4; --soft: #a9a293; --line: #4a463d; --go: #c9553d; } }
* { box-sizing: border-box; }
body { margin: 0; height: 100vh; padding: 14px 16px; background: var(--bg); color: var(--ink); font: 13px/1.4 -apple-system, sans-serif; border: 1px solid var(--line); border-radius: 12px; display: flex; flex-direction: column; -webkit-app-region: drag; user-select: none; cursor: default; }
b, span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
b { font-size: 14px; }
span { color: var(--soft); }
nav { margin-top: auto; display: flex; gap: 8px; }
a { flex: 1; padding: 6px 0; text-align: center; text-decoration: none; color: inherit; border: 1px solid var(--line); border-radius: 7px; cursor: default; -webkit-app-region: no-drag; -webkit-user-drag: none; }
a.go { background: var(--go); border-color: var(--go); color: #fff; font-weight: 600; }
a:active { opacity: .7; }
</style>
<b>${esc(say.question)}</b><span>${esc(detail)}</span>
<nav><a href="${LINK}skip">${esc(say.no)}</a><a class="go" href="${LINK}start">${esc(say.yes)}</a></nav>`;
}

/** null when no window could be opened; `onFailed` when that only shows later. */
export function showAskPanel(opts: {
  title: string;
  detail: string;
  /** Another question than "Record it?"; 'start' is its yes. */
  say?: Wording;
  /** The question goes away by itself then (epoch ms). */
  until: number;
  onAnswer: (answer: 'start' | 'skip') => void;
  onClosed: () => void;
  onFailed: (why: string) => void;
}): AskPanel | null {
  let win: BrowserWindow;
  let slot = 0;
  while ([...panels.values()].includes(slot)) slot++;
  try {
    const area = electron.screen.getDisplayNearestPoint(electron.screen.getCursorScreenPoint()).workArea;
    win = new BrowserWindow({
      type: 'panel',   // clicked without bringing yCal forward
      width: WIDTH, height: HEIGHT,
      x: area.x + area.width - WIDTH - MARGIN,
      // Below one already there: a double click must not answer both.
      y: area.y + MARGIN + slot * (HEIGHT + 8),
      show: false, frame: false, transparent: true, hasShadow: true,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false,
      skipTaskbar: true, acceptFirstMouse: true, focusable: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    // Without skipTransformProcessType yCal's Dock icon would come and go.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    // The meeting's name stays out of a shared screen.
    win.setContentProtection(true);
  } catch (e) {
    console.error('[askPanel] no window', e);
    return null;
  }
  panels.set(win, slot);
  let over = false;
  const close = (): void => {
    if (over) return;
    over = true;
    clearInterval(timer);
    panels.delete(win);
    if (!win.isDestroyed()) win.destroy();
    opts.onClosed();
  };
  // Looked at again and again: one long timer would stand still in sleep.
  const timer = setInterval(() => { if (Date.now() >= opts.until) close(); }, 15_000);
  win.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    if (over || !url.startsWith(LINK)) return;
    const answer = url.slice(LINK.length) === 'start' ? 'start' : 'skip';
    close();
    opts.onAnswer(answer);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.on('closed', close);
  win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(askPanelHtml(opts.title, opts.detail, opts.say))}`)
    .then(() => { if (!over) win.showInactive(); })
    .catch((e: Error) => { if (!over) { close(); opts.onFailed(e.message); } });
  return { close };
}
