import type { MeetingNoteSummary } from '@shared/types';
import { showsNoSound, whyNoSound } from '@shared/heardSound';

/** "no sound" on the row of a recording that was set aside as silent. */
export function SilentBadge({ note }: { note: MeetingNoteSummary | null | undefined }) {
  return note && showsNoSound(note)
    ? <span className="nt-more nt-silent-badge" title={`${whyNoSound(note.noSound).title} ${whyNoSound(note.noSound).text} Open the note to have it transcribed anyway.`}>no sound</span>
    : null;
}
