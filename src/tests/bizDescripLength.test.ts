import { stripLeadingNarration, bizDescripNeedsRewrite } from '../services/claudeAI';
import { trimToWords, wordCount } from '../services/bizDescripText';
import { acceptRewrite } from '../services/languageCheck';

const sentence = 'Acme Corp. makes industrial pumps for water utilities in the U.S. Midwest and Canada.';
const profile = Array(8).fill(sentence).join(' ');
const talk = 'Good, within limit. Now let me add citations and finalize.';

describe('Biz Descrip publishes only the profile', () => {
  it('removes the reported self talk at the start, end or run together', () => {
    expect(stripLeadingNarration(`${talk}\n\n${profile}`)).toBe(profile);
    expect(stripLeadingNarration(`${talk}${profile}`)).toBe(profile);
    expect(stripLeadingNarration(`${profile}\n\n${talk}`)).toBe(profile);
  });
  it('keeps one copy when the model drafts and then repeats itself', () => {
    expect(stripLeadingNarration(`${profile}\n\n${talk}\n\n${profile}`)).toBe(profile);
  });
  it('rejoins a single profile interrupted by self talk', () => {
    expect(stripLeadingNarration(`${sentence} ${talk} ${sentence}`)).toBe(`${sentence} ${sentence}`);
  });
  it('takes the tagged profile', () => {
    expect(stripLeadingNarration(`Checking length.\n<profile>${profile}</profile>\nDone.`)).toBe(profile);
  });
  it('trims to whole sentences within 150 words', () => {
    const out = trimToWords(Array(20).fill(sentence).join(' '));
    expect(wordCount(out)).toBeLessThanOrEqual(150);
    expect(wordCount(out)).toBeGreaterThanOrEqual(100);
    expect(out.endsWith('Canada.')).toBe(true);
  });
  it('does not treat the country US as first person', () => {
    expect(bizDescripNeedsRewrite('Acme sells pumps in the US market.')).toBe(false);
  });
  it('language check cannot push a description past 150 words', () => {
    const w = (n: number) => Array(n).fill('pump').join(' ');
    expect(acceptRewrite(w(140), w(160))).toBeNull();
    expect(acceptRewrite(w(110), w(90))).toBeNull();
    expect(acceptRewrite(w(140), w(130))).toBe(w(130));
  });
});
