import { pickFoundedYear } from '../services/parallelAI';

describe('pickFoundedYear', () => {
  it('uses the checked year when a retrieved page quotes it', () => {
    expect(pickFoundedYear('2004', { year: '1996', evidence: 'Ventura Foods was formed in 1996 as a joint venture.' })).toBe('1996');
  });
  it('keeps the profile year when both lookups agree', () => {
    expect(pickFoundedYear('1993', { year: '1993' })).toBe('1993');
  });
  it('publishes nothing when lookups disagree and nothing is quoted', () => {
    expect(pickFoundedYear('2004', { year: '1996' })).toBeUndefined();
  });
  it('publishes nothing when the check found no source', () => {
    expect(pickFoundedYear('1981', null)).toBeUndefined();
  });
  it('rejects a quote that does not contain the year', () => {
    expect(pickFoundedYear(undefined, { year: '1996', evidence: 'A leading food company.' })).toBeUndefined();
  });
});
