// yCal — "open at login" (per-Mac).
//
// The preference lives in device.json; the thing it controls is the macOS
// login item, set through Electron's app.setLoginItemSettings. The
// preference is the source of truth: at launch the login item is brought
// in line with it, so an install that never chose gets registered (default
// ON), and one that switched it off stays off across updates.
//
// Only an installed build touches the system. `npm run dev` and the
// in-process `--cli` mode must not: the first would register Electron.app,
// the second runs headless and has no business changing login items.

import { app } from 'electron';
import type { LoginItemStatus } from '@shared/types';
import { loginItemAction, resolveOpenAtLogin } from '@shared/loginItem';
import { getOpenAtLoginPref, setOpenAtLoginPref } from './device';
import { rlog } from './recorderLog';

function supported(): boolean {
  return process.platform === 'darwin' && app.isPackaged;
}

function registeredNow(): boolean | null {
  if (!supported()) return null;
  try { return app.getLoginItemSettings().openAtLogin === true; }
  catch { return null; }
}

export function getLoginItemStatus(): LoginItemStatus {
  return {
    supported: supported(),
    openAtLogin: resolveOpenAtLogin(getOpenAtLoginPref(), app.isPackaged),
    registered: registeredNow(),
  };
}

// Make the system login item match `want`. Returns an error message when
// the system refused, null otherwise (including "nothing to do").
function apply(want: boolean, why: string): string | null {
  const registered = registeredNow();
  const action = loginItemAction({
    platform: process.platform,
    isPackaged: app.isPackaged,
    want,
    // Unknown is treated as "not what we want", so that we try.
    registered: registered ?? !want,
  });
  if (action === 'none') return null;
  try {
    app.setLoginItemSettings({ openAtLogin: want });
    rlog(`loginItem ${action} (${why}) → system now reports openAtLogin=${registeredNow()}`);
    return null;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    rlog(`loginItem ${action} (${why}) failed: ${message}`);
    return message;
  }
}

/// Called once at GUI launch. Never throws — a login item that cannot be
/// registered must not stop the app from starting.
export function syncLoginItemAtLaunch(): void {
  if (!supported()) return;
  apply(resolveOpenAtLogin(getOpenAtLoginPref(), app.isPackaged), 'launch');
}

/// The Settings toggle. Stores the choice, then applies it.
export function setOpenAtLogin(on: boolean): LoginItemStatus {
  setOpenAtLoginPref(on);
  const error = supported() ? apply(on, 'settings') : null;
  return { ...getLoginItemStatus(), ...(error ? { error } : {}) };
}
