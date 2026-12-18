import { useEffect, useRef, useState } from 'react';
import type { AccountSummary } from '@shared/types';
import { addDays, addMonths, pad2 } from '../dates';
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
  lastSyncAt: Date | null;
  // Why the last sync failed (fetch error or per-calendar failures); null
  // when it succeeded. Drives the red dot + tooltip reason.
  syncError: string | null;
  accounts: AccountSummary[];
  accountsActive: Record<string, boolean>;
  onPickerOpen: () => void;
  onOpenSettings: () => void;
  onOpenSearch: () => void;
}

const VIEW_LABEL: Record<ViewMode, string> = {
  month: '月', week: '週', day: '日', notes: '紀錄',
};
const VIEW_KEY: Record<ViewMode, string> = {
  month: 'S', week: 'D', day: 'F', notes: '',
};

export function TopBar({
  view, setView, anchor, setAnchor, goToToday, loading, online, lastSyncAt, syncError,
  accounts, accountsActive, onPickerOpen, onOpenSettings, onOpenSearch,
}: Props) {
  const isMac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
  const mod = isMac ? '⌘' : '⌃';
  const [ymOpen, setYmOpen] = useState(false);

  const unit = view === 'month' ? 'month' : view === 'day' ? 'day' : 'week';
  const prevTip = unit === 'month' ? '上個月' : unit === 'day' ? '前一天' : '上一週';
  const nextTip = unit === 'month' ? '下個月' : unit === 'day' ? '後一天' : '下一週';
  const step = (dir: -1 | 1) => {
    if (unit === 'month') setAnchor(addMonths(anchor, dir));
    else if (unit === 'week') setAnchor(addDays(anchor, 7 * dir));
    else setAnchor(addDays(anchor, dir));
  };

  // Three states: ok (green), syncing (pulse), offline/error (red).
  const lastTxt = lastSyncAt
    ? `上次同步 ${pad2(lastSyncAt.getHours())}:${pad2(lastSyncAt.getMinutes())}`
    : '尚未同步';
  const syncState: 'ok' | 'syncing' | 'error' = !online || syncError
    ? 'error'
    : loading ? 'syncing' : 'ok';
  const syncTip = !online
    ? `離線，顯示快取資料\n${lastTxt}`
    : syncError
      ? `同步失敗：${syncError}\n${lastTxt}`
      : loading
        ? `同步中…\n${lastTxt}`
        : lastSyncAt ? `已同步 ${pad2(lastSyncAt.getHours())}:${pad2(lastSyncAt.getMinutes())}` : '已同步';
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
          {anchor.getFullYear()} 年 {anchor.getMonth() + 1} 月
          <Icon name="chev" size={13} />
        </button>
        <div className="b-nav no-drag">
          <button className="b-ico tip" data-tip={prevTip + '  ←'} onClick={() => step(-1)} aria-label={prevTip}>
            <Icon name="chev" size={15} />
          </button>
          <button className="b-today tip" data-tip="今天  T" onClick={goToToday}>今天</button>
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
          {(['month', 'week', 'day', 'notes'] as const).map((v) => (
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
        <div className="b-sp" />
        <span
          className={'b-sync tip no-drag ' + syncState}
          data-state={syncState}
          data-tip={syncTip}
          aria-label={syncTip}
        />
        <button className="b-ico tip no-drag" data-tip={`搜尋  ${mod}K`} onClick={onOpenSearch} aria-label="搜尋">
          <Icon name="search" />
        </button>
        <div className="b-avs no-drag" role="button" onClick={onPickerOpen} aria-label="帳號">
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
          <span className="b-av add tip" data-tip={accounts.length === 0 ? '登入 Google' : '新增帳號'}>+</span>
        </div>
        <button className="b-ico tip no-drag" data-tip={`設定  ${mod},`} onClick={onOpenSettings} aria-label="設定">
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
    <div className="b-ymp no-drag" ref={ref} role="dialog" aria-label="選擇年月">
      <div className="b-ymy">
        <button className="b-ico sm tip" data-tip="前一年" onClick={() => { setCenter(center - 1); setYear(year - 1); }}>
          <span className="rot90"><Icon name="chev" size={14} /></span>
        </button>
        {years.map((y) => (
          <button key={y} className={y === year ? 'on' : ''} onClick={() => setYear(y)}>{y}</button>
        ))}
        <button className="b-ico sm tip" data-tip="後一年" onClick={() => { setCenter(center + 1); setYear(year + 1); }}>
          <span className="rot-90"><Icon name="chev" size={14} /></span>
        </button>
      </div>
      <div className="b-ymm">
        {Array.from({ length: 12 }, (_, m) => {
          const cur = year === anchor.getFullYear() && m === anchor.getMonth();
          return (
            <button key={m} className={cur ? 'on' : ''} onClick={() => onPick(year, m)}>
              {m + 1} 月
            </button>
          );
        })}
      </div>
    </div>
  );
}
