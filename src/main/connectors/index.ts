// yCal — connector registry. To add a source: implement Connector (types.ts)
// next to slack.ts and list it here; nothing else in main names a source.

import { createSecretFile } from '../secretFile';
import { createFakeConnector } from './fake';
import { createSlackConnector } from './slack';
import type { Connector } from './types';

/** `demo`: fictional chats and no network (YCAL_DEMO_DATA, unpackaged builds only). */
export function createConnectors(demo: boolean): Connector[] {
  if (demo) return [createFakeConnector()];
  return [createSlackConnector({ key: createSecretFile('connector-slack.key'), fetch: (...a) => fetch(...a) })];
}
