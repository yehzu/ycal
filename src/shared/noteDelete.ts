// What the Notes window says before and after a note is deleted. Drive holds
// one note per event for all the user's Macs, so both must say what becomes of
// it (which one goes is decided in notesStore.deleteNote).

/** `driveOnly` = the row's: no recording of it on this Mac. `split` = it is a part of a recording that was split in two; `last` = the other one is deleted already. */
export function deleteQuestion(title: string, driveOnly: { from?: string } | undefined, split?: 'part' | 'last'): string {
  const head = `Delete “${title || 'this recording'}”?\n\n`;
  if (driveOnly) {
    return head + (driveOnly.from ? `This note was recorded on ${driveOnly.from}; this Mac has no recording of it. ` : 'This Mac has no recording of this note. ')
      + "Deleting permanently removes the note on Google Drive, with your edits, for all your Macs. A recording kept on another Mac stays there. It can't be undone.";
  }
  return head + 'This permanently removes the recording, transcript, summary and your '
    + "edits — on this Mac and from Google Drive. If the note on Google Drive is another Mac's, only this Mac's recording is removed. A recording kept on another Mac stays there. It can't be undone."
    + (split === 'last'
      ? '\n\nThis note is the last part of a recording that was split in two; the other part is deleted already. The whole recording, with its old transcript and summary, is permanently deleted from this Mac too.'
      : split === 'part'
        ? '\n\nThis note is one part of a recording that was split in two. The whole recording, with its old transcript and summary, stays on this Mac in Recordings/yCal/split-originals. It is deleted when you delete the other part, too.' : '');
}

/** What deleteNote is told they were looking at: the time of the note on Drive, null for a row with a recording here. */
export const seenOf = (driveOnly: { at?: string } | undefined): string | null => (driveOnly ? driveOnly.at ?? '' : null);

/** null = all of it is gone, nothing to say. */
export function deleteOutcome(res: { removed?: number; keptOn?: string; kept?: string; editsKept?: string }): string | null {
  const here = res.removed ? 'This Mac’s recording is deleted. ' : '';
  if (res.keptOn) return `${here}The note on Google Drive was made on ${res.keptOn} and stays, with its edits. To remove that one too, delete it again.`;
  if (res.kept) return `${here}Anything still on Google Drive for this meeting stays, with your edits: ${res.kept}. It may be another Mac's. Only if you want that gone as well, delete the note again later.`;
  if (res.editsKept) return `The note is deleted. Your edits were kept: ${res.editsKept}.`;
  return null;
}
