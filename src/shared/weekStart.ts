// Which weekday a week starts on — the one place week boundaries are
// computed. Week view, mini month, month grid, multi-day ribbon splitting
// (which lays out per rendered week row) and selection paging all derive
// from these helpers so they can never disagree. Pure: no Date.now().

export type WeekStartPref = 'sunday' | 'monday';
export const WEEK_START_PREFS: readonly WeekStartPref[] = ['sunday', 'monday'];

/// 0 = Sunday (the default, matching every build before the setting), 1 = Monday.
export function weekStartDay(pref: WeekStartPref | null | undefined): 0 | 1 {
  return pref === 'monday' ? 1 : 0;
}

/// Local midnight of the first day of the week containing `d`.
export function startOfWeekOn(d: Date, weekStart: number): Date {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diff = (x.getDay() - weekStart + 7) % 7;
  x.setDate(x.getDate() - diff);
  return x;
}

/// The seven dates of the week containing `d`.
export function weekDaysOn(d: Date, weekStart: number): Date[] {
  const s = startOfWeekOn(d, weekStart);
  return Array.from({ length: 7 }, (_, i) =>
    new Date(s.getFullYear(), s.getMonth(), s.getDate() + i));
}

/// First cell of a month grid (the week containing the 1st).
export function monthGridStart(anchor: Date, weekStart: number): Date {
  return startOfWeekOn(new Date(anchor.getFullYear(), anchor.getMonth(), 1), weekStart);
}

/// Week rows a month needs: 4–6, never cutting off a day of the month.
export function monthGridRows(anchor: Date, weekStart: number): number {
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const lead = (first.getDay() - weekStart + 7) % 7;
  const days = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
  return Math.ceil((lead + days) / 7);
}

/// getDay() values in display order, e.g. Monday start → [1,2,3,4,5,6,0].
export function weekdayOrder(weekStart: number): number[] {
  return Array.from({ length: 7 }, (_, i) => (weekStart + i) % 7);
}
