// One small secret in a userData file, encrypted with safeStorage (macOS
// Keychain): never synced, never plaintext. Used for the connectors' keys and
// drafts; the Todoist key has its own copy of the same idea.

import { app, safeStorage } from 'electron';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export interface SecretFile {
  /** null: there is none, or it can never be read on this Mac. */
  get(): string | null;
  set(value: string | null): void;
  setAside(): void;
}

export function createSecretFile(name: string): SecretFile {
  const file = (): string => path.join(app.getPath('userData'), name);
  // Read often (every view asks "is there a key"): decrypted once.
  let known: { value: string | null } | null = null;
  const available = (): void => {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('the Keychain is unavailable');
  };
  return {
    get() {
      if (known) return known.value;
      const f = file();
      if (!existsSync(f)) return (known = { value: null }).value;
      available(); // locked right now is not "none"
      const body = readFileSync(f);
      let value: string | null = null;
      try { value = safeStorage.decryptString(body); } catch { this.setAside(); }
      return (known = { value }).value;
    },
    set(value) {
      const f = file();
      if (value === null) { rmSync(f, { force: true }); known = { value: null }; return; }
      available();
      mkdirSync(path.dirname(f), { recursive: true });
      const tmp = `${f}.${process.pid}.tmp`;
      writeFileSync(tmp, safeStorage.encryptString(value), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, f);
      known = { value };
    },
    // Another Mac's file, or a Keychain that was reset: kept, not deleted.
    setAside() {
      try { renameSync(file(), `${file()}.unreadable-${Date.now()}`); } catch { /* nothing there */ }
      known = null;
    },
  };
}
