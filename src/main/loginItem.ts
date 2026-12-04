// yCal — "open at login" (per-Mac).
//
// The macOS login item is the source of truth, and the user can change it
// behind our back in System Settings → General → Login Items. So:
//
//   * At launch yCal registers itself at most ONCE: when device.json has no
//     `openAtLogin` yet, it writes `true` there and registers. From then on
//     launch never touches the login item again — remove it in System
//     Settings and it stays removed.
//   * The Settings switch shows what macOS reports, and flipping it is the
//     only other thing that registers or unregisters.
//   * Only the installed copy under /Applications does any of this. Not
//     `npm run dev`, not the in-process `--cli` mode, not a build run from
//     release/ or a mounted dmg (that would register the wrong path).
//
// Launching hidden: Electron's `openAsHidden` does nothing on macOS 13+,
// and there is no replacement — a login item started through SMAppService
// cannot be told to start hidden. What yCal can do is not take focus:
// `wasOpenedAtLogin()` lets index.ts show the window inactive.

import { app } from 'electron';
import type { LoginItemStatus } from '@shared/types';
import {
  launchLoginItemAction, loginItemUnsupportedReason, toggleLoginItemAction,
} from '@shared/loginItem';
import { getOpenAtLoginPref, setOpenAtLoginPref } from './device';
import { rlog } from './recorderLog';

function unsupported(): ReturnType<typeof loginItemUnsupportedReason> {
  return loginItemUnsupportedReason({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
  });
}

function registeredNow(): boolean | null {
  if (unsupported()) return null;
  try { return app.getLoginItemSettings().openAtLogin === true; }
  catch { return null; }
}

export function getLoginItemStatus(): LoginItemStatus {
  const reason = unsupported();
  const registered = registeredNow();
  return {
    supported: reason === null,
    ...(reason ? { unsupportedReason: reason } : {}),
    // What the switch shows: the system's answer, not our stored wish.
    openAtLogin: registered === true,
    registered,
  };
}

function setSystem(want: boolean, why: string): string | null {
  try {
    app.setLoginItemSettings({ openAtLogin: want });
    rlog(`loginItem ${want ? 'register' : 'unregister'} (${why}) → system now reports openAtLogin=${registeredNow()}`);
    return null;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    rlog(`loginItem ${want ? 'register' : 'unregister'} (${why}) failed: ${message}`);
    return message;
  }
}

/// Called once at GUI launch. Never throws — a login item that cannot be
/// registered must not stop the app from starting.
export function syncLoginItemAtLaunch(): void {
  try {
    const action = launchLoginItemAction({ unsupported: unsupported(), pref: getOpenAtLoginPref() });
    if (action !== 'register-once') return;
    // The pref goes first: whatever happens next, this never runs twice.
    setOpenAtLoginPref(true);
    if (registeredNow() !== true) setSystem(true, 'first launch of the installed app');
  } catch (e) {
    rlog('loginItem launch sync failed:', e);
  }
}

/// The Settings switch. Stores the choice, then applies it.
export function setOpenAtLogin(on: boolean): LoginItemStatus {
  const reason = unsupported();
  if (reason) return getLoginItemStatus();
  setOpenAtLoginPref(on);
  const action = toggleLoginItemAction({ unsupported: reason, want: on, registered: registeredNow() ?? !on });
  const error = action === 'none' ? null : setSystem(on, 'settings');
  return { ...getLoginItemStatus(), ...(error ? { error } : {}) };
}

/// True when macOS started this process as a login item. index.ts uses it
/// to show the window without taking focus from whatever the user opened
/// first after logging in.
export function wasOpenedAtLogin(): boolean {
  if (process.platform !== 'darwin') return false;
  try { return app.getLoginItemSettings().wasOpenedAtLogin === true; }
  catch { return false; }
}
