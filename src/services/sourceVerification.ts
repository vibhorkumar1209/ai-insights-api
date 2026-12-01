import { AsyncLocalStorage } from 'async_hooks';
import { checkAllLive, isRedirectWrapper, resolveFinalUrl } from './urlValidator';

// Source link verification for every module.
//
// A model can cite a link it never saw: a plausible path on a real site, or a
// page that no longer exists. Themes already guarded against that; this does
// the same for every report, in one place.
//
//   1. Recording. While a job runs, every link its research actually
//      retrieved (Parallel.AI results, Claude web search and fetch, Gemini) is
//      recorded against that job. A job is tracked from trackJobSources(),
//      which the report registry calls when each module starts its run.
//   2. Checking. When the finished report is published (the language-check
//      gate), every link it cites must be one its research retrieved, and must
//      still load. Anything else is removed: a markdown link keeps its text
//      and loses the URL, a bare link is cut, and a source field left with
//      nothing says so plainly.
//
// Links the caller supplied (company website, LinkedIn page) are identity,
// not citations, and are left alone.

const store = new AsyncLocalStorage<{ jobId: string }>();
const observedByJob = new Map<string, Set<string>>();
const MAX_JOBS = 300;

export const NO_VERIFIED_SOURCE = 'No verified source found';
const URL_IN_TEXT = /https?:\/\/[^\s|)"'\]<>]+[^\s|).,;:"'\]<>]/g;
const MD_LINK = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;

// Identity links and fields that are not citations.
const IDENTITY_KEYS = new Set([
  'website', 'domain', 'companyDomain', 'userDomain', 'linkedin', 'linkedinUrl', 'bizDescripLinkedinUrl',
  'webpageUrl', 'logo', 'logoUrl', 'jobId', 'id',
  // Supplied by the caller (Job Description Parser input), not cited by a model.
  'job_posting_url',
]);
const SOURCE_KEY = /^(source|sources|sourceUrl|sourceUrls|citation|citations|reference|references|url|link|links)$/i;

export function normUrl(u: string): string {
  return u.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
}

/** Start recording research links for this job (call before its run starts). */
export function trackJobSources(jobId: string): void {
  if (!observedByJob.has(jobId)) {
    observedByJob.set(jobId, new Set());
    while (observedByJob.size > MAX_JOBS) observedByJob.delete(observedByJob.keys().next().value as string);
  }
  store.enterWith({ jobId });
}

/** Record links a research call retrieved, against the job it runs for. */
export function recordResearchLinks(input: string | string[] | undefined): void {
  const jobId = store.getStore()?.jobId;
  if (!jobId || !input) return;
  const set = observedByJob.get(jobId);
  if (!set) return;
  const urls = Array.isArray(input) ? input : input.match(URL_IN_TEXT) || [];
  for (const u of urls) set.add(u);
}

export function observedLinksFor(jobId: string): Set<string> | undefined {
  return observedByJob.get(jobId);
}

export function _resetSourceTrackingForTests(): void { observedByJob.clear(); }

function collectUrls(node: unknown, key: string | undefined, out: Set<string>): void {
  if (key && IDENTITY_KEYS.has(key)) return;
  if (typeof node === 'string') { for (const u of node.match(URL_IN_TEXT) || []) out.add(u); return; }
  if (Array.isArray(node)) { node.forEach((n) => collectUrls(n, key, out)); return; }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) collectUrls(v, k, out);
  }
}

function rewrite(node: unknown, key: string | undefined, good: Set<string>, swap: Map<string, string> = new Map()): unknown {
  if (key && IDENTITY_KEYS.has(key)) return node;
  if (typeof node === 'string') {
    if (!/https?:\/\//.test(node)) return node;
    const isSourceField = !!key && SOURCE_KEY.test(key);
    // A redirect wrapper (Gemini's vertexaisearch.cloud.google.com links) is
    // published as the real page it leads to, never as the wrapper.
    let text = node.replace(MD_LINK, (m, label: string, url: string) => (good.has(url) ? `[${label}](${swap.get(url) ?? url})` : label));
    const landedGood = new Set([...good].map((u) => swap.get(u)).filter(Boolean));
    text = text.replace(URL_IN_TEXT, (u) => (good.has(u) ? swap.get(u) ?? u : landedGood.has(u) ? u : ''));
    // Tidy separators left behind by removed links.
    text = text.split('|').map((p) => p.replace(/[^:|]*:\s*$/, '').trim()).filter(Boolean).join(' | ');
    text = text.replace(/\(\s*\)/g, '').replace(/[ \t]{2,}/g, ' ').replace(/\s+([.,;])/g, '$1')
      // Separators left stacked or trailing once a link is gone: ", ;" or "x,".
      .replace(/[,;](?:\s*[,;])+/g, (run) => (run.includes(';') ? ';' : ',')).replace(/^[\s,;:]+|[\s,;:]+$/g, '').trim();
    if (isSourceField && !(text.match(URL_IN_TEXT) || []).length) {
      // A source field that only held links, none verified.
      const hadOnlyLinks = node.replace(MD_LINK, '').replace(URL_IN_TEXT, '').replace(/[|,;\s]/g, '') === '';
      if (hadOnlyLinks) return NO_VERIFIED_SOURCE;
    }
    return text;
  }
  if (Array.isArray(node)) {
    const mapped = node.map((n) => rewrite(n, key, good, swap));
    // In a list of citations, drop entries emptied or reduced to the placeholder.
    return key && SOURCE_KEY.test(key)
      ? mapped.filter((n) => !(typeof n === 'string' && (n === '' || n === NO_VERIFIED_SOURCE)))
      : mapped;
  }
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) out[k] = rewrite(v, k, good, swap);
    return out;
  }
  return node;
}

const MAX_REDIRECTS_TO_RESOLVE = 40;

async function resolveRecordedRedirects(observed: Set<string>): Promise<Set<string>> {
  const wrappers = [...observed].filter((u) => isRedirectWrapper(u)).slice(0, MAX_REDIRECTS_TO_RESOLVE);
  const landed = await Promise.all(wrappers.map((u) => resolveFinalUrl(u).catch(() => undefined)));
  return new Set(landed.filter((u): u is string => !!u).map(normUrl));
}

export interface VerifyStats { cited: number; kept: number; notRetrieved: number; dead: number }

/**
 * Keep only links the job's research retrieved and that still load.
 * `observed` undefined means the job was not tracked (e.g. it started before
 * a restart): then only the liveness check applies.
 */
export async function verifySourceLinks<T>(payload: T, observed: Set<string> | undefined): Promise<{ payload: T; stats: VerifyStats }> {
  const cited = new Set<string>();
  collectUrls(payload, undefined, cited);
  if (cited.size === 0) return { payload, stats: { cited: 0, kept: 0, notRetrieved: 0, dead: 0 } };

  const retrieved: string[] = [];
  let notRetrieved = 0;
  let landedPages: Set<string> | null = null;
  const seen = observed ? new Set([...observed].map(normUrl)) : undefined;
  const swap = new Map<string, string>();
  for (const url of cited) {
    if (isRedirectWrapper(url)) {
      // Never publish a wrapper: keep it only as the page it resolves to.
      const landed = await resolveFinalUrl(url).catch(() => undefined);
      if (!landed) { notRetrieved++; continue; }
      swap.set(url, landed);
    }
    let ok = !seen || seen.has(normUrl(url));
    const landedUrl = swap.get(url);
    if (!ok && landedUrl) ok = seen!.has(normUrl(landedUrl));
    if (!ok && observed) {
      // Gemini records its sources as Google redirect links, while the report
      // cites the page they lead to: resolve those once and compare.
      landedPages = landedPages ?? await resolveRecordedRedirects(observed);
      ok = landedPages.has(normUrl(url));
    }
    if (ok) retrieved.push(url); else notRetrieved++;
  }
  const toCheck = retrieved.map((u) => swap.get(u) ?? u);
  const live = toCheck.length ? await checkAllLive(toCheck) : new Map<string, boolean>();
  const good = new Set(retrieved.filter((u) => live.get(swap.get(u) ?? u)));
  return {
    payload: rewrite(payload, undefined, good, swap) as T,
    stats: { cited: cited.size, kept: good.size, notRetrieved, dead: retrieved.length - good.size },
  };
}
