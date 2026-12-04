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

// Sentences about the search instead of the company: "No details regarding its
// products are disclosed", "a similarly named entity exists".
const SEARCH_REPORT = [
  /^(?=.*\b(?:no|not|nothing|limited|little)\b)(?=.*\b(?:information|details|profile|registry entries|directory listings|news coverage|sources)\b)(?=.*\b(?:available|disclosed|identified|found|established|confirmed|verified)\b)/i,
  /\b(?:web)?site is (?:currently )?under construction|\bplaceholder page\b/i,
  /\bsimilarly named\b|\bunrelated (?:company|entity|business)\b/i,
];

/** The text without those sentences; empty when little else is left. */
export function dropSearchReport(text: string): string {
  const all = text.split(SENTENCE_BREAK);
  const kept = all.filter((s) => !SEARCH_REPORT.some((re) => re.test(s)));
  if (kept.length === all.length) return text;
  const out = kept.join(' ');
  return wordCount(out) >= 12 ? out : '';
}
