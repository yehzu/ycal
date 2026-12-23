import { useEffect, useRef, useState } from 'react';
import type { AccountSummary } from '@shared/types';
import type { Coverage } from '@shared/eventsSnapshot';
import { syncedText } from '../unread';
import { MONTH_NAMES, MONTH_SHORT, addDays, addMonths, formatSyncedAt } from '../dates';
import { Icon } from './Icon';
import { avatarBg, initials } from './MacTitleBar';
import type { ViewMode } from './MainToolbar';

// The B-redesign toolbar. Replaces both the old MacTitleBar strip and the
// MainToolbar: one 52px bar whose left 340px segment lines up with the left
// column (year/month + paging), right segment = view switch, sync dot,
// search, account avatars, settings. The whole bar is the window drag region;
// interactive children opt out with `no-drag`.

interface Props {
  view: ViewMode;
  setView: (v: ViewMode) => void;
  anchor: Date;
  setAnchor: (d: Date) => void;
  goToToday: () => void;
  loading: boolean;
  online: boolean;
  covered: Coverage;       // of the days on screen
  neverSynced: string;     // calendars missing altogether, '' = none
  // Why the last sync failed (fetch error or per-calendar failures); null
  // when it succeeded. Drives the red dot + tooltip reason.
  syncError: string | null;
  accounts: AccountSummary[];
  accountsActive: Record<string, boolean>;
  onPickerOpen: () => void;
  onOpenSettings: () => void;
  onOpenSearch: () => void;
  /** The intents tab exists only once an intent does (zero intents = the 0.8.57 look). */
  showIntents?: boolean;
  /** A new event (calendarWrite.enabled); absent = no button. */
  onNewEvent?: (beside: DOMRect) => void;
}

const VIEW_LABEL: Record<ViewMode, string> = {
  month: 'month', week: 'week', day: 'day', notes: 'notes', intents: 'intents',
};
const VIEW_KEY: Record<ViewMode, string> = {
  month: 'S', week: 'D', day: 'F', notes: '', intents: '',
};

export function TopBar({
  view, setView, anchor, setAnchor, goToToday, loading, online, covered, neverSynced, syncError,
  accounts, accountsActive, onPickerOpen, onOpenSettings, onOpenSearch, showIntents = false, onNewEvent,
}: Props) {
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
  const mod = isMac ? '⌘' : '⌃';
  const [ymOpen, setYmOpen] = useState(false);

  const unit = view === 'month' ? 'month' : view === 'day' ? 'day' : 'week';
  const prevTip = unit === 'month' ? 'Previous month' : unit === 'day' ? 'Previous day' : 'Previous week';
  const nextTip = unit === 'month' ? 'Next month' : unit === 'day' ? 'Next day' : 'Next week';
  const step = (dir: -1 | 1) => {
    if (unit === 'month') setAnchor(addMonths(anchor, dir));
    else if (unit === 'week') setAnchor(addDays(anchor, 7 * dir));
    else setAnchor(addDays(anchor, dir));
  };

  const lastSyncAt = covered.syncedAt;
  // Three states: ok (green), syncing (pulse), offline/error (red).
  const lastTxt = lastSyncAt
    ? `Last synced ${formatSyncedAt(lastSyncAt)}`
    : 'Not synced yet';
  const syncState: 'ok' | 'syncing' | 'error' = !online || syncError
    ? 'error'
    : loading ? 'syncing' : 'ok';
  const syncTip = !online
    ? `Offline — showing cached data\n${lastTxt}`
    : syncError
      ? `Sync failed: ${syncError}\n${lastTxt}`
      : loading
        ? `Syncing…\n${lastTxt}`
        : lastSyncAt ? `Synced ${formatSyncedAt(lastSyncAt)}` : 'Synced';
  const active = accounts.filter((a) => accountsActive[a.id]);

  return (
    <div className="b-bar">
      <div className="b-brand">
        <button
          className="b-ym no-drag"
          onClick={() => setYmOpen((o) => !o)}
          aria-haspopup="dialog"
          aria-expanded={ymOpen}
        >
          {MONTH_NAMES[anchor.getMonth()]} {anchor.getFullYear()}
          <Icon name="chev" size={13} />
        </button>
        <div className="b-nav no-drag">
          <button className="b-ico tip" data-tip={prevTip + '  ←'} onClick={() => step(-1)} aria-label={prevTip}>
            <Icon name="chev" size={15} />
          </button>
          <button className="b-today tip" data-tip="Today  T" onClick={goToToday}>Today</button>
          <button className="b-ico tip" data-tip={nextTip + '  →'} onClick={() => step(1)} aria-label={nextTip}>
            <Icon name="chev" size={15} />
          </button>
        </div>
        {ymOpen && (
          <YearMonthPicker
            anchor={anchor}
            onPick={(y, m) => {
              // Keep the day-of-month when it exists in the target month so
              // week/day views land on a sensible date.
              const last = new Date(y, m + 1, 0).getDate();
              setAnchor(new Date(y, m, Math.min(anchor.getDate(), last)));
              setYmOpen(false);
            }}
            onClose={() => setYmOpen(false)}
          />
        )}
      </div>
      <div className="b-bar-r">
        <div className="b-seg no-drag" role="tablist">
          {(showIntents
            ? ['month', 'week', 'day', 'notes', 'intents'] as const
            : ['month', 'week', 'day', 'notes'] as const).map((v) => (
            <button
              key={v}
              role="tab"
              aria-pressed={view === v}
              className={(view === v ? 'on ' : '') + 'tip'}
              data-tip={VIEW_KEY[v] ? `${VIEW_LABEL[v]}  ${VIEW_KEY[v]}` : undefined}
              onClick={() => setView(v)}
            >
              {VIEW_LABEL[v]}
            </button>
          ))}
        </div>
        {onNewEvent && (
          <button
            className="b-ico tip no-drag" data-tip="New event" aria-label="New event"
            onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); onNewEvent(new DOMRect(r.left - 8, r.bottom + 8, 0, 0)); }}
          >
            <Icon name="plus" />
          </button>
        )}
        <div className="b-sp" />
        {!online && (
          <span className="b-offline">
            {['Offline', syncedText(covered), neverSynced].filter(Boolean).join(' · ')}
          </span>
        )}
        <span
          className={'b-sync tip no-drag ' + syncState}
          data-state={syncState}
          data-tip={syncTip}
          aria-label={syncTip}
        />
        <button className="b-ico tip no-drag" data-tip={`Search events  ${mod}K`} onClick={onOpenSearch} aria-label="Search events">
          <Icon name="search" />
        </button>
        <div className="b-avs no-drag" role="button" onClick={onPickerOpen} aria-label="Accounts">
          {active.map((a) => (
            <span
              key={a.id}
              className="b-av tip"
              style={{ background: avatarBg(a.id) }}
              data-tip={a.email}
            >
              {initials(a)}
            </span>
          ))}
          <span className="b-av add tip" data-tip={accounts.length === 0 ? 'Sign in with Google' : 'Add Google account'}>+</span>
        </div>
        <button className="b-ico tip no-drag" data-tip={`Settings  ${mod},`} onClick={onOpenSettings} aria-label="Settings">
          <Icon name="gear" />
        </button>
      </div>
    </div>
  );
}

function YearMonthPicker({
  anchor, onPick, onClose,
}: {
  anchor: Date;
  onPick: (y: number, m: number) => void;
  onClose: () => void;
}) {
  const [center, setCenter] = useState(anchor.getFullYear());
  const [year, setYear] = useState(anchor.getFullYear());
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (ev: MouseEvent) => {
      if (!ref.current) return;
      const t = ev.target as Node;
      if (ref.current.contains(t)) return;
      // The toggle button handles its own click; ignore it here so a click
      // on it closes (via toggle) rather than close-then-reopen.
      if ((t as HTMLElement).closest?.('.b-ym')) return;
      onClose();
    };
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape') onClose(); };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const years = [center - 1, center, center + 1];
  return (
    <div className="b-ymp no-drag" ref={ref} role="dialog" aria-label="Choose month">
      <div className="b-ymy">
        <button className="b-ico sm tip" data-tip="Previous year" onClick={() => { setCenter(center - 1); setYear(year - 1); }}>
          <span className="rot90"><Icon name="chev" size={14} /></span>
        </button>
        {years.map((y) => (
          <button key={y} className={y === year ? 'on' : ''} onClick={() => setYear(y)}>{y}</button>
        ))}
        <button className="b-ico sm tip" data-tip="Next year" onClick={() => { setCenter(center + 1); setYear(year + 1); }}>
          <span className="rot-90"><Icon name="chev" size={14} /></span>
        </button>
      </div>
      <div className="b-ymm">
        {Array.from({ length: 12 }, (_, m) => {
          const cur = year === anchor.getFullYear() && m === anchor.getMonth();
          return (
            <button key={m} className={cur ? 'on' : ''} onClick={() => onPick(year, m)}>
              {MONTH_SHORT[m]}
            </button>
          );
        })}
      </div>
    </div>
  );
}
