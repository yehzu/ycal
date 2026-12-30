// "This recording may hold two meetings", on the note of the first
// (@shared/splitHint). Only says so: nothing is cut until 切開 is confirmed.

import { useEffect, useRef, useState } from 'react';
import type { SplitHint } from '@shared/types';
import { clockOf, secondsOf } from '@shared/splitHint';

export function SplitHintRow({ hint, eventId, title, busy, onPlay, onDone }: {
  hint: SplitHint; eventId: string; title: string; busy: boolean; onPlay?: (sec: number) => void; onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [cut, setCut] = useState(clockOf(hint.cutSec));
  const [until, setUntil] = useState(hint.untilSec === undefined ? '' : clockOf(hint.untilSec));
  const [state, setState] = useState<'idle' | 'working' | 'gone'>('idle');
  const [error, setError] = useState('');
  const cutSec = secondsOf(cut), untilSec = until.trim() ? secondsOf(until) : undefined;
  // Another note may be opened while this one is being cut: what there is to say is then said in a dialog.
  const shown = useRef(true);
  useEffect(() => { shown.current = true; return () => { shown.current = false; }; }, []);
  if (state === 'gone') return null;
  const failed = (what: string): void => { if (shown.current) setError(what); else window.alert(`「${title}」${what}`); };

  const split = async (): Promise<void> => {
    if (cutSec === null || untilSec === null) return;
    setState('working'); setError('');
    // Unchanged = as proposed, which is finer than a second.
    const r = await window.ycal.recordingsSplit(eventId, { cutSec: cut === clockOf(hint.cutSec) ? hint.cutSec : cutSec, untilSec, into: hint.eventId });
    if (!r.ok) { setState('idle'); failed(`沒有切開：${r.error}`); return; }
    if (r.notes?.length) window.alert(`「${title}」還沒切完，yCal 會自己接著做。\n\n${r.notes.join('\n\n')}`);
    setState('gone'); onDone();
  };
  const dismiss = async (): Promise<void> => {
    const r = await window.ycal.recordingsSplitDismiss(eventId);
    if (r.ok) { setState('gone'); onDone(); } else failed(`這行提醒沒有收掉：${r.error}`);
  };

  return (
    <div className="nt-split" role="status">
      <div className="nt-outside">
        <span>這份可能有兩場，建議從 <b>{clockOf(hint.cutSec)}</b> 切開，後半段歸「{hint.title}」。</span>
        <button className="nt-btn primary" aria-expanded={open} disabled={busy || state === 'working'} onClick={() => setOpen((o) => !o)}>切開</button>
        <button className="nt-btn" disabled={state === 'working'} onClick={() => void dismiss()}>不用</button>
      </div>
      {open && (
        <div className="nt-split-form">
          <label>切點 <input value={cut} size={7} aria-invalid={cutSec === null} onChange={(e) => setCut(e.target.value)} /></label>
          {onPlay && <button className="nt-btn" disabled={cutSec === null} onClick={() => onPlay(cutSec!)}>▶ 從切點聽</button>}
          <label>後半段到 <input value={until} size={7} placeholder="錄音結束" aria-invalid={untilSec === null} onChange={(e) => setUntil(e.target.value)} /></label>
          <ul>
            <li>「{title}」留下 0:00–{cutSec === null ? '？' : clockOf(cutSec)}，逐字稿不變，摘要重做。</li>
            <li>「{hint.title}」拿到 {cutSec === null ? '？' : clockOf(cutSec)}–{untilSec ? clockOf(untilSec) : '錄音結束'}，重新轉成文字，另做一份筆記。</li>
            {!!untilSec && <li>{clockOf(untilSec)} 之後的部分不放進任何一份，只留在原本的錄音裡。</li>}
            <li>切點之後你改過的逐字稿，多半帶不到第二份；帶不過去的會另存一份。</li>
            <li>你自己改寫的摘要、決議、待辦和講者名字，會原樣留在「{title}」。</li>
            <li>原本的錄音會完整保留，切錯可以還原。</li>
          </ul>
          <div className="nt-split-go">
            <button className="nt-btn primary" disabled={busy || state === 'working' || cutSec === null || untilSec === null} onClick={() => void split()}>{state === 'working' ? '切開中…' : '確定切開'}</button>
            <button className="nt-btn" disabled={state === 'working'} onClick={() => setOpen(false)}>取消</button>
          </div>
        </div>
      )}
      {error && <p className="nt-split-error" role="alert">{error}</p>}
    </div>
  );
}
