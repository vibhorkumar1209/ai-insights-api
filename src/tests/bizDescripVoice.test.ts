import { bizDescripNeedsRewrite } from '../services/claudeAI';

describe('bizDescripNeedsRewrite', () => {
  it('flags a pasted LinkedIn About section', () => {
    expect(bizDescripNeedsRewrite("We're a medicine company turning science into healing. When you engage with us on LinkedIn, you're agreeing to these Community Guidelines: https://e.lilly/guidelines. Call 1-800-545-5979.")).toBe(true);
  });
  it('flags first person alone', () => {
    expect(bizDescripNeedsRewrite('Our scientists develop medicines for diabetes.')).toBe(true);
  });
  it('passes a third person profile', () => {
    expect(bizDescripNeedsRewrite('Eli Lilly and Company is an Indianapolis based pharmaceutical company that develops medicines for diabetes, obesity, oncology and immunology, sold in about 95 countries.')).toBe(false);
  });
});
