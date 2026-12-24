// Replying to an invite: the buttons in the event popover, the list of what
// still needs a reply, and the bar that waits before anything is sent.
import { useEffect, useRef, useState } from 'react';
import type { CalendarEvent } from '@shared/types';
import { ANSWER_WORD, asAccount, type InviteAnswer } from '@shared/calendarWrite';
import { UNDO_MS, eventKey, useWrite, type CalendarWrite, type ReplyError } from '../calendarWrite';
import { DOW_SHORT, MONTH_SHORT, formatTime } from '../dates';

const ANSWERS: InviteAnswer[] = ['accepted', 'tentative', 'declined'];
const MARK: Record<InviteAnswer, string> = { accepted: '✓', tentative: '?', declined: '✕' };

const waitingFor = (w: CalendarWrite, e: CalendarEvent): InviteAnswer | undefined =>
  w.sending.get(eventKey(e)) ?? (w.pending && eventKey(w.pending.event) === eventKey(e) ? w.pending.answer : undefined);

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

/** Why only one date of a series is written here, and where all of them are. */
export function WholeSeries({ event, text = 'yCal answers this date only.', link: label = 'Answer the whole series in Google Calendar' }: { event: CalendarEvent; text?: string; link?: string }) {
  const w = useWrite()!;
  if (!event.recurringEventId) return null;
  const email = w.accounts.find((a) => a.id === event.accountId)?.email;
  const link = event.htmlLink && email ? asAccount(event.htmlLink, email) : event.htmlLink;
  return (
    <div className="wr-series">
      {text}{' '}
      {link && <button onClick={() => window.open(link, '_blank', 'noopener')}>{label}</button>}
    </div>
  );
}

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
  const waiting = waitingFor(w, event);
  return (
    <div className="wr-reply">
      <ReplyProblem err={w.errors.get(eventKey(event))} />
      <div className="wr-btns" role="group" aria-label="Your reply">
        {ANSWERS.map((a) => (
          <button
            key={a}
            disabled={!!waiting}
            aria-pressed={event.rsvp === a}
            className={event.rsvp === a ? 'on' : ''}
            onClick={() => w.reply(event, a)}
          >{waiting !== a ? ANSWER_WORD[a] : w.sending.has(eventKey(event)) ? 'Sending…' : 'Waiting…'}</button>
        ))}
      </div>
      {w.organizes(event) && <div className="wr-series">Your own answer only: the meeting stays on, and no guest is emailed.</div>}
      <WholeSeries event={event} />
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
  const d = new Date(e.start);
  const waiting = waitingFor(w, e);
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
                key={a} className="tip" data-tip={ANSWER_WORD[a]} aria-label={`${ANSWER_WORD[a]}: ${e.title}`} disabled={!!waiting}
                onClick={() => w.reply(e, a)}
              >{waiting === a ? '…' : MARK[a]}</button>
            ))}
          </span>
        )}
      </div>
      <WholeSeries event={e} />
      <ReplyProblem err={w.errors.get(eventKey(e))} />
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
        {x.answer !== 'accepted' && !x.noting && !w.organizes(x.event) && <button onClick={w.startNote}>Add a note</button>}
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
