// Replying to an invite: the buttons in the event popover, the list of what
// still needs a reply, and the line that says it was sent.
import { useEffect, useState } from 'react';
import type { CalendarEvent } from '@shared/types';
import { ANSWER_WORD, asAccount, type FollowingAnswer, type InviteAnswer } from '@shared/calendarWrite';
import { eventKey, keyOf, useWrite, type ReplyError } from '../calendarWrite';
import { DOW_SHORT, MONTH_SHORT, formatTime } from '../dates';

const ANSWERS: InviteAnswer[] = ['accepted', 'tentative', 'declined'];
const MARK: Record<InviteAnswer, string> = { accepted: '✓', tentative: '?', declined: '✕' };

function ReplyProblem({ err, dismiss }: { err: ReplyError; dismiss?: boolean }) {
  const w = useWrite()!;
  return (
    <div className="wr-err" role="alert">
      <span>{err.text}</span>
      {err.permission
        ? <button onClick={w.signInAgain}>Sign in again</button>
        : !err.stale && <button onClick={() => w.tryAgain(err)}>Try again</button>}
      {(dismiss || err.stale) && <button onClick={() => w.dismiss(err)}>Dismiss</button>}
    </div>
  );
}

/** Why only one date of a series is written here, and where all of them are. */
export function WholeSeries({ event, text = 'yCal answers this date only.', link: label }: { event: CalendarEvent; text?: string; link?: string }) {
  if (!event.recurringEventId) return null;
  return <div className="wr-series">{text}{' '}<SeriesLink event={event} label={label} /></div>;
}

function SeriesLink({ event, label = 'Answer the whole series in Google Calendar' }: { event: CalendarEvent; label?: string }) {
  const w = useWrite()!;
  const email = w.accounts.find((a) => a.id === event.accountId)?.email;
  const link = event.htmlLink && email ? asAccount(event.htmlLink, email) : event.htmlLink;
  return link ? <button onClick={() => window.open(link, '_blank', 'noopener')}>{label}</button> : null;
}

interface Scope {
  following: boolean;
  /** null: still looking. */
  plan: FollowingAnswer | null;
  choose: (following: boolean) => void;
}

/** This date or the ones after it too. Always this date first: the smaller of two mistakes, and what Yes meant so far. */
function useScope(event: CalendarEvent): Scope {
  const w = useWrite()!;
  const [following, setFollowing] = useState(false);
  const [asked, ask] = useState(0);
  const [plan, setPlan] = useState<FollowingAnswer | null>(null);
  const { planFollowing, round } = w;
  // Looked at again with every answer; until then what was said stays.
  useEffect(() => {
    if (!following) { setPlan(null); return undefined; }
    let gone = false;
    void planFollowing(event).then((p) => { if (!gone) setPlan(p); });
    return () => { gone = true; };
  }, [following, planFollowing, event.accountId, event.id, round, asked]);
  return { following, plan, choose: (f) => { setFollowing(f); ask((n) => n + 1); } };
}

const day = (x: { start: string }, year = false): string => {
  const d = new Date(x.start);
  return `${MONTH_SHORT[d.getMonth()]} ${d.getDate()}${year ? `, ${d.getFullYear()}` : ''}`;
};

/** The answers these dates have now, if any has one: they are replaced. */
function nowHave(dates: ReadonlyArray<{ rsvp: CalendarEvent['rsvp'] }>): string {
  const n = (r: CalendarEvent['rsvp']): number => dates.filter((x) => x.rsvp === r).length;
  const parts = ANSWERS.filter((a) => n(a) > 0).map((a) => `${n(a)} ${ANSWER_WORD[a]}`);
  const none = dates.length - ANSWERS.reduce((k, a) => k + n(a), 0);
  return parts.length === 0 || dates.length === 1 ? '' : ` (now ${[...parts, ...(none ? [`${none} no reply`] : [])].join(', ')})`;
}

/** Google doesn't say which dates were answered by themselves: some of these may have been. */
const sameGoAlong = ([first, ...others]: ReadonlyArray<{ rsvp: CalendarEvent['rsvp'] }>): boolean =>
  !!first?.rsvp && first.rsvp !== 'needsAction' && others.some((x) => x.rsvp === first.rsvp);

function ScopeChoice({ event, scope }: { event: CalendarEvent; scope: Scope }) {
  const { following, plan, choose } = scope;
  return (
    <div className="wr-scope">
      <div role="group" aria-label="Which dates">
        <button aria-pressed={!following} onClick={() => choose(false)}>This event</button>
        <button aria-pressed={following} onClick={() => choose(true)}>This and following</button>
      </div>
      {following && (!plan ? <p role="status">Looking at its dates…</p>
        : !plan.ok ? (
          <div className="wr-series" role="alert">
            {plan.message}{' '}
            {plan.reason === 'refused' ? <SeriesLink event={event} /> : <button onClick={() => choose(true)}>Look again</button>}
          </div>
        )
          : (
            <p role="status">
              {plan.more && plan.whole ? `Answers every date from here on, ${plan.dates.length} in the next 12 months${nowHave(plan.dates)}.`
                : plan.dates.length === 1 ? 'Answers this date: no other goes with it.'
                  : `Answers ${plan.dates.length} dates, until ${day(plan.last, true)}${nowHave(plan.dates)}.`}
              {plan.more && !plan.whole && ' Later ones are left as they are.'}
              {sameGoAlong(plan.dates) && ` Others with the same answer as this date change too${plan.kept.some((k) => k.rsvp === plan.dates[0].rsvp) ? ', except the ones named next' : ''}.`}
              {plan.kept.length > 0 && ` ${plan.kept.length === 1 ? '1 date you answered by itself stays' : `${plan.kept.length} dates you answered by themselves stay`}: ${
                plan.kept.slice(0, 3).map((k) => `${day(k)} (${k.rsvp && k.rsvp !== 'needsAction' ? ANSWER_WORD[k.rsvp] : 'no reply'})`).join(', ')}${plan.kept.length > 3 ? ` and ${plan.kept.length - 3} more` : ''}.`}
              {plan.before && ' Dates before this one stay as they are.'}
            </p>
          ))}
    </div>
  );
}
/** Not before it is said which dates. */
const ready = (s: Scope): boolean => !s.following || !!s.plan?.ok;
const planOf = (s: Scope) => (s.following && s.plan?.ok ? s.plan : undefined);

export function PopoverReply({ event }: { event: CalendarEvent }) {
  const w = useWrite();
  if (!w || !w.canAnswer(event)) return null;
  if (!w.mayWrite(event.accountId)) {
    return (
      <div className="wr-reply">
        <div className="wr-perm"><span>To reply from yCal, sign in to {w.accounts.find((a) => a.id === event.accountId)?.email} again.</span>
          <button onClick={w.signInAgain}>Sign in again</button></div>
      </div>
    );
  }
  return <Reply key={eventKey(event)} event={event} />;
}

function Reply({ event }: { event: CalendarEvent }) {
  const w = useWrite()!;
  const scope = useScope(event);
  return (
    <div className="wr-reply">
      {w.problems(event).map((x) => <ReplyProblem key={keyOf(x)} err={x} />)}
      <div className="wr-btns" role="group" aria-label="Your reply">
        {ANSWERS.map((a) => (
          <button
            key={a}
            aria-pressed={event.rsvp === a}
            className={event.rsvp === a ? 'on' : ''}
            disabled={!ready(scope)}
            onClick={() => w.reply(event, a, planOf(scope))}
          >{ANSWER_WORD[a]}</button>
        ))}
      </div>
      {(event.rsvp === 'tentative' || event.rsvp === 'declined') && !w.organizes(event) && <AddNote key={eventKey(event) + event.rsvp} event={event} />}
      {w.organizes(event) && <div className="wr-series">Your own answer only: the meeting stays on, and no guest is emailed.</div>}
      {w.canAnswerFollowing(event) ? <ScopeChoice event={event} scope={scope} /> : <WholeSeries event={event} />}
    </div>
  );
}

export function InviteList({ onOpen }: { onOpen: (e: CalendarEvent) => void }) {
  const w = useWrite();
  if (!w) return null;
  // A reply that failed is said here too: its popover may be closed by now, and
  // the event may have had an answer before.
  const others = [...w.errors.values()].filter((x) => !w.invites.some((e) => eventKey(e) === eventKey(x.event)));
  if (w.invites.length + others.length === 0) return null;
  return (
    <section className="wr-inv" aria-label="Needs your reply">
      <div className="wr-inv-h">Needs your reply <span>{w.invites.length + others.length}</span></div>
      {others.map((x) => (
        <div key={`err ${keyOf(x)}`} className="wr-ir">
          <button className="wr-irt" onClick={() => onOpen(x.event)}><span>{x.event.title}</span></button>
          <ReplyProblem err={x} dismiss />
        </div>
      ))}
      {w.invites.map((e) => <Invite key={eventKey(e)} e={e} onOpen={onOpen} />)}
    </section>
  );
}

function Invite({ e, onOpen }: { e: CalendarEvent; onOpen: (e: CalendarEvent) => void }) {
  const w = useWrite()!;
  const scope = useScope(e);
  const d = new Date(e.start);
  return (
    <div className="wr-ir">
      <div className="wr-ir1">
        <i style={{ background: e.color }} />
        <button className="wr-irt" onClick={() => onOpen(e)}>
          <span>{e.title}</span>
          <small>{DOW_SHORT[d.getDay()]}, {MONTH_SHORT[d.getMonth()]} {d.getDate()}{e.allDay ? '' : ` · ${formatTime(d)}`}</small>
        </button>
        {w.mayWrite(e.accountId) && (
          <span className="wr-irb">
            {ANSWERS.map((a) => (
              <button
                key={a} className="tip" data-tip={ANSWER_WORD[a]} aria-label={`${ANSWER_WORD[a]}: ${e.title}`}
                disabled={!ready(scope)} onClick={() => w.reply(e, a, planOf(scope))}
              >{MARK[a]}</button>
            ))}
          </span>
        )}
      </div>
      {w.mayWrite(e.accountId) && w.canAnswerFollowing(e) ? <ScopeChoice event={e} scope={scope} /> : <WholeSeries event={e} />}
      {w.problems(e).map((x) => <ReplyProblem key={keyOf(x)} err={x} />)}
    </div>
  );
}

/** Under the buttons once the answer is Maybe or No. */
function AddNote({ event }: { event: CalendarEvent }) {
  const w = useWrite()!;
  const [note, setNote] = useState<string | null>(null);
  if (note === null) return <div className="wr-series"><button onClick={() => setNote('')}>Add a note</button></div>;
  const send = (): void => { if (!note.trim()) return; w.addNote(event, note); setNote(null); };
  return (
    <div className="wr-note" onKeyDown={(e) => e.stopPropagation()}>
      <input
        autoFocus placeholder="Note to the organizer" aria-label="Note to the organizer" maxLength={500} value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') send();
          if (e.key === 'Escape') setNote(null);
        }}
      />
      <button disabled={!note.trim()} onClick={send}>Send</button>
    </div>
  );
}

export function WriteToast() {
  const w = useWrite();
  return w?.toast ? <div className="wr-toast" role="status">{w.toast}</div> : null;
}
