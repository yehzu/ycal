import { PopoverIntents } from './IntentsUI';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type {
  CalendarEvent, CalendarSummary, AccountSummary, MeetingArchiveSummary,
  MeetingArtifactKind, RecentRecording, RecordingStatus,
} from '@shared/types';
import { DOW_LONG, MONTH_NAMES, formatTimeFull, ordinal } from '../dates';
import { rsvpClass, rsvpLabel } from '../rsvp';
import { avatarBg, initials } from './MacTitleBar';
import { DescriptionHTML } from './DescriptionHTML';
import { MergeBadge } from './MergeBadge';
import { PopoverAttendees } from './PopoverAttendees';
import { TranscriptSheet } from './TranscriptSheet';
import { Icon } from './Icon';
import { showsNoSound, whyNoSound } from '@shared/heardSound';
import { missingNow } from '@shared/systemAudioGap';
import { PopoverReply } from './InviteReply';
import { useWrite } from '../calendarWrite';

interface TranscriptRequest {
  transcriptFile: string | null;
  audioFile: string | null;
  accountId: string | null;
}

interface Props {
  event: CalendarEvent;
  anchorRect: DOMRect | null;
  calendars: CalendarSummary[];
  accounts: AccountSummary[];
  onClose: () => void;
  // Auto-record setting from app state. Used to render a "Will auto-record"
  // hint on events that match the trigger criteria but haven't started yet.
  autoRecord: boolean;
  // Jump to the Notes view for this event's recorded minutes.
  onOpenNotes: (eventId: string) => void;
}

export function EventPopover({
  event, anchorRect, calendars, accounts, onClose, autoRecord, onOpenNotes,
}: Props) {
  const ref = useRef<HTMLDivElement | null>(null);
  const write = useWrite();
  const answerable = !!write?.canAnswer(event);
  const noEdit = write?.whyNotEdit(event) ?? null;
  // The reply part grows (which dates? an error): keep the popover on screen.
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!answerable || !el) return undefined;
    const o = new ResizeObserver(() => setHeight(el.offsetHeight));
    o.observe(el);
    return () => o.disconnect();
  }, [answerable]);
  const [pos, setPos] = useState({ top: 0, left: 0 });
  // Recording state for this specific event. Three sources:
  //   1. In-memory recordings (recording/processing/done/failed within
  //      the 30 min retention window) — primary, drives the elapsed-
  //      time counter + Stop button.
  //   2. On-disk recent recordings — surfaces past meeting notes that
  //      have aged out of the in-memory map (older than 30 min).
  //      Matching is by event id encoded in the filename.
  //   3. Re-process button — re-runs post-meet.sh on an existing m4a
  //      using the user's current model + prompt; status flows back
  //      through (1) for live progress.
  const [recording, setRecording] = useState<RecordingStatus | null>(null);
  const [pastRec, setPastRec] = useState<RecentRecording | null>(null);
  const [driveArchive, setDriveArchive] = useState<MeetingArchiveSummary | null>(null);
  // True while the Drive probe (below) is in flight. The list call can
  // take a couple of seconds on cold Drive caches, and without this hint
  // the popover looks like "no recording" until the response lands.
  const [driveLoading, setDriveLoading] = useState<boolean>(true);
  // Inline transcript reader (slide-in sheet). Opened from the
  // RecordingRow's "Transcript" button. Replaces the previous behavior
  // of shelling out to TextEdit; the sheet exposes selection-based
  // correction that writes into the glossary.
  const [transcript, setTranscript] = useState<TranscriptRequest | null>(null);
  const [, setNow] = useState<number>(Date.now());
  useEffect(() => {
    let cancelled = false;
    const refresh = async (): Promise<void> => {
      const [active, recent] = await Promise.all([
        window.ycal.recorderList(),
        window.ycal.recorderListRecent(50),
      ]);
      if (cancelled) return;
      setRecording(active.find((r) => r.eventId === event.id) ?? null);
      setPastRec(recent.find((r) => r.eventId === event.id) ?? null);
    };
    void refresh();
    const off = window.ycal.onRecorderStatusChanged((list) => {
      setRecording(list.find((r) => r.eventId === event.id) ?? null);
      // A status transition (typically done/failed) means a file may
      // have just landed or been overwritten — re-scan disk too.
      void window.ycal.recorderListRecent(50).then((recent) => {
        if (!cancelled) setPastRec(recent.find((r) => r.eventId === event.id) ?? null);
      });
    });
    return () => { cancelled = true; off(); };
  }, [event.id]);

  // Probe Drive ONCE per event open for an existing archive. This is
  // cheap (one Drive list per account) but not free — debounce by
  // gating on the event id and only firing when the popover is
  // actually visible. The archive is the source of truth for past
  // recordings: it survives across Macs, while pastRec on disk only
  // exists on the machine that did the recording.
  useEffect(() => {
    let cancelled = false;
    setDriveLoading(true);
    void window.ycal.meetingArchiveList({
      eventId: event.id,
      accountId: event.accountId,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.archives.length > 0) {
        setDriveArchive(res.archives[0]);
      } else {
        setDriveArchive(null);
      }
      setDriveLoading(false);
    });
    return () => { cancelled = true; };
  }, [event.id, event.accountId]);
  useEffect(() => {
    if (recording?.state !== 'recording') return undefined;
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [recording?.state]);

  useLayoutEffect(() => {
    if (!anchorRect || !ref.current) return;
    const a = anchorRect;
    const p = ref.current.getBoundingClientRect();
    const margin = 12;
    const topMin = 60; // below the 52px toolbar
    // B redesign: open beside the event — right side first, left side when
    // it doesn't fit; fall back to below/above for very wide anchors.
    let left: number;
    let top = a.top;
    if (a.right + 8 + p.width <= window.innerWidth - margin) {
      left = a.right + 8;
    } else if (a.left - 8 - p.width >= margin) {
      left = a.left - 8 - p.width;
    } else {
      left = Math.max(margin, Math.min(window.innerWidth - p.width - margin, a.left + a.width / 2 - p.width / 2));
      top = a.bottom + 8;
    }
    if (top + p.height > window.innerHeight - margin) {
      top = window.innerHeight - margin - p.height;
    }
    top = Math.max(topMin, top);
    setPos({ top, left });
  }, [anchorRect, height]);

  const cal = calendars.find((c) => c.id === event.calendarId);
  const startD = new Date(event.allDay ? event.start + 'T00:00:00' : event.start);
  const endD = new Date(event.end);
  const merged = event.mergedFrom && event.mergedFrom.length > 1 ? event.mergedFrom : null;
  const rc = rsvpClass(event);
  const rLabel = rsvpLabelEn(event.rsvp);
  const whenText = `${DOW_LONG[startD.getDay()]}, ${MONTH_NAMES[startD.getMonth()]} ${ordinal(startD.getDate())}`
    + (event.allDay ? '' : `\n${formatTimeFull(startD)} – ${formatTimeFull(endD)}`);
  const hasNotes = !!pastRec || !!driveArchive || recording?.state === 'done';
  const transcriptReq: TranscriptRequest | null = pastRec?.transcriptFile
    ? { transcriptFile: pastRec.transcriptFile, audioFile: pastRec.audioFile, accountId: event.accountId }
    : driveArchive?.hasTranscript
      ? { transcriptFile: null, audioFile: null, accountId: driveArchive.accountId }
      : null;
  const isRecording = recording?.state === 'recording';

  const openInGoogle = () => {
    if (event.htmlLink) {
      // Renderer can't shell.openExternal directly; fall back to window.open
      // which Electron will route via the will-frame-navigate handler. Since
      // we set CSP connect-src to 'self', a plain anchor is safer.
      window.open(event.htmlLink, '_blank', 'noopener');
    }
  };

  return (
    <>
      <div className="popover-backdrop" onClick={onClose} />
      <div
        className="popover b-pop"
        ref={ref}
        style={{ top: pos.top, left: pos.left, ['--cal' as never]: event.color }}
      >
        <div className="b-ph">
          <i style={{ background: event.color }} />
          <div className="b-ph-t">
            <div className={'pp-title' + (rc ? ' ' + rc : '')}>{event.title}</div>
            <div className="b-pw">{whenText}</div>
          </div>
          <button className="b-ico sm tip" data-tip="Close  Esc" onClick={onClose} aria-label="Close">
            <Icon name="x" size={13} />
          </button>
        </div>
        <div className="pp-scroll">
        <div className="b-prs">
          {event.location && (
            <div className="b-pr2"><span className="pi"><Icon name="pin" size={14} /></span>
              <span className="b-loc">{event.location}</span></div>
          )}
          {event.meetUrl && (
            <div className="b-pr2"><span className="pi"><Icon name="video" size={14} /></span>
              <span>
                <a
                  className="pp-meet b-meet"
                  href={'https://' + event.meetUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(ev) => ev.stopPropagation()}
                >
                  {event.meetLabel || 'Google Meet'}
                </a>
                {isRecording && <span className="b-recd tip" data-tip="Recording"><Icon name="rec" size={12} /></span>}
              </span>
            </div>
          )}
          <PopoverIntents event={event} />
          <RecordingRow
            event={event}
            recording={recording}
            pastRec={pastRec}
            driveArchive={driveArchive}
            driveLoading={driveLoading}
            autoRecord={autoRecord}
            onOpenTranscript={setTranscript}
            onOpenNotes={onOpenNotes}
          />
          {event.attendees && event.attendees.length > 0 && (
            <div className="b-pr2 b-ppl"><span className="pi"><Icon name="ppl" size={14} /></span>
              <div style={{ minWidth: 0, flex: 1 }}><PopoverAttendees attendees={event.attendees} /></div>
            </div>
          )}
          <div className="b-pr2"><span className="pi"><Icon name="cal" size={14} /></span>
            <span>
              {cal ? cal.name : '—'}
              {merged && (
                <span
                  className="b-also tip"
                  data-tip={'Also on ' + merged.slice(1)
                    .map((m) => calendars.find((cc) => cc.id === m.calendarId)?.name ?? m.calendarId)
                    .join(', ')}
                >
                  <Icon name="merge" size={12} />{merged.length - 1}
                </span>
              )}
            </span>
          </div>
          {event.description && (
            <div className="b-pr2"><span className="pi"><Icon name="note" size={14} /></span>
              <span style={{ minWidth: 0, flex: 1 }}><DescriptionHTML html={event.description} /></span>
            </div>
          )}
        </div>
        </div>
        <div className="pp-actions b-pa">
          {hasNotes && (
            <button className="b-ico tip" data-tip="View minutes" onClick={() => onOpenNotes(event.id)} aria-label="View minutes">
              <Icon name="doc" />
            </button>
          )}
          {transcriptReq && (
            <button className="b-ico tip" data-tip="Transcript" onClick={() => setTranscript(transcriptReq)} aria-label="Transcript">
              <Icon name="lines" />
            </button>
          )}
          {write?.mayWrite(event.accountId) && (
            <button
              className={`b-ico tip${noEdit ? ' wr-noedit' : ''}`} data-tip={noEdit ?? 'Edit'} aria-disabled={!!noEdit} aria-label={noEdit ? `Edit: ${noEdit}` : 'Edit'}
              onClick={() => { if (!noEdit) { onClose(); write.openEdit(event, anchorRect); } }}
            >
              <Icon name="note" />
            </button>
          )}
          {event.htmlLink && (
            <button className="b-ico tip" data-tip="Open in Google" onClick={openInGoogle} aria-label="Open in Google">
              <Icon name="ext" />
            </button>
          )}
          {rLabel && write?.organizes(event) && <span className="wr-org">You’re the organizer</span>}
          {rLabel && !(answerable && write?.mayWrite(event.accountId)) && (
            <span className={'b-rsvp ' + (rc ?? 'rsvp-accepted')}>{rLabel}</span>
          )}
        </div>
        <PopoverReply event={event} />
      </div>
      {transcript && (
        <TranscriptSheet
          event={event}
          transcriptFile={transcript.transcriptFile}
          audioFile={transcript.audioFile}
          accountId={transcript.accountId}
          onClose={() => setTranscript(null)}
        />
      )}
    </>
  );
}

function rsvpLabelEn(r: CalendarEvent['rsvp']): string | null {
  switch (r) {
    case 'accepted': return 'Accepted';
    default: return rsvpLabel(r);
  }
}

// Open a Drive-stored meeting artifact by id + kind. Downloads to the
// local cache if needed, then routes through recorderOpenFile (which
// safeRecordingPath has been widened to allow meeting-cache paths).
// Fire-and-forget; errors surface as alerts so the user knows a Drive
// failure (network / auth) is the reason nothing opened.
async function openFromDrive(
  eventId: string,
  accountId: string | null,
  kind: MeetingArtifactKind,
): Promise<void> {
  const res = await window.ycal.meetingArchiveFetch({
    eventId,
    accountId: accountId ?? null,
    kind,
  });
  if (!res.ok) {
    window.alert(`Couldn't open ${kind} from Drive: ${res.error}`);
    return;
  }
  await window.ycal.recorderOpenFile(res.path);
}

// Renders a "Recording" row in the popover that adapts to four states:
//   * recording  → red dot + MM:SS elapsed + Stop button
//   * processing → "Transcribing…" hint
//   * uploading  → "Uploading to Drive…" hint
//   * done       → "Notes ready · Open notes" (local or Drive)
//   * future + auto-record on + qualifies → "Will auto-record" hint
// When pastRec is absent but driveArchive is present (case: this Mac
// didn't do the recording — another Mac did, and we pulled the archive
// via Drive), we still surface Notes/Transcript/Audio buttons backed
// by on-demand fetches.
function RecordingRow({
  event, recording, pastRec, driveArchive, driveLoading, autoRecord, onOpenTranscript,
  onOpenNotes,
}: {
  event: CalendarEvent;
  recording: RecordingStatus | null;
  pastRec: RecentRecording | null;
  driveArchive: MeetingArchiveSummary | null;
  driveLoading: boolean;
  autoRecord: boolean;
  onOpenTranscript: (req: TranscriptRequest) => void;
  onOpenNotes: (eventId: string) => void;
}) {
  // The "View minutes →" button — present whenever this event has an
  // editorial note to read (a finished local recording or a Drive archive).
  // Opens the Notes view focused on this meeting.
  const minutesBtn = (
    <button
      className="pp-btn pp-btn-strong"
      onClick={() => onOpenNotes(event.id)}
      style={{ padding: '2px 10px', fontSize: 12 }}
      title="Open the editorial minutes for this meeting"
    >
      View minutes →
    </button>
  );
  // Set aside as silent: said here for good, not only while the recorder
  // remembers it.
  const silentFile = recording ? (recording.state === 'failed' && recording.noSound ? recording.audioFile : undefined)
    : pastRec && showsNoSound(pastRec) && !driveArchive?.hasTranscript ? pastRec.audioFile : undefined;
  if (silentFile) {
    return (
      <div className="pp-row b-pr2">
        <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
        <span className="v" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ color: '#c4451a' }} title={recording?.error ?? (pastRec?.noSound?.repeated ? `${whyNoSound(pastRec.noSound).title} ${whyNoSound(pastRec.noSound).text} The audio is on this Mac.` : 'Nobody was heard in this recording, so it was not transcribed or uploaded. The audio is on this Mac.')}>
            ✗ No sound · not transcribed
          </span>
          <button
            className="pp-btn"
            onClick={() => { void window.ycal.recorderReprocess({ eventId: event.id, audioFile: silentFile, title: event.title, accountId: event.accountId }); }}
            style={{ padding: '2px 10px', fontSize: 12 }}
          >
            Transcribe anyway
          </button>
          {minutesBtn}
        </span>
      </div>
    );
  }
  if (recording) {
    if (recording.state === 'recording') {
      const elapsedSec = Math.max(0, Math.floor((Date.now() - recording.startedAt) / 1000));
      const mm = Math.floor(elapsedSec / 60);
      const ss = elapsedSec % 60;
      // Health-monitor flag from main process — set when bytes/sec on
      // the in-flight m4a stays below the silence threshold across a
      // 60s rolling window. Show ⚠ + tooltip so the user can intervene
      // mid-meeting (wake the Mac, disable Low Power Mode, switch mic).
      const silent = (recording.silentSeconds ?? 0) >= 60;
      const missing = missingNow(recording);
      return (
        <div className="pp-row b-pr2">
          <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
          <span className="v" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span
              style={{
                color: silent || missing ? '#b58605' : '#c4451a',
                fontVariantNumeric: 'tabular-nums',
              }}
              title={silent
                ? `No audio detected for ${recording.silentSeconds}s. Check mic / disable Low Power Mode.`
                : missing?.long}
            >
              {silent || missing ? '⚠' : '●'} {mm}:{String(ss).padStart(2, '0')}
              {silent ? ' · silent?' : missing ? ` · ${missing.short}` : ''}
            </span>
            <button
              className="pp-btn"
              onClick={() => { void window.ycal.recorderStop(recording.eventId); }}
              style={{ padding: '2px 10px', fontSize: 12 }}
            >
              Stop
            </button>
          </span>
        </div>
      );
    }
    if (recording.state === 'processing') {
      return (
        <div className="pp-row b-pr2">
          <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
          <span className="v" style={{ opacity: 0.75 }}>⋯ Transcribing…</span>
        </div>
      );
    }
    if (recording.state === 'uploading') {
      return (
        <div className="pp-row b-pr2">
          <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
          <span className="v" style={{ opacity: 0.75 }}>↑ Uploading to Drive…</span>
        </div>
      );
    }
    if (recording.state === 'done') {
      const uploaded = recording.uploadedKinds ?? [];
      const onDrive = uploaded.length > 0;
      return (
        <div className="pp-row b-pr2">
          <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
          <span className="v" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span title={onDrive ? `On Drive: ${uploaded.join(', ')}` : 'Local only'}>
              ✓ Done{onDrive ? ' · Drive ✓' : ''}
            </span>
            {minutesBtn}
          </span>
          {recording.warning && (
            <span
              className="v"
              style={{ marginTop: 4, color: '#9a6a1a', fontSize: 11.5, display: 'block' }}
              title={recording.warning}
            >
              ⚠ {recording.warning}
            </span>
          )}
        </div>
      );
    }
    if (recording.state === 'failed') {
      // Show the error briefly + an unconditional "Try again" path so a
      // botched recording doesn't park itself on the popover for the
      // full 30 min in-memory retention. Also surface the m4a if
      // ffmpeg got far enough to write one before failing — at minimum
      // the audio is salvageable even when transcription died.
      return (
        <div className="pp-row b-pr2">
          <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
          <span
            className="v"
            style={{
              display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap',
              color: '#c4451a',
            }}
          >
            <span title={recording.error ?? 'failed'}>
              ✗ {recording.error ? recording.error.slice(0, 60) : 'failed'}
            </span>
            <button
              className="pp-btn"
              onClick={() => { void window.ycal.recorderStart(event); }}
              style={{ padding: '2px 10px', fontSize: 12 }}
            >
              Try again
            </button>
            {recording.audioFile && (
              <button
                className="pp-btn"
                onClick={() => { void window.ycal.recorderOpenFile(recording.audioFile!); }}
                style={{ padding: '2px 10px', fontSize: 12 }}
              >
                Audio
              </button>
            )}
          </span>
        </div>
      );
    }
  }

  // Past recording on disk (in-memory status has aged out). Surface
  // the same Open buttons as the done state PLUS a Re-process action
  // for users who've changed model / prompt and want to regenerate
  // the transcript + note from the existing audio.
  if (pastRec) {
    const driveAcct = driveArchive?.accountId ?? event.accountId ?? null;
    return (
      <div className="pp-row b-pr2">
        <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
        <span className="v" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span title={driveArchive ? 'Mirrored to Drive' : driveLoading ? 'Checking Drive…' : 'Local only'}>
            ✓ Recorded{driveArchive ? ' · Drive ✓' : driveLoading ? ' · ⋯' : ''}
          </span>
          {minutesBtn}
        </span>
      </div>
    );
  }

  // No local recording on this Mac, but the Drive archive has files —
  // this is the "another Mac did the recording, I'm reading the notes
  // here" case. Wire each button to fetch-then-open via the Drive
  // cache so the user doesn't notice the difference.
  if (driveArchive && (driveArchive.hasSummary || driveArchive.hasTranscript || driveArchive.hasAudio)) {
    const acct = driveArchive.accountId;
    return (
      <div className="pp-row b-pr2">
        <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
        <span className="v" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span title="Pulled from another Mac via Drive">✓ Drive</span>
          {minutesBtn}
        </span>
      </div>
    );
  }

  // Drive probe still in flight on a past meeting that could plausibly
  // have a recording from another Mac. Surface a loading hint so the
  // popover doesn't look stuck on "no recording" for the few seconds
  // the Drive list takes to come back.
  if (driveLoading && event.meetUrl && !event.allDay && Date.parse(event.end) <= Date.now()) {
    return (
      <div className="pp-row b-pr2">
        <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
        <span className="v" style={{ opacity: 0.6 }}>⋯ Checking Drive…</span>
      </div>
    );
  }

  // No in-memory recording AND nothing on disk yet — offer a "Start
  // now" button for any event that's recordable (has a video link,
  // not declined, not all-day, still has time left). When the user is
  // sitting in a meeting early and wants to capture it before its
  // scheduled start, this is the entry point. Tag on a "Will auto-
  // record at <time>" hint when the event is future AND the user has
  // the auto-record toggle on, so they understand they don't HAVE to
  // click — yCal would do it for them in N minutes anyway.
  const canStart = !!event.meetUrl
    && event.rsvp !== 'declined'
    && !event.allDay
    && Date.parse(event.end) > Date.now();
  if (!canStart) return null;
  const willAuto = autoRecord && Date.parse(event.start) > Date.now();
  const startTime = new Date(event.start).toLocaleTimeString(undefined, {
    hour: 'numeric', minute: '2-digit',
  });
  return (
    <div className="pp-row b-pr2">
      <span className="pi b-rec-ic"><Icon name="rec" size={14} /></span>
      <span className="v" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <button
          className="pp-btn"
          onClick={() => { void window.ycal.recorderStart(event); }}
          style={{ padding: '2px 12px', fontSize: 12 }}
        >
          Start now
        </button>
        {willAuto && (
          <span style={{ opacity: 0.65, fontSize: 12 }}>
            (auto at {startTime})
          </span>
        )}
      </span>
    </div>
  );
}
