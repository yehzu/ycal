// Drive side of notes-from-Meet-recordings: the claim files in appdata
// (one Mac per meeting, @shared/meetImport) and the streamed download of the
// recording itself. Wired into the Electron-free core (./meetImport) by
// ./meetImportRunner.

import fs from 'node:fs';
import os from 'node:os';
import { google } from 'googleapis';
import { authClientForAccount } from './auth';
import { getAccount, listAccounts } from './tokenStore';
import { getDeviceId } from './device';
import { NETWORK_TIMEOUT_MS, withNetworkTimeout } from './networkTimeout';
import {
  claimFileName, doneClaim, isClaimFileName, parseClaimBody, workingClaim, type ClaimBody, type ClaimFile,
} from '@shared/meetImport';
import type { ClaimStore, DownloadOptions } from './meetImport';

function driveFor(accountId: string) {
  const acc = getAccount(accountId);
  if (!acc) throw new Error(`account ${accountId} is not signed in`);
  return google.drive({ version: 'v3', auth: authClientForAccount(acc) });
}

export function createDriveClaimStore(): ClaimStore {
  return {
    // Every claim in the account's appdata, bodies unread — asked for by name
    // (Drive's `contains` is a prefix match on names), so the archive and
    // sync files are never paged through. Claims are pruned after 30 days.
    // A listing that does not end is an error, never a silent short answer:
    // a missed claim would mean a second download.
    async listAll(accountId) {
      const drive = driveFor(accountId);
      const out: ClaimFile[] = [];
      let pageToken: string | undefined;
      for (let page = 0; ; page++) {
        if (page >= 50) throw new Error('claim listing did not end after 50 pages');
        const res = await withNetworkTimeout('meet-import claims.list', () => drive.files.list({
          spaces: 'appDataFolder',
          q: "name contains 'meet-import-claim.'",
          pageSize: 1000,
          pageToken,
          fields: 'nextPageToken, files(id, name, createdTime)',
        }, { timeout: NETWORK_TIMEOUT_MS }));
        for (const f of res.data.files ?? []) {
          if (!f.id || !f.name || !isClaimFileName(f.name)) continue;
          out.push({ fileId: f.id, name: f.name, createdAt: Date.parse(f.createdTime ?? '') || 0, body: null });
        }
        pageToken = res.data.nextPageToken ?? undefined;
        if (!pageToken) break;
      }
      return out;
    },
    // A read that FAILS throws (the meeting is skipped this scan): read as
    // "no body", an old done / gave-up claim would simply be ignored. Only a
    // body that read but does not parse is null.
    async read(accountId, file) {
      const drive = driveFor(accountId);
      const res = await withNetworkTimeout('meet-import claim.read', () => drive.files.get(
        { fileId: file.fileId, alt: 'media' }, { responseType: 'text', timeout: NETWORK_TIMEOUT_MS }));
      return { ...file, body: parseClaimBody(typeof res.data === 'string' ? res.data : JSON.stringify(res.data)) };
    },
    async write(accountId, name, body, existing) {
      const drive = driveFor(accountId);
      const media = { mimeType: 'application/json', body: JSON.stringify(body) };
      if (existing) {
        await withNetworkTimeout('meet-import claim.update', () => drive.files.update(
          { fileId: existing.fileId, media, fields: 'id' }, { timeout: NETWORK_TIMEOUT_MS }));
        return { ...existing, body };
      }
      const res = await withNetworkTimeout('meet-import claim.create', () => drive.files.create({
        requestBody: { name, parents: ['appDataFolder'] },
        media,
        fields: 'id, name, createdTime',
      }, { timeout: NETWORK_TIMEOUT_MS }));
      if (!res.data.id) throw new Error('Drive create returned no file id');
      return { fileId: res.data.id, name, createdAt: Date.parse(res.data.createdTime ?? '') || Date.now(), body };
    },
    async remove(accountId, fileId) {
      const drive = driveFor(accountId);
      await withNetworkTimeout('meet-import claim.delete', () => drive.files.delete({ fileId }, { timeout: NETWORK_TIMEOUT_MS }));
    },
  };
}

// Stream one Drive file to `dest` (drive.readonly). Never buffered in
// memory — recordings run to a gigabyte. Aborts on the caller's signal and
// on IDLE_MS without a byte; the size comes from the file's metadata, so
// progress can be a fraction. A partial file is left for the caller to
// delete (it owns the temp directory).
const IDLE_MS = 120_000;

function httpStatus(e: unknown): number | undefined {
  const r = (e as { response?: { status?: number } } | null)?.response?.status;
  if (typeof r === 'number') return r;
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'number' ? c : undefined;
}

/** 403 / 404 from Drive: this account may not read the file. */
function markNoAccess(e: unknown): unknown {
  const s = httpStatus(e);
  if (s === 403 || s === 404) {
    const err = new Error(s === 404 ? 'not found, or not shared with this account' : 'access denied for this account') as Error & { noAccess: true };
    err.noAccess = true;
    return err;
  }
  return e;
}

export async function downloadDriveFile(accountId: string, fileId: string, dest: string, opts: DownloadOptions): Promise<void> {
  const drive = driveFor(accountId);
  let total: number | null = null;
  try {
    const meta = await withNetworkTimeout('meet-import file.meta', () => drive.files.get(
      { fileId, fields: 'size', supportsAllDrives: true }, { timeout: NETWORK_TIMEOUT_MS }));
    total = meta.data.size ? Number(meta.data.size) : null;
  } catch (e) {
    throw markNoAccess(e);
  }
  const idle = new AbortController();
  const onAbort = () => idle.abort();
  opts.signal.addEventListener('abort', onAbort, { once: true });
  // Until the response arrives the idle timer below is not running: a
  // request (or its token refresh) that never answers must still end.
  const headerDeadline = setTimeout(() => idle.abort(), IDLE_MS);
  try {
    let res;
    try {
      res = await drive.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'stream', signal: idle.signal },
      );
    } catch (e) {
      if (opts.signal.aborted) throw new Error('cancelled');
      if (idle.signal.aborted) throw new Error(`download did not start — no answer for ${IDLE_MS / 1000} s`);
      throw markNoAccess(e);
    } finally {
      clearTimeout(headerDeadline);
    }
    const stream = res.data as NodeJS.ReadableStream;
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      let received = 0;
      let timer: NodeJS.Timeout | null = null;
      const arm = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => fail(new Error(`download stalled — no data for ${IDLE_MS / 1000} s`)), IDLE_MS);
      };
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        idle.abort();
        (stream as unknown as { destroy?: (e?: Error) => void }).destroy?.(e);
        out.destroy();
        reject(e);
      };
      if (opts.signal.aborted) { fail(new Error('cancelled')); return; }
      opts.signal.addEventListener('abort', () => fail(new Error('cancelled')), { once: true });
      arm();
      stream.on('data', (chunk: Buffer) => {
        received += chunk.length;
        arm();
        opts.onProgress?.(received, total);
      });
      stream.on('error', (e: Error) => fail(e));
      out.on('error', (e: Error) => fail(e));
      out.on('finish', () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (total !== null && received !== total) {
          reject(new Error(`download incomplete — ${received} of ${total} bytes`));
          return;
        }
        resolve();
      });
      stream.pipe(out);
    });
  } finally {
    opts.signal.removeEventListener('abort', onAbort);
  }
}

// Can this account download the file right now? One metadata read — the
// answer Reprocess gives the user before it queues anything.
export async function probeDriveFile(accountId: string, fileId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const res = await withNetworkTimeout('meet-import file.probe', () => driveFor(accountId).files.get(
      { fileId, fields: 'id, trashed, capabilities(canDownload)', supportsAllDrives: true }, { timeout: NETWORK_TIMEOUT_MS }));
    if (res.data.trashed) return { ok: false, reason: 'it is in the organizer\'s trash.' };
    if (res.data.capabilities?.canDownload === false) return { ok: false, reason: 'the organizer does not allow downloading it.' };
    return { ok: true };
  } catch (e) {
    const status = (e as { response?: { status?: number }; code?: number | string }).response?.status
      ?? (typeof (e as { code?: unknown }).code === 'number' ? (e as { code: number }).code : undefined);
    if (status === 404) return { ok: false, reason: 'it was deleted, or it is no longer shared with you.' };
    if (status === 403) return { ok: false, reason: 'your account no longer has access to it.' };
    return { ok: false, reason: `Drive did not answer (${e instanceof Error ? e.message : String(e)}) — try again.` };
  }
}

// A note the user deleted must not come back by itself from the Meet
// recording: leave a "done" claim for the meeting in every signed-in
// account (the importer reads "done" as "leave it alone"; an explicit
// Reprocess / --force still may). Best-effort, one small file per account.
export async function markMeetImportDeclined(eventId: string): Promise<void> {
  const store = createDriveClaimStore();
  const self = getDeviceId();
  const name = claimFileName(eventId, self);
  const now = Date.now();
  const body = { ...doneClaim(workingClaim(eventId, self, os.hostname(), 0, now), now), lastError: 'note deleted by the user' };
  for (const acc of listAccounts()) {
    try {
      const existing = (await store.listAll(acc.id)).find((f) => f.name === name) ?? null;
      await store.write(acc.id, name, body, existing);
    } catch { /* offline: the 3-day window is short, and this is best-effort */ }
  }
}

export type { ClaimBody };
