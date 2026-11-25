import { withSourceList } from '../services/parallelAI';

it('appends the pages Parallel cited so they can be quoted and verified', () => {
  const raw = JSON.stringify({ output: { content: { output: 'x' }, basis: [{ citations: [{ url: 'https://a.com/1' }, { url: 'https://b.com/2' }, { url: 'https://a.com/1' }] }] } });
  expect(withSourceList('Findings.', raw)).toBe('Findings.\n\nSOURCES RETRIEVED (cite only these links):\n- https://a.com/1\n- https://b.com/2');
  expect(withSourceList('Findings.', '{"output":{}}')).toBe('Findings.');
});
