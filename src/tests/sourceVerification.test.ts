const dead = new Set(['https://news.example.com/gone']);
jest.mock('../services/urlValidator', () => ({
  checkAllLive: jest.fn(async (urls: string[]) => new Map(urls.map((u) => [u, !dead.has(u)]))),
  isRedirectWrapper: (u: string) => u.includes('grounding-api-redirect'),
  resolveFinalUrl: jest.fn(async () => 'https://www.reuters.com/real-story'),
}));

import { trackJobSources, recordResearchLinks, observedLinksFor, verifySourceLinks, NO_VERIFIED_SOURCE, _resetSourceTrackingForTests } from '../services/sourceVerification';

beforeEach(() => _resetSourceTrackingForTests());

async function inJob<T>(jobId: string, fn: () => Promise<T> | T): Promise<T> {
  return new Promise((resolve) => setImmediate(async () => { trackJobSources(jobId); resolve(await fn()); }));
}

describe('source verification', () => {
  it('records research links only for the job that ran the research', async () => {
    await inJob('job-a', () => recordResearchLinks('See https://www.acme.com/ir/annual-report-2025 and https://reuters.com/x.'));
    await inJob('job-b', () => recordResearchLinks(['https://other.com/page']));
    expect([...observedLinksFor('job-a')!]).toEqual(['https://www.acme.com/ir/annual-report-2025', 'https://reuters.com/x']);
    expect([...observedLinksFor('job-b')!]).toEqual(['https://other.com/page']);
  });

  it('keeps retrieved live links and removes invented or dead ones', async () => {
    const observed = new Set(['https://acme.com/ir/annual-report-2025/', 'https://news.example.com/gone', 'https://www.reuters.com/x']);
    const report = {
      companyName: 'Acme',
      website: 'https://acme.com',
      linkedinUrl: 'https://linkedin.com/company/acme',
      rows: [
        { theme: 'A', source: 'https://www.acme.com/ir/annual-report-2025' },
        { theme: 'B', source: 'https://acme.com/made-up-press-release' },
        { theme: 'C', source: 'Reuters: https://news.example.com/gone | https://www.reuters.com/x' },
      ],
      content: 'Revenue rose ([annual report](https://acme.com/ir/annual-report-2025)); see [press release](https://acme.com/fake) and https://invented.example.org/stat.',
      citations: ['https://acme.com/fake2', 'Reuters, 2026'],
    };
    const { payload, stats } = await verifySourceLinks(report, observed);
    expect(payload.website).toBe('https://acme.com');
    expect(payload.linkedinUrl).toBe('https://linkedin.com/company/acme');
    expect(payload.rows[0].source).toBe('https://www.acme.com/ir/annual-report-2025');
    expect(payload.rows[1].source).toBe(NO_VERIFIED_SOURCE);
    expect(payload.rows[2].source).toBe('https://www.reuters.com/x');
    expect(payload.content).toBe('Revenue rose ([annual report](https://acme.com/ir/annual-report-2025)); see press release and.');
    expect(payload.citations).toEqual(['Reuters, 2026']);
    expect(stats).toEqual({ cited: 8, kept: 3, notRetrieved: 4, dead: 1 });
  });

  it('matches a cited page to a recorded Gemini redirect', async () => {
    const observed = new Set(['https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbCdEf']);
    const { payload } = await verifySourceLinks({ source: 'https://www.reuters.com/real-story' }, observed);
    expect(payload.source).toBe('https://www.reuters.com/real-story');
  });

  it('only checks liveness for a job that was not tracked', async () => {
    const { payload } = await verifySourceLinks({ source: 'https://acme.com/a | https://news.example.com/gone' }, undefined);
    expect(payload.source).toBe('https://acme.com/a');
  });
});

describe('cleanup after removal', () => {
  it('leaves no stacked or trailing separators', async () => {
    const { payload } = await verifySourceLinks({ source: 'Nucor 2025 Form 10-K, https://made.up/x ; Reuters, January 2026' }, new Set<string>());
    expect(payload.source).toBe('Nucor 2025 Form 10-K; Reuters, January 2026');
  });

  it('publishes the real page, never the vertexaisearch wrapper', async () => {
    const w = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AbC123';
    const { payload } = await verifySourceLinks({ source: w, text: `See [Reuters](${w}).` }, new Set([w]));
    expect(JSON.stringify(payload)).not.toContain('vertexaisearch');
    expect(payload.source).toBe('https://www.reuters.com/real-story');
    expect(payload.text).toBe('See [Reuters](https://www.reuters.com/real-story).');
  });
});
