// One synced LWW file (@shared/intents' per-entry merge) with an in-memory
// authoritative copy — CLAUDE.md invariant #11's part (c): every read merges
// disk against it and writes the recovered union back. Used by intentsStore
// (intents.json, event-intents.json) and connectorRefsStore.

import { emptyLww, lwwSignature, mergeLww, normalizeLww, type LwwFile } from '@shared/intents';
import { readJsonStrict, writeJson } from './cloudStore';

export class LwwStore {
  private authoritative: LwwFile | null = null;
  constructor(readonly filename: string) {}

  /** Disk ∪ memory, without writing. `blocked`: unreadable disk, nothing in memory. */
  peek(): { file: LwwFile; blocked: boolean; diskBehind: boolean; diskExists: boolean } {
    const res = readJsonStrict<LwwFile>(this.filename);
    if (res.status === 'corrupt') {
      return { file: this.authoritative ?? emptyLww(), blocked: !this.authoritative, diskBehind: false, diskExists: true };
    }
    const disk = res.data ? normalizeLww(res.data) : emptyLww();
    const merged = mergeLww(this.authoritative ?? disk, disk);
    return {
      file: merged,
      blocked: false,
      diskBehind: !!res.data && lwwSignature(merged) !== lwwSignature(disk),
      diskExists: res.status === 'ok',
    };
  }

  private reconcileDisk(): { file: LwwFile; blocked: boolean } {
    const p = this.peek();
    if (p.blocked) return p;
    this.authoritative = p.file;
    if (p.diskBehind) writeJson(this.filename, p.file);
    return p;
  }

  get(): LwwFile { return this.reconcileDisk().file; }
  isBlocked(): boolean { return this.reconcileDisk().blocked; }

  commit(next: LwwFile): void {
    this.authoritative = next;
    // Never create the file for nothing (a zero-intent Mac stays clean);
    // writeJson itself skips a body equal to what is on disk.
    if (Object.keys(next.entries).length === 0 && readJsonStrict(this.filename).status === 'missing') return;
    writeJson(this.filename, next);
  }

  ingestRemote(body: string): { file: LwwFile; changed: boolean; movedLocal: boolean } {
    // What this process showed before the remote arrived. The iCloud
    // watcher calls in AFTER the new body is already on disk, so comparing
    // against a fresh reconcile would always say "nothing moved".
    const before = this.authoritative;
    let remote: LwwFile;
    try {
      const parsed = JSON.parse(body) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        return { file: this.authoritative ?? emptyLww(), changed: false, movedLocal: false };
      }
      remote = normalizeLww(parsed);
    } catch {
      return { file: this.authoritative ?? emptyLww(), changed: false, movedLocal: false };
    }
    const p = this.peek();
    const base = p.blocked ? (before ?? emptyLww()) : p.file;
    const merged = mergeLww(base, remote);
    this.authoritative = merged;
    const diskSig = p.blocked ? null : lwwSignature(p.file);
    if (p.blocked || diskSig !== lwwSignature(merged) || p.diskBehind) writeJson(this.filename, merged);
    const movedLocal = lwwSignature(merged) !== lwwSignature(before ?? emptyLww());
    return { file: merged, changed: movedLocal || lwwSignature(merged) !== lwwSignature(remote), movedLocal };
  }

  /** Tests: forget the in-memory copy (a cold start). */
  reset(): void { this.authoritative = null; }
}
