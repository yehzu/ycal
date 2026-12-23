// useConnectors — messages sent from intents, as main hands them over
// (src/main/connectorService.ts). null while the setting is off: everything
// that reads the context then renders nothing, and the app is as without it.

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  CONNECTORS_OFF, type ConnectorCommand, type ConnectorDraftView, type ConnectorProblem, type ConnectorRowView,
  type ConnectorSourceView, type ConnectorsView,
} from '@shared/connectors';
import { resolveAlias, type IntentAlias } from '@shared/intents';

export interface ConnectorsStore extends ConnectorsView {
  run: (cmd: ConnectorCommand) => void;
  /** The last refused command, until the next one. */
  error: string | null;
  sourceOf: (id: string) => ConnectorSourceView | undefined;
}

export const ConnectorsCtx = createContext<ConnectorsStore | null>(null);
export const useConnectorsStore = (): ConnectorsStore | null => useContext(ConnectorsCtx);

export function useConnectors(): ConnectorsStore | null {
  const [view, setView] = useState<ConnectorsView>(CONNECTORS_OFF);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const read = (): void => { void window.ycal.connectorsGet?.().then((v) => { if (alive && v) setView((p) => (!p.enabled && !v.enabled ? p : v)); }); };
    read();
    const offs = [
      window.ycal.onConnectorsChanged?.((v) => setView(v)),
      // The switch lives in settings.json, changed by the CLI or another Mac.
      window.ycal.onSettingsChanged?.(read),
    ];
    return () => { alive = false; for (const off of offs) off?.(); };
  }, []);
  const run = useCallback((cmd: ConnectorCommand) => {
    void window.ycal.connectorsCommand(cmd).then((r) => setError(r.ok ? null : r.error));
  }, []);
  return useMemo(() => (view.enabled
    ? { ...view, run, error, sourceOf: (id) => view.sources.find((s) => s.id === id) } : null), [view, run, error]);
}

/**
 * The rows of these intents, newest first. A merged intent's rows count for
 * the one it became. `since`: something was said after it — an old
 * conversation that goes on stays on the page.
 */
export function rowsOf(cx: ConnectorsStore | null, scope: ReadonlySet<string>, alias: IntentAlias | undefined, since = -Infinity): ConnectorRowView[] {
  if (!cx) return [];
  return cx.rows.filter((r) => r.messages.at(-1)!.at >= since && scope.has(resolveAlias(alias, r.intentId)));
}
export const messageCount = (rows: readonly ConnectorRowView[]): number => rows.reduce((n, r) => n + r.messages.length, 0);

/** Tells main which rows are on screen: those are read first, and more often. */
export function useRowsOnScreen(rows: readonly ConnectorRowView[], on: boolean): void {
  const key = on ? rows.map((r) => r.key).join('\n') : '';
  const was = useRef(false);
  useEffect(() => {
    if (!key && !was.current) return;
    was.current = !!key;
    void window.ycal.connectorsFocus(key ? key.split('\n') : []);
  }, [key]);
  useEffect(() => () => { if (was.current) void window.ycal.connectorsFocus([]); }, []);
}

export function problemText(kind: ConnectorProblem | 'not-found', source: string, o: { needed?: string[]; detail?: string } = {}): string {
  switch (kind) {
    case 'not-connected': return `Connect ${source} on this Mac to send.`;
    case 'auth': return `${source} signed you out on this Mac. Connect again in Settings.`;
    case 'scope': return `${source} needs ${o.needed?.length === 1 ? 'one more permission' : 'more permissions'}: ${(o.needed ?? []).join(', ')}.`;
    case 'offline': return 'You’re offline. Your draft is saved.';
    case 'rate': return `${source} asked to wait a moment. Your draft is saved.`;
    case 'rejected': return REJECTED[o.detail ?? ''] ?? `${source} didn’t take it (${o.detail ?? 'no reason given'}).`;
    case 'not-found': return `Not sent, as far as ${source} shows. Check the chat before you send it again.`;
    default: return `${source} didn’t answer as expected. Your draft is saved.`;
  }
}
const REJECTED: Record<string, string> = {
  not_in_channel: 'You’re not in this channel.',
  channel_not_found: 'This chat can’t be found any more.',
  is_archived: 'This channel is archived.',
};

/** The draft of a reply in this row, or of a new message for this intent (or one merged into it). */
export const draftFor = (cx: ConnectorsStore, alias: IntentAlias | undefined, intentId: string, row: string | null): ConnectorDraftView | undefined =>
  cx.drafts.find((d) => d.row === row && (row !== null || resolveAlias(alias, d.intentId) === intentId));
