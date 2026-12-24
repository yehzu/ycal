// Icon set ported from the B-redesign prototype (16×16, 1.4 stroke).
import type { ReactNode } from 'react';

const P: Record<string, ReactNode> = {
  pause: <><path d="M5.5 3.5v9M10.5 3.5v9"/></>,
  play: <><path d="M5 3.2v9.6l7.5-4.8z" fill="currentColor" stroke="none"/></>,
  video: <><rect x="1.8" y="4.3" width="8.7" height="7.4" rx="1.6"/><path d="M10.5 7.2 14 5.2v5.6l-3.5-2"/></>,
  expand: <><path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9"/></>,
  doc: <><rect x="3.2" y="1.8" width="9.6" height="12.4" rx="1.6"/><path d="M5.8 5.5h4.4M5.8 8h4.4M5.8 10.5h2.6"/></>,
  lines: <><path d="M2.5 4h11M2.5 8h11M2.5 12h6.5"/></>,
  ext: <><path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M11.5 9.5v3.8H2.7V4.5H6.5"/></>,
  pin: <><path d="M8 14.2s4.6-4.3 4.6-7.7a4.6 4.6 0 0 0-9.2 0c0 3.4 4.6 7.7 4.6 7.7z"/><circle cx="8" cy="6.5" r="1.6"/></>,
  ppl: <><circle cx="6" cy="5.4" r="2.2"/><path d="M1.8 13.2c.5-2.4 2.1-3.6 4.2-3.6s3.7 1.2 4.2 3.6"/><circle cx="11.4" cy="6" r="1.7"/><path d="M11.2 9.6c1.7 0 2.8 1 3.1 3"/></>,
  clock: <><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.3 1.5"/></>,
  plus: <><path d="M8 3v10M3 8h10"/></>,
  cal: <><rect x="2.3" y="3.3" width="11.4" height="10.4" rx="1.6"/><path d="M2.3 6.6h11.4M5.4 1.8v3M10.6 1.8v3"/></>,
  note: <><path d="M3 13l.6-2.6 7.2-7.2 2 2-7.2 7.2zM9.6 4.4l2 2"/></>,
  house: <><path d="M2.6 7.6 8 3.2l5.4 4.4M4 6.6v6.6h8V6.6"/></>,
  bld: <><rect x="4" y="2.2" width="8" height="11.6" rx=".8"/><path d="M6.3 5h1M8.7 5h1M6.3 7.6h1M8.7 7.6h1M7 13.8v-2.6h2v2.6"/></>,
  sun: <><circle cx="8" cy="8" r="2.6"/><path d="M8 1.6v1.6M8 12.8v1.6M1.6 8h1.6M12.8 8h1.6M3.5 3.5l1.1 1.1M11.4 11.4l1.1 1.1M3.5 12.5l1.1-1.1M11.4 4.6l1.1-1.1"/></>,
  cloud: <><path d="M4.6 12.2h7a2.6 2.6 0 0 0 .3-5.2 3.8 3.8 0 0 0-7.3.7 2.3 2.3 0 0 0 0 4.5z"/></>,
  rain: <><path d="M4.6 10.2h7a2.6 2.6 0 0 0 .3-5.2 3.8 3.8 0 0 0-7.3.7 2.3 2.3 0 0 0 0 4.5zM5.5 12.2l-.6 1.6M8.3 12.2l-.6 1.6M11 12.2l-.6 1.6"/></>,
  moon: <><path d="M12.8 9.8A5.3 5.3 0 0 1 6.2 3.2a5.3 5.3 0 1 0 6.6 6.6z"/></>,
  ok: <><path d="M3.2 8.4 6.5 11.6 12.8 4.8"/></>,
  no: <><path d="M4 4l8 8M12 4l-8 8"/></>,
  wave: <><path d="M2 8h1.2M4.6 5.4v5.2M7 3v10M9.4 5.6v4.8M11.8 7v2M14 8h0"/></>,
  chev: <><path d="M4.5 6.2 8 9.7l3.5-3.5"/></>,
  chevu: <><path d="M4.5 9.7 8 6.2l3.5 3.5"/></>,
  x: <><path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/></>,
  search: <><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></>,
  gear: <><circle cx="8" cy="8" r="2.2"/><path d="M8 1.8v2M8 12.2v2M1.8 8h2M12.2 8h2M3.6 3.6l1.4 1.4M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4"/></>,
  merge: <><rect x="2.5" y="4.5" width="8" height="8" rx="1.4"/><path d="M5.5 2.5h8v8"/></>,
  rec: <><circle cx="8" cy="8" r="3.2" fill="currentColor" stroke="none"/></>,
};

export type IconName = keyof typeof P | string;

export function Icon({ name, size = 15 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size} height={size} viewBox="0 0 16 16" fill="none"
      stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true"
    >
      {P[name]}
    </svg>
  );
}
