const UNKNOWN = 'No business description can be ascertained.';
jest.mock('../services/parallelAI', () => ({
  runGeminiGroundedSearch: jest.fn(async () => ({ text: '', sources: [] })),
  runResearchQuery: jest.fn(async () => ''),
}));
import * as parallel from '../services/parallelAI';
import { generateBizDescrip } from '../services/claudeAI';

const reply = (text: string) => ({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: {} }), text: async () => text });
const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

describe('Biz Descrip never publishes the "cannot be ascertained" line', () => {
  it('states only the supplied facts when nothing public is found', async () => {
    global.fetch = jest.fn(async () => reply(UNKNOWN)) as unknown as typeof fetch;
    const out = await generateBizDescrip('Hopp Systems', 'https://www.hoppsystems.com/');
    expect(out).not.toMatch(/ascertained/i);
    expect(out).toContain('Hopp Systems is associated with the website hoppsystems.com.');
  });
  it('asks the other search engines before giving up', () => {
    expect(parallel.runGeminiGroundedSearch).toHaveBeenCalled();
    expect(parallel.runResearchQuery).toHaveBeenCalled();
  });
  it('reports an outage as an error, not as a company without information', async () => {
    global.fetch = jest.fn(async () => ({ ok: false, status: 401, text: async () => 'invalid x-api-key' })) as unknown as typeof fetch;
    await expect(generateBizDescrip('Acme', 'acme.com')).rejects.toThrow('401');
  });
});
