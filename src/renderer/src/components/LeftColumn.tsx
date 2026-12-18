import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AccountSummary, CalendarEvent, CalendarSummary, MeetingNoteSummary,
} from '@shared/types';
import {
  DOW_NARROW, DOW_SHORT, MONTH_SHORT, addDays, fmtDate, formatTime, sameYMD,
} from '../dates';
import { eventTouchesDay } from '../multiday';
import { calKey } from '../store';
import { type CalRole, type CalRoles, ROLE_OPTIONS } from '../calRoles';
import type { NotesStore } from '../notes';
import { avatarBg, initials } from './MacTitleBar';
import { CalListPrefsMenu } from './CalListPrefsMenu';
import { Icon } from './Icon';
import { effectiveNote } from './NotesView';
import type { IntentsStore } from '../intents';
import { AddIntentEntry, IntentInbox } from './IntentsUI';
import { monthGridRows, monthGridStart, startOfWeekOn, weekdayOrder } from '@shared/weekStart';

// B-redesign left column (340px, every view): mini month → calendar legend →
// meeting notes. Replaces the old Sidebar (Almanac / Bill of Fare / Calendars).


interface Props {
  today: Date;
  anchor: Date;
  selected: Date;
  setAnchor: (d: Date) => void;
  setSelected: (d: Date) => void;
  accounts: AccountSummary[];
  accountsActive: Record<string, boolean>;
  calendars: CalendarSummary[];
  calVisible: Record<string, boolean>;
  toggleCal: (key: string) => void;
  calRoles: CalRoles;
  setCalRole: (key: string, role: CalRole) => void;
  hideReadOnly: boolean;
  setHideReadOnly: (v: boolean) => void;
  hideDisabledCals: boolean;
  setHideDisabledCals: (v: boolean) => void;
  events: CalendarEvent[];
  weekStart: number;
  notes: NotesStore;
  // Lower half content: in the notes view it's the meeting list that drives
  // the document on the right; elsewhere it follows the selected event.
  mode: 'calendar' | 'notes';
  selectedEvent: CalendarEvent | null;
  onClearEvent: () => void;
  notesSelectedId: string | null;
  onPickNote: (id: string) => void;
  onOpenNotes: (eventId: string) => void;
  // Intents: with intents, the Notes list IS the inbox; without, the list
  // is unchanged and only the "+ Intent" entry is added.
  intents?: IntentsStore;
  // A modal / popover is open: the inbox must not take keys.
  keysSuspended?: boolean;
}

export function LeftColumn(p: Props) {
  return (
    <aside className="b-left">
      <div className="b-mmw">
        <BMiniMonth
          today={p.today}
          anchor={p.anchor}
          selected={p.selected}
          onPick={(d) => { p.setSelected(d); p.setAnchor(d); }}
          events={p.events}
          weekStart={p.weekStart}
        />
        <Legend {...p} />
      </div>
      <div className="b-notes">
        {p.intents && !p.intents.hasIntents && !(p.mode !== 'notes' && p.selectedEvent) && (
          <AddIntentEntry store={p.intents} />
        )}
        {p.intents?.hasIntents && (p.mode === 'notes' || !p.selectedEvent) ? (
          <IntentInbox
            store={p.intents}
            notes={p.notes}
            selectedNoteId={p.mode === 'notes' ? p.notesSelectedId : null}
            onOpenNote={p.mode === 'notes' ? p.onPickNote : p.onOpenNotes}
            suspended={!!p.keysSuspended}
            now={p.today}
          />
        ) : p.mode === 'notes' ? (
          <RecentNotes notes={p.notes} selectedId={p.notesSelectedId} onPick={p.onPickNote} />
        ) : p.selectedEvent ? (
          <EventNotePane
            event={p.selectedEvent}
            notes={p.notes}
            onClose={p.onClearEvent}
            onExpand={() => p.onOpenNotes(p.selectedEvent!.id)}
          />
        ) : (
          <RecentNotes notes={p.notes} selectedId={null} onPick={p.onOpenNotes} />
        )}
      </div>
    </aside>
  );
}

// ── mini month ─────────────────────────────────────────────────────────────
function BMiniMonth({
  today, anchor, selected, onPick, events, weekStart,
}: {
  today: Date; anchor: Date; selected: Date;
  onPick: (d: Date) => void; events: CalendarEvent[]; weekStart: number;
}) {
  // No header and no paging of its own — it follows the toolbar's month.
  const gridStart = monthGridStart(anchor, weekStart);
  const rows = monthGridRows(anchor, weekStart);
  const weeks = Array.from({ length: rows }, (_, w) => addDays(gridStart, w * 7));
  // The tinted row is the week the main view is showing.
  const curWeek = fmtDate(startOfWeekOn(anchor, weekStart));
  const has = useMemo(() => {
    const set = new Set<string>();
    const end = addDays(gridStart, rows * 7);
    for (const e of events) {
      for (let d = gridStart; d < end; d = addDays(d, 1)) {
        if (eventTouchesDay(e, d)) set.add(fmtDate(d));
      }
    }
    return set;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, gridStart.getTime(), rows]);
  return (
    <table className="b-mm">
      <thead>
        <tr>{weekdayOrder(weekStart).map((i) => <th key={i}>{DOW_NARROW[i]}</th>)}</tr>
      </thead>
      <tbody>
        {weeks.map((ws) => (
          <tr key={fmtDate(ws)} className={fmtDate(ws) === curWeek ? 'wk' : ''}>
            {Array.from({ length: 7 }, (_, i) => {
              const d = addDays(ws, i);
              const k = fmtDate(d);
              const cls = [];
              if (d.getMonth() !== anchor.getMonth()) cls.push('o');
              if (sameYMD(d, today)) cls.push('t');
              if (sameYMD(d, selected)) cls.push('sel');
              return (
                <td key={k} className={cls.join(' ')} onClick={() => onPick(d)}>
                  <span>{d.getDate()}</span>
                  {has.has(k) && <u />}
                </td>
              );
            })}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ── calendar legend ────────────────────────────────────────────────────────
function Legend(p: Props) {
  const [open, setOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const groups = p.accounts
    .filter((a) => p.accountsActive[a.id])
    .map((a) => ({
      account: a,
      cals: p.calendars.filter((c) => c.accountId === a.id)
        .filter((c) => !(p.hideDisabledCals && !p.calVisible[calKey(c.accountId, c.id)])),
    }))
    .filter((g) => g.cals.length > 0);

  useEffect(() => {
    if (!menuFor) return;
    const close = () => setMenuFor(null);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [menuFor]);

  const dotCls = (k: string): string => {
    const role = p.calRoles[k] ?? 'normal';
    const cls = ['b-dot'];
    if (!p.calVisible[k]) cls.push('off');
    if (role === 'subscribed') cls.push('ro');
    if (role === 'teamOoo') cls.push('tm');
    if (role === 'holiday') cls.push('hol');
    return cls.join(' ');
  };

  if (groups.length === 0) return null;

  return (
    <div className="b-lg">
      {!open ? (
        <div className="b-lg1">
          {groups.map((g) => (
            <div key={g.account.id} className="b-lga">
              {g.cals.map((c) => {
                const k = calKey(c.accountId, c.id);
                return (
                  <button
                    key={k}
                    className={dotCls(k) + ' tip'}
                    style={{ ['--c' as never]: c.color }}
                    data-tip={c.name}
                    aria-label={c.name}
                    aria-pressed={!!p.calVisible[k]}
                    onClick={() => p.toggleCal(k)}
                  />
                );
              })}
            </div>
          ))}
          <button className="b-ico sm b-lgx tip" data-tip="Show calendars" onClick={() => setOpen(true)} aria-label="Show calendars">
            <Icon name="chev" size={14} />
          </button>
        </div>
      ) : (
        <div className="b-lgo">
          {groups.map((g) => (
            <div key={g.account.id} className="b-lgg">
              <div className="b-lgh">
                <span className="b-av sm" style={{ background: avatarBg(g.account.id) }}>{initials(g.account)}</span>
                <span className="em">{g.account.name ?? g.account.email}</span>
              </div>
              {g.cals.map((c) => {
                const k = calKey(c.accountId, c.id);
                const role: CalRole = p.calRoles[k] ?? 'normal';
                return (
                  <div key={k} className={'b-lgr' + (p.calVisible[k] ? '' : ' off')}>
                    <button className="b-lgr-main" onClick={() => p.toggleCal(k)}>
                      <i className={dotCls(k)} style={{ ['--c' as never]: c.color }} />
                      <span>{c.name}</span>
                    </button>
                    <button
                      className="b-ico xs tip"
                      data-tip="Display as"
                      aria-label="Display as"
                      onClick={(ev) => { ev.stopPropagation(); setMenuFor(menuFor === k ? null : k); }}
                    >⋯</button>
                    {menuFor === k && (
                      <div className="cal-menu b-cal-menu" onClick={(ev) => ev.stopPropagation()}>
                        {ROLE_OPTIONS.map(([rk, label]) => (
                          <button
                            key={rk}
                            className={'cal-menu-item ' + (role === rk ? 'on' : '')}
                            onClick={() => { p.setCalRole(k, rk); setMenuFor(null); }}
                          >
                            <span className="check">{role === rk ? '✓' : ''}</span>
                            {label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
          <div className="b-lgf">
            <CalListPrefsMenu
              hideReadOnly={p.hideReadOnly}
              setHideReadOnly={p.setHideReadOnly}
              hideDisabledCals={p.hideDisabledCals}
              setHideDisabledCals={p.setHideDisabledCals}
              accountsActive={p.accountsActive}
              calendars={p.calendars}
              calVisible={p.calVisible}
              calRoles={p.calRoles}
            />
            <button className="b-ico sm tip" data-tip="Hide calendars" onClick={() => setOpen(false)} aria-label="Hide calendars">
              <span className="rot180"><Icon name="chev" size={14} /></span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── notes: recent list ─────────────────────────────────────────────────────
function noteColor(hue: number): string {
  return `hsl(${hue} 32% 42%)`;
}

function fmtGroupDate(d: string): string {
  const dt = new Date(d + 'T00:00:00');
  if (Number.isNaN(dt.getTime())) return d;
  return `${DOW_SHORT[dt.getDay()]}, ${MONTH_SHORT[dt.getMonth()]} ${dt.getDate()}`;
}

function RecentNotes({
  notes, selectedId, onPick,
}: { notes: NotesStore; selectedId: string | null; onPick: (id: string) => void }) {
  const groups = useMemo(() => {
    const sorted = [...notes.summaries].sort((a, b) =>
      b.date.localeCompare(a.date) || (b.startedAt ?? 0) - (a.startedAt ?? 0));
    const out: Array<{ date: string; items: MeetingNoteSummary[] }> = [];
    for (const n of sorted) {
      const last = out[out.length - 1];
      if (!last || last.date !== n.date) out.push({ date: n.date, items: [n] });
      else last.items.push(n);
    }
    return out;
  }, [notes.summaries]);
  if (notes.loading && groups.length === 0) return <div className="b-rlist-empty">Loading meetings…</div>;
  if (groups.length === 0) return <div className="b-rlist-empty">No recorded meetings yet.</div>;
  return (
    <div className="b-rlist">
      {groups.map((g) => (
        <div key={g.date}>
          <div className="b-rg">{fmtGroupDate(g.date)}</div>
          {g.items.map((n) => {
            const ov = notes.overlay.notes[n.id];
            const st = n.startedAt ? new Date(n.startedAt) : null;
            return (
              <button
                key={n.id}
                className={'b-ri' + (n.id === selectedId ? ' on' : '')}
                onClick={() => onPick(n.id)}
              >
                <i style={{ background: noteColor(n.hue) }} />
                <span className="ttl">{ov?.title ?? n.title}</span>
                <time>{st ? formatTime(st) : ''}</time>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

// ── notes: one meeting (selected event) ────────────────────────────────────
const p2 = (n: number) => String(n).padStart(2, '0');
function mmss(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${p2(Math.floor(s / 60))}:${p2(s % 60)}`;
}

function EventNotePane({
  event, notes, onClose, onExpand,
}: {
  event: CalendarEvent;
  notes: NotesStore;
  onClose: () => void;
  onExpand: () => void;
}) {
  const [tab, setTab] = useState<'notes' | 'transcript'>('notes');
  const summary = notes.summaries.find((s) => s.id === event.id) ?? null;
  useEffect(() => {
    if (summary) void notes.ensureNote(summary.id, summary.accountId);
  }, [summary?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setTab('notes'); }, [event.id]);
  const base = summary ? notes.bases[summary.id] : undefined;
  const ov = summary ? notes.overlay.notes[summary.id] : undefined;
  const note = useMemo(() => (base ? effectiveNote(base, ov) : null), [base, ov]);

  // Inline playback through the same ycal-media stream the Notes view uses.
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const audioUrl = base?.audioFile
    ? 'ycal-media://audio/?p=' + encodeURIComponent(base.audioFile)
    : null;
  useEffect(() => { setPlaying(false); }, [event.id]);

  const d = new Date(event.allDay ? event.start + 'T00:00:00' : event.start);
  const day = `${DOW_SHORT[d.getDay()]}, ${MONTH_SHORT[d.getMonth()]} ${d.getDate()}`;
  const when = event.allDay
    ? day
    : `${day} · ${formatTime(new Date(event.start))} – ${formatTime(new Date(event.end))}`;

  const speakerName = (id: string): string =>
    note?.speakers.find((s) => s.id === id)?.name ?? id;

  // Voiceprints — same semantics as NoteDoc: confirming renames to the
  // suggestion (main learns from the rename); rejecting records it.
  const confirmVoice = (spId: string, name: string) => {
    if (!summary) return;
    notes.patchOverlay(summary.id, (c) => ({
      ...c, speakerNames: { ...(c.speakerNames || {}), [spId]: name },
    }));
  };
  const rejectVoice = (spId: string, personId: string, name: string) => {
    if (!summary) return;
    void window.ycal.voiceprintReject({ eventId: summary.id, speakerId: spId, personId }).then(() => {
      if (ov?.speakerNames?.[spId] === name) {
        notes.patchOverlay(summary.id, (c) => {
          const names = { ...(c.speakerNames || {}) };
          delete names[spId];
          return { ...c, speakerNames: names };
        });
      }
      void notes.reloadNote(summary.id, summary.accountId);
    });
  };
  const voiceFor = (spId: string) => {
    const sp = base?.speakers.find((s) => s.id === spId);
    if (!sp?.voice) return null;
    const manual = ov?.speakerNames?.[spId];
    if (manual && manual !== sp.voice.name) return null;
    if (manual === sp.voice.name) return null; // already confirmed
    return sp.voice;
  };

  const footer = (
      <div className="b-nf">
        {audioUrl && (
          <>
            <audio
              ref={audioRef}
              src={audioUrl}
              preload="none"
              onPlay={() => setPlaying(true)}
              onPause={() => setPlaying(false)}
              onEnded={() => setPlaying(false)}
            />
            <button
              className="b-ico tip"
              data-tip={playing ? 'Pause' : 'Play recording'}
              aria-label="Play recording"
              onClick={() => {
                const a = audioRef.current; if (!a) return;
                if (a.paused) void a.play().catch(() => undefined); else a.pause();
              }}
            >
              <Icon name={playing ? 'pause' : 'play'} />
            </button>
          </>
        )}
        {event.meetUrl && (
          <a className="b-ico tip" data-tip="Join Meet" href={'https://' + event.meetUrl} target="_blank" rel="noreferrer" aria-label="Join Meet">
            <Icon name="video" />
          </a>
        )}
        {summary && (
          <button className="b-ico tip" data-tip="Open in Minutes" onClick={onExpand} aria-label="Open in Minutes">
            <Icon name="expand" />
          </button>
        )}
      </div>
  );
  function renderTranscript() {
    if (!note) return null;
    return <>
            {note.segments.map((g) => {
              const v = voiceFor(g.speakerId);
              return (
                <div key={g.id} className="b-ln">
                  <time>{mmss(g.t)}</time>
                  <div>
                    <div className="b-who">
                      {speakerName(g.speakerId)}
                      {v && (
                        <span className="b-vp">
                          <Icon name="wave" size={12} />
                          <button className="b-ico xs tip" data-tip={`It's ${v.name} ✓`} onClick={() => confirmVoice(g.speakerId, v.name)} aria-label="Confirm speaker">
                            <Icon name="ok" size={12} />
                          </button>
                          <button className="b-ico xs tip" data-tip="Not them ✕" onClick={() => rejectVoice(g.speakerId, v.personId, v.name)} aria-label="Reject speaker">
                            <Icon name="no" size={12} />
                          </button>
                        </span>
                      )}
                    </div>
                    <div className="b-say" dangerouslySetInnerHTML={{ __html: g.html }} />
                  </div>
                </div>
              );
            })}
    </>;
  }
  return (
    <div className="b-np">
      <div className="b-nh">
        <div className="b-nmeta"><i style={{ background: event.color }} />{when}</div>
        <div className="b-nt">{note?.title ?? event.title}</div>
        <button className="b-ico sm b-nclose tip" data-tip="Close  Esc" onClick={onClose} aria-label="Close">
          <Icon name="x" size={13} />
        </button>
        {summary && (
          <div className="b-ntabs">
            <button className={tab === 'notes' ? 'on' : ''} onClick={() => setTab('notes')}>Minutes</button>
            <button className={tab === 'transcript' ? 'on' : ''} onClick={() => setTab('transcript')}>Transcript</button>
          </div>
        )}
      </div>
      <div className="b-nb">
        {!summary ? (
          <div className="b-nb-empty">No minutes for this meeting.</div>
        ) : !note ? (
          <div className="b-nb-empty">Loading the minutes…</div>
        ) : tab === 'notes' ? (
          <>
            {note.summary.length > 0 && (
              <section><h4>Summary</h4>{note.summary.map((t, i) => <p key={i}>{t}</p>)}</section>
            )}
            {note.decisions.length > 0 && (
              <section><h4>Decisions</h4><ul>{note.decisions.map((t, i) => <li key={i}>{t}</li>)}</ul></section>
            )}
            {note.actions.length > 0 && (
              <section>
                <h4>Action items</h4>
                <ul>{note.actions.map((a) => (
                  <li key={a.id} className={a.done ? 'done' : ''}>{a.owner ? `${a.owner}: ` : ''}{a.text}</li>
                ))}</ul>
              </section>
            )}
            {note.summary.length + note.decisions.length + note.actions.length === 0 && (
              <div className="b-nb-empty">No summary yet.</div>
            )}
            {note.segments.length > 0 && (
              <section>
                <h4>Transcript</h4>
                {renderTranscript()}
              </section>
            )}
          </>
        ) : (
          <div className="b-tr">
            {renderTranscript()}
            {note.segments.length === 0 && <div className="b-nb-empty">No transcript.</div>}
          </div>
        )}
      </div>
      {footer}
    </div>
  );
}
