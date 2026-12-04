// "Open yCal at login" — the pure half, so tests/launch can table-test it.
//
// yCal only records a meeting, answers the CLI, or mirrors a calendar
// while it is running, and nothing used to start it: after a reboot it
// stayed closed until somebody opened it by hand or ran a `ycal` command.
// The preference is per-Mac (device.json, never synced) because the login
// item it controls is: turning it off on the laptop must not unregister
// the Mac mini.

/// The effective preference. Unset means the user never chose, and the
/// answer is then ON for an installed build — that is the fix — and OFF
/// for a dev build, which must never register Electron.app as a login item.
export function resolveOpenAtLogin(stored: boolean | undefined, isPackaged: boolean): boolean {
  if (!isPackaged) return false;
  return stored ?? true;
}

export type LoginItemAction = 'register' | 'unregister' | 'none';

/// What to do with the system login item so that it matches the
/// preference. Only an installed macOS build ever touches it; anything
/// else is 'none' whatever the inputs say. `registered` is what the system
/// reports now — when it already matches, nothing is written, so a launch
/// does not re-register an item that is already there.
export function loginItemAction(input: {
  platform: string;
  isPackaged: boolean;
  want: boolean;
  registered: boolean;
}): LoginItemAction {
  if (input.platform !== 'darwin' || !input.isPackaged) return 'none';
  if (input.want === input.registered) return 'none';
  return input.want ? 'register' : 'unregister';
}
