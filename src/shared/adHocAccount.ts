// Which signed-in account the note of an ad-hoc Meet (no calendar event, so no
// owner) goes to when `recordingDefaultAccount` is set. Pure, the Drive look-up
// injected, so tests/targets can drive it.
//
// The ways of being wrong: a note already on Drive gets a second copy in
// another account, a new one goes to the wrong account without a word, or one
// waits for good on an account that will never answer.

export interface AdHocAccountDeps {
  accounts: ReadonlyArray<{ id: string; email: string }>;
  /** The email in the setting. */
  wanted: string;
  /** The account this Mac last saw its note in, if any. */
  known: string | null;
  /** Has that account's archive anything of this recording? Throws when it can't be asked. */
  has(accountId: string): Promise<boolean>;
}

/** `accountId: null` = not now: kept pending. `problem`: why it is not the wanted account. */
export interface AdHocAccount { accountId: string | null; why: string; problem?: string }

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Google's own no: the account can't be used until the user signs in again.
 * null = anything that may pass by itself (offline, a timeout, 5xx, a rate limit).
 */
export function accountRefused(e: unknown): string | null {
  const x = e as { code?: unknown; status?: unknown; response?: { status?: unknown; data?: { error?: unknown } } } | null;
  const error = x?.response?.data?.error;
  if (error === 'invalid_grant' || /invalid_grant/i.test(messageOf(e))) return 'its sign-in has expired';
  const status = Number(x?.response?.status ?? x?.status ?? x?.code);
  if (status === 401) return 'its sign-in has expired';
  if (status !== 403) return null;
  const reasons = ((error as { errors?: Array<{ reason?: string }> } | undefined)?.errors ?? []).map((r) => r.reason ?? '').join();
  return /limit|quota/i.test(`${reasons} ${messageOf(e)}`) ? null : 'it does not let yCal use its Drive';
}

export const findByEmail = <A extends { email: string }>(accounts: readonly A[], email: string): A | undefined =>
  accounts.find((a) => a.email.toLowerCase() === email.trim().toLowerCase());

export async function resolveAdHocAccount({ accounts, wanted, known, has }: AdHocAccountDeps): Promise<AdHocAccount> {
  const target = findByEmail(accounts, wanted);
  const asked = await Promise.all(accounts.map(async (a) => {
    try { return { a, there: await has(a.id), refused: null, failed: null }; }
    catch (e) { const refused = accountRefused(e); return { a, there: false, refused, failed: refused ? null : messageOf(e) }; }
  }));
  // Where its note is, it stays.
  const home = asked.find((x) => x.there);
  if (home) return { accountId: home.a.id, why: 'its note is already there' };
  // One that did not answer may hold the note, or be the wanted one: later.
  const silent = asked.find((x) => x.failed !== null);
  if (silent) return { accountId: null, why: `could not ask ${silent.a.email}: ${silent.failed}` };
  // It is safe there; a copy elsewhere would be one too many.
  const last = known === null ? undefined : asked.find((x) => x.a.id === known);
  if (known !== null && (!last || last.refused)) {
    return { accountId: null, why: `its note is in ${last ? `${last.a.email}, and ${last.refused}` : 'an account that is not signed in on this Mac'}` };
  }
  const mine = asked.find((x) => x.a === target);
  if (mine && !mine.refused) return { accountId: mine.a.id, why: 'the default account' };
  const problem = `the default account ${wanted} can't be used: ${mine ? mine.refused : 'not signed in on this Mac'}`;
  const next = asked.find((x) => !x.refused);
  return next ? { accountId: next.a.id, why: 'the first account that works', problem }
    : { accountId: null, why: 'no signed-in account can be used', problem };
}
