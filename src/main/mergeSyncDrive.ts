// The real Drive behind mergeSync.ts: each signed-in account's appdata.
import { authClientForAccount } from './auth';
import { DriveAppDataAPI } from './driveAppData';
import type { SyncDrive } from './mergeSync';
import { getAccount, listAccounts } from './tokenStore';

function api(accountId: string): DriveAppDataAPI {
  const account = getAccount(accountId);
  if (!account) throw new Error(`account ${accountId} is not signed in`);
  return new DriveAppDataAPI(authClientForAccount(account));
}

export const syncDrive: SyncDrive = {
  accountIds: () => listAccounts().map((a) => a.id),
  accountName: (accountId) => getAccount(accountId)?.email ?? accountId,
  list: (accountId) => api(accountId).list(),
  read: async (accountId, fileId) => (await api(accountId).read(fileId)).toString('utf-8'),
  put: async (accountId, name, body) => { await api(accountId).upsert(name, body); },
  remove: (accountId, fileId) => api(accountId).delete(fileId),
};
