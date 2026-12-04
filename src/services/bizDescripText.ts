// Deterministic clean-up for Biz Descrip: the published text must be the
// profile alone, 100 to 150 words, whatever the model wraps around it.

export const BIZ_MIN_WORDS = 100;
export const BIZ_MAX_WORDS = 150;

export const wordCount = (s: string): number => s.split(/\s+/).filter(Boolean).length;

// The model talking to itself, at the start of any sentence: "Good, within
// limit.", "Now let me add citations and finalize.", "I'll write the profile."
// A third person profile has no such sentence.
const SELF_TALK = /(?<=^|[.!?:\n]\s*)(?:(?:Good|Great|Perfect|Okay|OK|Alright)[,.!:][^.!?\n]{0,120}|(?:(?:Now|Next|So|First),?\s+)?(?:[Ll]et me|I'll|I will|I'm|I am|I need|I have|I've|I can|I should|I now)\b[^.!?\n]{0,250})(?:[.!?:]+|(?=\n)|$)/g;

/** The profile itself, without drafts or commentary. */
export function extractProfile(raw: string): string {
  let text = raw;
  const open = text.lastIndexOf('<profile>');
  if (open >= 0) text = text.slice(open + '<profile>'.length).split('</profile>')[0];
  text = text.replace(/<\/?profile>/g, '').replace(/’/g, "'");

  const parts = text.split(SELF_TALK).map((p) => p.trim()).filter(Boolean);
  if (parts.length < 2) return parts[0] ?? '';
  // Draft, commentary, then the full text again: keep only the final version.
  // Otherwise the commentary interrupted a single profile: rejoin it.
  const last = parts[parts.length - 1];
  return wordCount(last) >= 80 ? last : parts.join(' ');
}

const SENTENCE_BREAK = /(?<=[.!?])(?<!\b(?:[A-Z]|Inc|Corp|Co|Ltd|St|Dr|Mr|Ms|No|vs)\.)\s+(?=[A-Z0-9"'])/;

/** Drop whole sentences from the end until the text fits. */
export function trimToWords(text: string, max = BIZ_MAX_WORDS): string {
  if (wordCount(text) <= max) return text;
  const kept: string[] = [];
  let n = 0;
  for (const s of text.split(SENTENCE_BREAK)) {
    n += wordCount(s);
    if (n > max) break;
    kept.push(s);
  }
  return kept.length ? kept.join(' ') : `${text.split(/\s+/).slice(0, max).join(' ').replace(/[,;:.]+$/, '')}.`;
}
