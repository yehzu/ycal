// Electron wiring of the connectors: IPC, the timer, the encrypted files, and
// the push to the window. The behaviour is in connectorService.ts.

import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import type { ConnectorCommand, ConnectorDraftInput, ConnectorTarget } from '@shared/connectors';
import { intentsFromFile, isIntentArchived, resolveAlias } from '@shared/intents';
import { IPC } from '@shared/types';
import { ConnectorDrafts } from './connectorDrafts';
import { commitConnectorRefs, connectorsOn, getConnectorRefs, onRemoteConnectorRefs } from './connectorRefsStore';
import { createConnectors } from './connectors';
import { ConnectorService } from './connectorService';
import { peekIntentState } from './intentsStore';
import { createSecretFile, type SecretFile } from './secretFile';

const TICK_MS = 15_000;
let service: ConnectorService | null = null;
/** Windows that told us what is on screen. */
const watched = new WeakSet<WebContents>();
let queued = false;

/** The demo's drafts: fictional, in memory. The Keychain item is shared with the installed app, so a demo never asks for it. */
function memoryFile(): SecretFile {
  let value: string | null = null;
  return { get: () => value, set: (v) => { value = v; }, setAside: () => { value = null; } };
}

export function connectorsChanged(): void {
  if (queued) return;
  queued = true;
  setTimeout(() => {
    queued = false;
    // Not the window yCal started with: closed and opened again, it is another one.
    const wins = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
    if (!service || !wins.length) return;
    const view = service.view();
    for (const w of wins) w.webContents.send(IPC.ConnectorsChanged, view);
  }, 30);
}

export function registerConnectorsIpc(demo: boolean): void {
  const file = demo ? memoryFile() : createSecretFile('connector-drafts.enc');
  const s = service = new ConnectorService({
    enabled: connectorsOn,
    connectors: createConnectors(demo),
    drafts: new ConnectorDrafts({ read: () => file.get(), write: (b) => file.set(b), setAside: () => file.setAside() }),
    refs: { get: getConnectorRefs, commit: (ops) => commitConnectorRefs(ops) },
    intentExists: (id) => intentsFromFile(peekIntentState().intents).some((i) => i.id === id),
    liveIntents: () => {
      const s = peekIntentState(), all = intentsFromFile(s.intents);
      return (id) => !isIntentArchived(all, resolveAlias(s.alias, id));
    },
    now: Date.now,
    changed: connectorsChanged,
  });
  ipcMain.handle(IPC.ConnectorsGet, () => s.view());
  ipcMain.handle(IPC.ConnectorsTargets, () => s.targets());
  ipcMain.handle(IPC.ConnectorsSaveDraft, (_e, d: ConnectorDraftInput) => s.saveDraft(d));
  ipcMain.handle(IPC.ConnectorsDiscardDraft, (_e, id: string) => s.discardDraft(id));
  ipcMain.handle(IPC.ConnectorsSend, (_e, id: string, reviewed: { text: string; target: ConnectorTarget | null; row: string | null }) => s.send(id, reviewed));
  ipcMain.handle(IPC.ConnectorsCommand, (_e, cmd: ConnectorCommand) => s.command(cmd));
  ipcMain.handle(IPC.ConnectorsFocus, (e, rows: string[]) => {
    // A closed window can't say that its page is gone.
    if (!watched.has(e.sender)) { watched.add(e.sender); e.sender.once('destroyed', () => s.focus([])); }
    s.focus(Array.isArray(rows) ? rows.filter((r) => typeof r === 'string') : []);
  });
  ipcMain.handle(IPC.ConnectorsConnect, (_e, source: string, key: string) => s.connect(source, String(key ?? '')));
  ipcMain.handle(IPC.ConnectorsDisconnect, (_e, source: string) => s.disconnect(source));
}

export function startConnectors(): void {
  onRemoteConnectorRefs(connectorsChanged);
  setInterval(() => { void service?.tick(); }, TICK_MS).unref();
}
