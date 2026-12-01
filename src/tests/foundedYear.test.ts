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

import { pickHeadquarters } from '../services/parallelAI';

describe('pickHeadquarters', () => {
  it('uses the checked HQ when the page names the city', () => {
    expect(pickHeadquarters({ city: 'Irvine' }, { city: 'Brea', state: 'California', country: 'United States', evidence: '40 Pointe Drive, Brea, CA 92821' }).city).toBe('Brea');
  });
  it('keeps the profile HQ when both agree', () => {
    expect(pickHeadquarters({ city: 'Charleston', state: 'South Carolina' }, { city: 'charleston' }).city).toBe('Charleston');
  });
  it('publishes nothing when they disagree with no quote', () => {
    expect(pickHeadquarters({ city: 'Irvine' }, { city: 'Brea' })).toEqual({});
  });
  it('publishes nothing when the check found no source', () => {
    expect(pickHeadquarters({ city: 'Irvine' }, null)).toEqual({});
  });
});
