// Replying to an invite: the buttons in the event popover, the list of what
// still needs a reply, and the bar that waits before anything is sent.
import { useState } from 'react';
import type { CalendarEvent } from '@shared/types';
import { ANSWER_WORD, type InviteAnswer } from '@shared/calendarWrite';
import { UNDO_MS, eventKey, useWrite, type CalendarWrite } from '../calendarWrite';
import { DOW_SHORT, MONTH_SHORT, formatTime } from '../dates';

const ANSWERS: InviteAnswer[] = ['accepted', 'tentative', 'declined'];
const MARK: Record<InviteAnswer, string> = { accepted: '✓', tentative: '?', declined: '✕' };

const waitingFor = (w: CalendarWrite, e: CalendarEvent): InviteAnswer | undefined =>
  w.sending.get(eventKey(e)) ?? (w.pending && eventKey(w.pending.event) === eventKey(e) ? w.pending.answer : undefined);

function ReplyProblem({ event }: { event: CalendarEvent }) {
  const w = useWrite()!;
  const err = w.errors.get(eventKey(event));
  if (!err) return null;
  return (
    <div className="wr-err" role="alert">
      <span>{err.text}</span>
      {err.permission
        ? <button onClick={w.signInAgain}>Sign in again</button>
        : <button onClick={() => w.reply(event, err.answer, err.scope, err.note)}>Try again</button>}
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
  const go = (a: InviteAnswer, scope: 'this' | 'following'): void => { setAsk(null); w.reply(event, a, scope); };
  return (
    <div className="wr-reply">
      <ReplyProblem event={event} />
      <div className="wr-btns" role="group" aria-label="Your reply">
        {ANSWERS.map((a) => (
          <button
            key={a}
            disabled={!!waiting}
            aria-pressed={event.rsvp === a}
            className={(event.rsvp === a ? 'on' : '') + (ask === a ? ' ask' : '')}
            onClick={() => { if (event.recurringEventId) setAsk(ask === a ? null : a); else go(a, 'this'); }}
          >{waiting === a ? 'Sending…' : ANSWER_WORD[a]}</button>
        ))}
      </div>
      {ask && !waiting && (
        <div className="wr-ask">
          <span>{ANSWER_WORD[ask]} to</span>
          <button onClick={() => go(ask, 'this')}>This event</button>
          <button onClick={() => go(ask, 'following')}>This and following</button>
        </div>
      )}
    </div>
  );
}

export function InviteList({ onOpen }: { onOpen: (e: CalendarEvent) => void }) {
  const w = useWrite();
  if (!w || w.invites.length === 0) return null;
  return (
    <section className="wr-inv" aria-label="Needs your reply">
      <div className="wr-inv-h">Needs your reply <span>{w.invites.length}</span></div>
      {w.invites.map((e) => {
        const d = new Date(e.start);
        const waiting = waitingFor(w, e);
        return (
          <div key={eventKey(e)} className="wr-ir">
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
                      onClick={() => w.reply(e, a, e.recurringEventId ? 'following' : 'this')}
                    >{waiting === a ? '…' : MARK[a]}</button>
                  ))}
                </span>
              )}
            </div>
            <ReplyProblem event={e} />
          </div>
        );
      })}
    </section>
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
  return (
    <div className="wr-toast wr-wait" role="status" onKeyDown={(e) => e.stopPropagation()}>
      <div className="wr-w1">
        <span>Sending {x.label}</span>
        {x.answer !== 'accepted' && !x.noting && <button onClick={w.startNote}>Add a note</button>}
        <button onClick={w.undoReply}>Undo</button>
      </div>
      {x.noting ? (
        <div className="wr-w2">
          <input
            autoFocus placeholder="Note to the organizer" aria-label="Note to the organizer" maxLength={500} value={note}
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
