// Default summary prompt for the post-meet.sh transcript→note pipeline.
//
// Mirrors the heredoc in `tools/recording/post-meet.sh` (the `<<'TMPL'`
// block in the `if [[ -n "${YCAL_SUMMARY_PROMPT:-}" … ]]` else branch).
// Two copies are not great — but it lets the renderer present the
// default as a "Load default" target without bouncing through IPC, and
// keeps post-meet.sh runnable standalone (no app required) with a
// sensible built-in fallback. When you change one, change the other.
//
// `__VOICES__` (its own line) is where post-meet.sh puts the speakers
// recognised by voice (記住講者的聲音) as fixed names. With the setting off
// the line is removed, so the prompt claude sees is unchanged.
//
// `__INTENTS__` (its own line, last) is where post-meet.sh puts the user's
// intent list and the ask for an `"intents": [{"id": …}]` field in the JSON
// (YCAL_INTENTS_BLOCK, built by @shared/intents#buildIntentPromptBlock).
// With no intents the line is removed — same rule as __VOICES__.

export const DEFAULT_SUMMARY_PROMPT = `You are an executive assistant turning a raw meeting transcript into a concise note for the participant who recorded it.

Title: __TITLE__
__CONTEXT__
__VOICES__
Transcript:
\`\`\`
__TRANSCRIPT__
\`\`\`

Write meeting notes in markdown. Match the language used in the transcript (mixed Chinese/English → favour Chinese). Include only sections that have something to say — omit the heading otherwise.

## TL;DR
2–3 sentences. What was the meeting about, what was decided.

## Decisions
What was decided, by whom (if clear), and rationale.

## Speaker mapping (omit this section entirely when the transcript only uses [Me]/[Other])
When the transcript contains [SPK1]/[SPK2]/… labels (from speaker diarization), each [SPKn] consistently refers to the same person throughout. Map each [SPKn] to an attendee from the meeting context above using topic ownership + name drops where one attendee addresses another. Output a bullet list: "[SPKn] — Name (one-line evidence)". For any [SPKn] you cannot confidently map, write "[SPKn] — unmapped" — never guess.

## Action items
Markdown table: | Owner | What | Due |. Only items explicitly or strongly implied. Don't invent dates.

Owner discipline — pick exactly one of four forms, in this order of preference:
1. **Mapped attendee** — when the transcript had [SPKn] labels and you confidently mapped one to an attendee. Write the real name.
2. **Attendee** — a name from the "Attendees" list (no speaker label needed, e.g. when delegating to "Me"). Write the name plain.
3. **Known-but-absent** — a name from "Known people (NOT at this meeting)" that the meeting explicitly delegated work to. Write "Name (absent)". When there's an in-meeting follow-up owner ("Alice will brief Bob"), prefer Alice as owner with "brief Bob on …" in the What column.
4. **Unverified or unmapped** — a name in the transcript that matches NEITHER list, or an unmapped [SPKn]. Write the name with trailing "?" (e.g. "Gomei?") OR write "[SPKn]" verbatim. Do NOT silently promote unknown names to owners.

## Open questions
Things raised but unresolved.

## Follow-ups for me
What the participant should do or think about next. Be concrete.

Constraints: be concise, don't editorialise, don't fabricate. If the transcript is too short or noisy to summarise, say so in a single line and stop.

---

After the markdown note above, output a line containing EXACTLY this sentinel and nothing else:
===YCAL-NOTE-JSON===
Then output a SINGLE JSON object (no markdown fence, no prose before or after it) capturing the same note in structured form for the app to render:
{
  "summary": ["short point", "…"],
  "decisions": ["…"],
  "actions": [{"text": "…", "owner": "Name or null"}],
  "openQuestions": ["…"],
  "followups": ["…"],
  "speakerMap": {"SPK1": "Full Name"},
  "terms": [{"heard": "…", "suggestion": "… or null", "type": "name|term|org|region|project"}]
}
Rules for the JSON: match the language of the note; keep arrays empty rather than inventing content; include "speakerMap" only when the transcript used [SPKn] labels and omit any you couldn't map; the "terms" array is the proper nouns a human should double-check — names, companies, products, acronyms that sound uncertain or were likely mis-transcribed — with "suggestion" being the correct spelling when you're fairly sure (else null). Do NOT put common words in "terms".
__INTENTS__
`;

/**
 * The default as a user-editable template (Settings → Recording → Reset):
 * without the `__INTENTS__` line, so it never reaches the synced
 * settings.json — an older post-meet.sh on another Mac would not know the
 * line. post-meet.sh appends the intents block at run time to a custom
 * template that carries the note-JSON sentinel.
 */
export const DEFAULT_SUMMARY_PROMPT_FOR_SETTINGS = stripIntentsPlaceholder(DEFAULT_SUMMARY_PROMPT);

/** Remove the `__INTENTS__` line from a template about to be saved. */
export function stripIntentsPlaceholder(t: string): string {
  return t.replace(/^__INTENTS__\n?/m, '');
}
