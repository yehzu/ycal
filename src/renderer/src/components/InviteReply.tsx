// Replying to an invite: the buttons in the event popover, the list of what
// still needs a reply, and the bar that waits before anything is sent.
import { useEffect, useRef, useState } from 'react';
import type { CalendarEvent } from '@shared/types';
import { ANSWER_WORD, type InviteAnswer, type ReplyScope } from '@shared/calendarWrite';
import { UNDO_MS, about, eventKey, isAbout, useWrite, type CalendarWrite, type ReplyError } from '../calendarWrite';
import { DOW_SHORT, MONTH_SHORT, formatTime } from '../dates';

const ANSWERS: InviteAnswer[] = ['accepted', 'tentative', 'declined'];
const MARK: Record<InviteAnswer, string> = { accepted: '✓', tentative: '?', declined: '✕' };

const waitingFor = (w: CalendarWrite, e: CalendarEvent): InviteAnswer | undefined =>
  about(w.sending, e) ?? (w.pending && isAbout(w.pending, e) ? w.pending.answer : undefined);

function ReplyProblem({ err, dismiss }: { err: ReplyError | undefined; dismiss?: boolean }) {
  const w = useWrite()!;
  if (!err) return null;
  return (
    <div className="wr-err" role="alert">
      <span>{err.text}</span>
      {err.permission
        ? <button onClick={w.signInAgain}>Sign in again</button>
        : <button onClick={() => w.tryAgain(err)}>Try again</button>}
      {dismiss && <button onClick={() => w.dismiss(err)}>Dismiss</button>}
    </div>
  );
}

/** Which dates of a series? Too many to answer one by one: this one, or all. */
function WhichDates({ event, answer, go }: { event: CalendarEvent; answer: InviteAnswer; go: (scope: ReplyScope) => void }) {
  const w = useWrite()!;
  const [follow, setFollow] = useState<boolean | null>(null);
  const { canFollow } = w;
  useEffect(() => {
    let on = true;
    void canFollow(event, answer).then((v) => { if (on) setFollow(v); });
    return () => { on = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.accountId, event.id, answer]);
  return (
    <div className="wr-ask">
      <span>{ANSWER_WORD[answer]} to</span>
      <button onClick={() => go('this')}>This event</button>
      {follow === false
        ? <button onClick={() => go('all')}>All events</button>
        : <button disabled={follow === null} onClick={() => go('following')}>This and following</button>}
    </div>
  );
}

export function PopoverReply({ event }: { event: CalendarEvent }) {
  const w = useWrite();
  const [ask, setAsk] = useState<InviteAnswer | null>(null);
  if (!w || !w.canAnswer(event)) return null;
  if (!w.mayWrite(event.accountId)) {
    return (
      <div className="wr-reply">
        <div className="wr-perm"><span>To reply from yCal, sign in to {w.accounts.find((a) => a.id === event.accountId)?.email} again.</span>
          <button onClick={w.signInAgain}>Sign in again</button></div>
      </div>
    );
  }
  const waiting = waitingFor(w, event);
  const go = (a: InviteAnswer, scope: ReplyScope): void => { setAsk(null); w.reply(event, a, scope); };
  return (
    <div className="wr-reply">
      <ReplyProblem err={about(w.errors, event)} />
      <div className="wr-btns" role="group" aria-label="Your reply">
        {ANSWERS.map((a) => (
          <button
            key={a}
            disabled={!!waiting}
            aria-pressed={event.rsvp === a}
            className={(event.rsvp === a ? 'on' : '') + (ask === a ? ' ask' : '')}
            onClick={() => { if (event.recurringEventId) setAsk(ask === a ? null : a); else go(a, 'this'); }}
          >{waiting !== a ? ANSWER_WORD[a] : about(w.sending, event) ? 'Sending…' : 'Waiting…'}</button>
        ))}
      </div>
      {ask && !waiting && (
        <WhichDates key={ask} event={event} answer={ask} go={(scope) => go(ask, scope)} />
      )}
    </div>
  );
}

export function InviteList({ onOpen }: { onOpen: (e: CalendarEvent) => void }) {
  const w = useWrite();
  if (!w) return null;
  // A reply that failed is said here too: its popover may be closed by now, and
  // the event may have had an answer before.
  const others = [...w.errors.values()].filter((x) => !w.invites.some((e) => isAbout(x, e)));
  if (w.invites.length + others.length === 0) return null;
  return (
    <section className="wr-inv" aria-label="Needs your reply">
      <div className="wr-inv-h">Needs your reply <span>{w.invites.length + others.length}</span></div>
      {others.map((x) => (
        <div key={`err ${eventKey(x.event)}`} className="wr-ir">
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
  const [asking, setAsking] = useState<InviteAnswer | null>(null);   // Google, whether "following" can be done
  const [ask, setAsk] = useState<InviteAnswer | null>(null);
  const d = new Date(e.start);
  const waiting = waitingFor(w, e) ?? asking;
  const go = (a: InviteAnswer): void => {
    setAsk(null);
    if (!e.recurringEventId) { w.reply(e, a, 'this'); return; }
    setAsking(a);
    void w.canFollow(e, a).then((can) => { setAsking(null); if (can) w.reply(e, a, 'following'); else setAsk(a); });
  };
  return (
    <div className="wr-ir">
      <div className="wr-ir1">
        <i style={{ background: e.color }} />
        <button className="wr-irt" onClick={() => onOpen(e)}>
          <span>{e.title}</span>
          <small>{DOW_SHORT[d.getDay()]}, {MONTH_SHORT[d.getMonth()]} {d.getDate()}{e.allDay ? '' : ` · ${formatTime(d)}`}{e.recurringEventId ? ' and following' : ''}</small>
        </button>
        {w.mayWrite(e.accountId) && (
          <span className="wr-irb">
            {ANSWERS.map((a) => (
              <button
                key={a} className="tip" data-tip={ANSWER_WORD[a]} aria-label={`${ANSWER_WORD[a]}: ${e.title}`} disabled={!!waiting}
                onClick={() => go(a)}
              >{waiting === a ? '…' : MARK[a]}</button>
            ))}
          </span>
        )}
      </div>
      {ask && !waiting && <WhichDates key={ask} event={e} answer={ask} go={(scope) => { setAsk(null); w.reply(e, ask, scope); }} />}
      <ReplyProblem err={about(w.errors, e)} />
    </div>
  );
}

export function WriteBar() {
  const w = useWrite();
  if (!w) return null;
  if (w.pending) return <Waiting key={eventKey(w.pending.event) + w.pending.label} w={w} />;
  return w.toast ? <div className="wr-toast" role="status">{w.toast}</div> : null;
}

function Waiting({ w }: { w: CalendarWrite }) {
  const [note, setNote] = useState('');
  const x = w.pending!;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (x.held > 0) input.current?.focus(); }, [x.held]);
  return (
    <div className="wr-toast wr-wait" role="status" onKeyDown={(e) => e.stopPropagation()}>
      <div className="wr-w1">
        <span>{x.held > 0 ? 'Send or undo this one first: ' : 'Sending '}{x.label}</span>
        {x.answer !== 'accepted' && !x.noting && <button onClick={w.startNote}>Add a note</button>}
        <button onClick={w.undoReply}>Undo</button>
      </div>
      {x.noting ? (
        <div className="wr-w2">
          <input
            ref={input} autoFocus placeholder="Note to the organizer" aria-label="Note to the organizer" maxLength={500} value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') w.sendReply(note);
              if (e.key === 'Escape') w.undoReply();
            }}
          />
          <button onClick={() => w.sendReply(note)}>Send</button>
        </div>
      ) : <i style={{ animationDuration: `${UNDO_MS}ms` }} />}
    </div>
  );
}
