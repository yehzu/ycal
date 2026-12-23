// Connectors in the browser harness: the REAL service, drafts and refs merge
// around the fake connector, all in memory. `?connectors=on` (some
// conversations already there), `new` (none), `nokey` (this Mac isn't
// connected). window.__cx drives the other side: say(), fail the next send,
// go offline, move the clock.
import { applyRefOps, type ConnectorsView } from '@shared/connectors';
import { emptyLww, type LwwFile } from '@shared/intents';
import { ConnectorDrafts } from '../../src/main/connectorDrafts';
import { ConnectorService } from '../../src/main/connectorService';
import { createFakeConnector } from '../../src/main/connectors/fake';
import { ConnectorError } from '../../src/main/connectors/types';

export async function harnessConnectors(mode: string, intentId: string): Promise<Record<string, (...a: never[]) => unknown>> {
  let refs: LwwFile = emptyLww();
  let drafts: string | null = null;
  let ahead = 0;
  const now = (): number => Date.now() + ahead;
  const listeners = new Set<(v: ConnectorsView) => void>();
  const fake = createFakeConnector({
    clock: now,
    people: { U1: 'Priya Nair', U2: 'Jonas Reed', U3: 'Mika Tan', U4: '林怡君' },
    channels: { C1: '#office-move', C2: '#spring-release' },
  });
  const service: ConnectorService = new ConnectorService({
    enabled: () => true,
    connectors: [fake],
    drafts: new ConnectorDrafts({ read: () => drafts, write: (b) => { drafts = b; }, setAside: () => { drafts = null; } }),
    refs: { get: () => refs, commit: (ops) => { refs = applyRefOps(refs, ops, now()); return true; } },
    intentExists: () => true,
    liveIntents: () => () => true,
    now,
    changed: () => { for (const fn of listeners) fn(structuredClone(service.view())); },
  });
  const later = async (ms: number): Promise<void> => { ahead += ms; await service.tick(); await service.tick(); };
  if (mode !== 'new') {
    const DAY = 86_400_000;
    const send = async (id: string, name: string, text: string): Promise<string> => {
      const target = (await fake.targets()).find((t) => t.name === name)!;
      service.saveDraft({ id, intentId, row: null, target, text });
      const r = await service.send(id, { text, target, row: null });
      if (!r.ok) throw new Error(r.error);
      return r.row;
    };
    ahead = -5 * DAY;
    await send('seed1', '#office-move', 'Floor plan v3 puts Support next to the meeting rooms. Any problem with that?');
    ahead += 3_600_000;
    fake.say('C1', 'None from my side. The movers need the final plan by Friday.', { by: 'U2', thread: fake.said[0].id });
    ahead = -DAY / 2;
    const row = await send('seed2', 'Priya Nair', '搬家那天你可以來幫忙點箱子嗎？');
    ahead += 1_200_000;
    fake.say('DU1', '可以，我九點到。'); fake.say('DU1', '要帶封箱膠帶嗎？');
    ahead += 60_000; service.focus([row]); await later(31_000); await later(31_000);
    // Never past the present: a read "later than now" would hold the next one off.
    service.focus([]); ahead = -DAY / 4; await later(0); ahead = 0;
  }
  if (mode === 'nokey') service.disconnect('slack');
  (window as unknown as { __cx: unknown }).__cx = {
    fake, service, later, refs: () => refs, drafts: () => drafts,
    fail: (kind: ConnectorError['kind'], o: { sent?: 'no' | 'unknown'; needed?: string[]; landed?: boolean } = {}) => fake.failNextSend(new ConnectorError(kind, kind === 'rejected' ? 'not_in_channel' : kind, o), o.landed),
    down: (kind: ConnectorError['kind'] | null) => { fake.down = kind ? new ConnectorError(kind, kind) : null; },
  };
  const api = {
    connectorsGet: async () => structuredClone(service.view()),
    onConnectorsChanged: (fn: (v: ConnectorsView) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
    connectorsTargets: () => service.targets(),
    connectorsSaveDraft: async (d: Parameters<ConnectorService['saveDraft']>[0]) => service.saveDraft(d),
    connectorsDiscardDraft: async (id: string) => service.discardDraft(id),
    connectorsSend: (id: string, r: Parameters<ConnectorService['send']>[1]) => service.send(id, r),
    connectorsCommand: async (c: Parameters<ConnectorService['command']>[0]) => service.command(c),
    connectorsFocus: async (rows: string[]) => service.focus(rows),
    connectorsConnect: (s: string, k: string) => service.connect(s, k),
    connectorsDisconnect: async (s: string) => service.disconnect(s),
  };
  return api as unknown as Record<string, (...a: never[]) => unknown>;
}
