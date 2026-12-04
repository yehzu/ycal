// "Open yCal at login" — the pure half, so tests/launch can table-test it.
//
// yCal only records a meeting, answers the CLI, or mirrors a calendar
// while it is running, and nothing used to start it: after a reboot it
// stayed closed until somebody opened it by hand or ran a `ycal` command.
//
// Two rules shape everything here:
//
//   * macOS owns the login item. The user can remove it in System
//     Settings, and that is a decision — so yCal registers itself AT MOST
//     ONCE, the first time an installed copy runs, and after that acts only
//     when the user flips the switch in yCal's own settings. The switch
//     shows what macOS reports, not what yCal once wrote down.
//   * Only the copy in /Applications registers. A build run from a
//     checkout's release/ folder, a mounted dmg or ~/Downloads would
//     register THAT path as the thing to open at login.

export type LoginItemUnsupportedReason = 'not-macos' | 'dev-build' | 'not-in-applications';

/// Why this process may not touch the login item, or null when it may.
export function loginItemUnsupportedReason(input: {
  platform: string;
  isPackaged: boolean;
  /// process.execPath — `/Applications/yCal.app/Contents/MacOS/yCal`.
  execPath: string;
}): LoginItemUnsupportedReason | null {
  if (input.platform !== 'darwin') return 'not-macos';
  if (!input.isPackaged) return 'dev-build';
  // The system folder only, as a path prefix: `/Applications2/…` and
  // `~/Applications/…` are not it.
  if (!/^\/Applications\/[^/]+\.app\//.test(input.execPath)) return 'not-in-applications';
  return null;
}

/// At GUI launch. `pref` is device.json's `openAtLogin`: undefined until
/// yCal has made its one automatic registration (or the user has used the
/// switch). Registering is the default — that is the fix — but it happens
/// once: any stored value, true or false, means "already decided".
export function launchLoginItemAction(input: {
  unsupported: LoginItemUnsupportedReason | null;
  pref: boolean | undefined;
}): 'register-once' | 'none' {
  if (input.unsupported) return 'none';
  return input.pref === undefined ? 'register-once' : 'none';
}

/// When the user flips the switch. `registered` is what macOS reports now;
/// when it already matches nothing is written.
export function toggleLoginItemAction(input: {
  unsupported: LoginItemUnsupportedReason | null;
  want: boolean;
  registered: boolean;
}): 'register' | 'unregister' | 'none' {
  if (input.unsupported) return 'none';
  if (input.want === input.registered) return 'none';
  return input.want ? 'register' : 'unregister';
}
