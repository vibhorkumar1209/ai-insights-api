import { recordResearchLinks } from './sourceVerification';
import { accuracyDirective } from './claudeAI';
import { ThemeInput } from '@ai-insights/types';
import { themeContextBlock, discoveryQuestionsBlock, techWindowInstruction } from './themeDiscovery';
import fetch from 'node-fetch';
import { Readable } from 'stream';
import { Competitor } from '@ai-insights/types';
import { formatRevenueUSD } from './yahooFinance';
import { logGeminiUsage, logParallelUsage, getCallerLabel } from './usageLogger';
import { parseJsonRepairingQuotes } from '../utils/jsonRepair';

// Returns a natural-language recency instruction to prepend to every research
// query/prompt sent to a search or research engine (Parallel.AI, Gemini grounded
// search), so the engine prioritizes the most current window before falling
// back to older data. Window: Jan 1 of last calendar year through today.
// Kept local to this file (rather than imported from claudeAI.ts's
// getRecencyDirective, which governs the Claude synthesis stage) to avoid a
// circular import — this only needs minimal date logic.
export function getSearchRecencyInstruction(): string {
  const now = new Date();
  const currentYear = now.getFullYear();
  const todayLabel = now.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const windowStart = `January 1, ${currentYear - 1}`;
  return `RECENCY PRIORITY: Today's date is ${todayLabel}. First search for and prioritize information, data, events, and examples from ${windowStart} through today (${todayLabel}). Only if insufficient recent information is found, expand the search to the past 2-3 years. Always prefer the most recent verifiable data.\n\n`;
}

// Dynamic "last year-this year" label (e.g. "2025-2026") for inline use in query
// text that used to hardcode a fixed year range like "2024-2025" — those went
// stale the moment the calendar rolled over, silently undermining recency.
function currentYearRangeLabel(): string {
  const year = new Date().getFullYear();
  return `${year - 1}-${year}`;
}

// A strong, leading identity-anchor paragraph for search prompts, built around
// the company's domain when one is supplied. Prior versions of the Firmographic
// search queries only appended a weak parenthetical like `"Croma" (croma.com)`
// after the company name — easy for the model/search engine to treat as an
// afterthought rather than a hard identity constraint. That let "Croma" (the
// Tata-owned Indian electronics retailer) resolve to the unrelated "Croma
// Security Solutions Group plc" (a UK firm) in the Yahoo/Google Finance path;
// the same weak-hint pattern in the Gemini search prompts risked the identical
// failure mode there too, since a plain "(domain)" suffix carries no explicit
// instruction to verify identity or reject a same-named but different company.
// Mirrors the identityAnchor pattern already used in researchCompanyOverview.
function buildDomainIdentityAnchor(companyName: string, domain?: string): string {
  return domain
    ? `COMPANY TO RESEARCH: "${companyName}", operating at the domain ${domain}. This domain is the definitive identifier — company names are frequently shared by multiple unrelated businesses (e.g. a search for "Croma" could surface either the Tata-owned Indian electronics retailer at croma.com or an unrelated company that happens to share the name). Before reporting any figure or fact, confirm you are researching the specific company that operates at ${domain}. If search results surface a different company with the same or a similar name that does NOT operate at ${domain}, discard those results entirely and do not use them — even if that other company's data is more prominent or easier to find.\n\n`
    : `COMPANY TO RESEARCH: "${companyName}" (no domain provided). Company names are frequently shared by multiple unrelated businesses — if this name is ambiguous, prioritize the most prominent/likely company matching any other context given, but do not silently blend data from a differently-named or clearly distinct company.\n\n`;
}

const BASE_URL = 'https://api.parallel.ai';
const TASK_POLL_INTERVAL_MS = 4000;
// 180s. Measured live: a typical Industry Report 'base' research query
// completes in ~57s, which left almost no headroom against the previous 90s
// cap — slower/broader queries blew through it, retried, and timed out again.
// That produced the observed "4 of 6 attempts failed" (2 queries x 2 attempts)
// while only 2 queries returned data, silently halving research depth.
// Queries are dispatched concurrently (Promise.allSettled), so raising this
// bounds worst-case wall clock by the slowest single query, not the sum.
// One task, waited on for up to 6 minutes. A timeout used to abandon the
// task and start a second, billed one for the same research, which then hit
// the same limit: every call cost two tasks and returned nothing.
const TASK_TIMEOUT_MS = 360000;
const MAX_RETRIES = 0;          // no re-create on timeout (see TASK_TIMEOUT_MS)

// ── node-fetch v2 compatible timeout helper ────────────────────────────────────
// AbortSignal.timeout() is Node 17.3+ / native fetch only — not supported by
// node-fetch v2.  Use a manual AbortController + setTimeout instead.
// Read response body up to maxBytes — stops streaming early to avoid massive RAM spikes.
// Parallel.AI raw responses can be 50-100 MB; we only need the first ~300 KB to parse the JSON wrapper.
async function readBodyLimited(res: import('node-fetch').Response, maxBytes = 300_000, timeoutMs = 25_000): Promise<string> {
  const body = res.body;
  if (!body) return '';

  // Race body reading against a hard timeout — stalled streams hang forever otherwise
  return new Promise<string>((resolve) => {
    const timer = setTimeout(() => {
      try { (body as unknown as { destroy?: () => void }).destroy?.(); } catch { /* ignore */ }
      resolve('');
    }, timeoutMs);

    const chunks: Buffer[] = [];
    let total = 0;

    (body as unknown as Readable)
      .on('data', (raw: unknown) => {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        const remaining = maxBytes - total;
        if (chunk.length >= remaining) {
          chunks.push(chunk.slice(0, remaining));
          total = maxBytes;
          clearTimeout(timer);
          try { (body as unknown as { destroy?: () => void }).destroy?.(); } catch { /* ignore */ }
          resolve(Buffer.concat(chunks, maxBytes).toString('utf-8'));
        } else {
          chunks.push(chunk);
          total += chunk.length;
        }
      })
      .on('end', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks, total).toString('utf-8'));
      })
      .on('error', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks, total).toString('utf-8'));
      });
  });
}

function fetchWithTimeout(
  url: string,
  options: import('node-fetch').RequestInit,
  timeoutMs: number
): Promise<import('node-fetch').Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return fetch(url, { ...options, signal: controller.signal as any }).finally(() => clearTimeout(timer));
}

function headers() {
  return {
    'Content-Type': 'application/json',
    'x-api-key': process.env.PARALLEL_API_KEY || '',
  };
}

async function createTask(input: string, processor: 'base' | 'ultra' = 'base'): Promise<string> {
  // 15 s — this is just a lightweight POST to enqueue the task
  const res = await fetchWithTimeout(`${BASE_URL}/v1/tasks/runs`, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify({ input, processor }),
  }, 15_000);

  if (!res.ok) {
    const body = await res.text();
    if (res.status === 402) {
      // Distinct from a transient network/rate-limit failure — this means
      // the account itself is out of credit and EVERY research call across
      // every module will keep failing identically until billing is fixed
      // at platform.parallel.ai. Loud and grep-able on purpose so this
      // doesn't go unnoticed again the way it did in production before this
      // logging existed (every caller gracefully degrades to Claude-only
      // synthesis, so nothing else in the stack surfaces this loudly).
      console.error(`[parallelAI] 🚨 BILLING: Parallel.AI account has insufficient credit — every research call will fail until this is resolved. ${body}`);
    }
    throw new Error(`Parallel.AI task creation failed (${res.status}): ${body}`);
  }

  const data = (await res.json()) as { run_id: string };
  return data.run_id;
}

// The status endpoint: GET /v1/tasks/runs/{run_id}
// The result endpoint:  GET /v1/tasks/runs/{run_id}/result
// Output lives at: result.output.content.output (string)
// Parallel.AI returns the pages behind an answer in output.basis[].citations,
// not in the text. Without them a model writing from this research had no real
// URL to cite, so any link it gave was invented. Append them as a source list:
// the model can cite them, and source verification records them as retrieved.
const MAX_SOURCE_LINKS = 40;
export function withSourceList(text: string, rawResult: string): string {
  const urls: string[] = [];
  for (const m of rawResult.matchAll(/"url"\s*:\s*"(https?:\/\/[^"\s]+)"/g)) {
    if (!urls.includes(m[1])) urls.push(m[1]);
    if (urls.length >= MAX_SOURCE_LINKS) break;
  }
  if (!urls.length || !text) return text;
  return `${text}\n\nSOURCES RETRIEVED (cite only these links):\n${urls.map((u) => `- ${u}`).join('\n')}`;
}

async function pollTask(runId: string): Promise<string> {
  const deadline = Date.now() + TASK_TIMEOUT_MS;
  let lastStatus = 'unknown';

  while (Date.now() < deadline) {
    await sleep(TASK_POLL_INTERVAL_MS);

    // Check status first (lightweight) — 20 s per poll call
    const statusRes = await fetchWithTimeout(
      `${BASE_URL}/v1/tasks/runs/${runId}`,
      { headers: headers() },
      20_000
    );

    if (!statusRes.ok) {
      throw new Error(`Parallel.AI poll failed (${statusRes.status})`);
    }

    const statusData = (await statusRes.json()) as { status: string; is_active: boolean };
    lastStatus = statusData.status;

    if (statusData.status === 'failed') {
      throw new Error('Parallel.AI task failed');
    }

    if (statusData.status === 'completed' || !statusData.is_active) {
      // Fetch the actual result from the /result endpoint — 30 s (result payload can be large)
      const resultRes = await fetchWithTimeout(
        `${BASE_URL}/v1/tasks/runs/${runId}/result`,
        { headers: headers() },
        30_000
      );

      if (!resultRes.ok) {
        throw new Error(`Parallel.AI result fetch failed (${resultRes.status})`);
      }

      // Read at most 300 KB — Parallel.AI responses can be 50-100 MB raw.
      // Allocating the full body before truncation was OOM-crashing the 512MB container.
      const rawText = await readBodyLimited(resultRes);
      let resultData: { output?: { content?: { output?: string } | string } };
      try {
        resultData = JSON.parse(rawText);
      } catch {
        // Body was truncated mid-JSON — extract text via regex fallback
        const m = rawText.match(/"output"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        const extracted = m ? m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\\\/g, '\\') : '';
        return withSourceList(extracted.slice(0, 25_000), rawText);
      }

      const content = resultData?.output?.content;
      const text =
        (typeof content === 'object' && content !== null ? content.output : undefined) ||
        (typeof content === 'string' ? content : '') ||
        '';

      return withSourceList(text.length > 25_000 ? text.slice(0, 25_000) + '\n[truncated]' : text, rawText);
    }
  }

  throw new Error(`Parallel.AI task timed out after ${Math.round(TASK_TIMEOUT_MS / 1000)}s (last status: ${lastStatus}, run ${runId})`);
}

/** Public single-query wrapper used by consultingIntelligenceService */
export async function runResearchQuery(query: string): Promise<string> {
  return runResearch(query, 'base');
}

// Every Parallel.AI result passes through here; its links are recorded so a
// report can cite only pages its research actually retrieved.
async function runResearch(query: string, processor: 'base' | 'ultra' = 'base'): Promise<string> {
  const text = await runResearchOnce(query, processor);
  recordResearchLinks(text);
  return text;
}

async function runResearchOnce(query: string, processor: 'base' | 'ultra' = 'base'): Promise<string> {
  // Captured synchronously (before any await) — see runGeminiGroundedSearch's
  // use of the same pattern and usageLogger.ts's getCallerLabel doc comment.
  const source = getCallerLabel();
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const startedAt = Date.now();
    try {
      const runId = await createTask(query, processor);
      const result = await pollTask(runId);
      logParallelUsage({ source, processor, success: true, durationMs: Date.now() - startedAt });
      return result;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      logParallelUsage({ source, processor, success: false, durationMs: Date.now() - startedAt, error: lastError.message.slice(0, 300) });
      // This is the only place the real failure reason was visible before —
      // logParallelUsage only records a success:false stat, never the
      // message, and every caller up the chain (researchCompanySegments,
      // researchCompanyOverview, etc.) catches this and gracefully falls
      // back to Claude-only synthesis without ever printing why. That's the
      // right behavior for uptime, but it let a real account-billing
      // failure (Parallel.AI returning 402 "Insufficient credit") run
      // silently in production with every research call degrading to
      // training-knowledge-only and no error loud enough to notice.
      console.error(`[parallelAI] runResearch (${source}) failed:`, lastError.message);
      const isTimeout = lastError.message.includes('timed out');
      if (isTimeout && attempt < MAX_RETRIES) {
        console.warn(`[parallelAI] Attempt ${attempt + 1} timed out — retrying...`);
        continue;
      }
      throw lastError;
    }
  }
  throw lastError!;
}


// ── Competitor Discovery ─────────────────────────────────────────────────────

export async function discoverTopPlayersByIndustry(industry: string): Promise<Competitor[]> {
  const query = `
${getSearchRecencyInstruction()}Research and identify the top 10 key players (major companies) in the "${industry}" industry.

Focus on companies that are:
- Market leaders by revenue or market share
- Well-known and established in the industry
- Actively operating and relevant as of ${new Date().getFullYear()}

For each company provide:
1. Company name (exact legal or commonly known name)
2. Headquarters location (City, Country)
3. Estimated annual revenue (USD) — most recent available
4. Relevance/Leadership score (1-10, where 10 is top market leader)

Format your response as a JSON array:
[
  {
    "name": "Company Name",
    "headquarters": "City, Country",
    "estimatedRevenue": "$X billion",
    "relevanceScore": 10
  }
]

Return ONLY the JSON array, no additional text. Ensure 10 companies are returned.
`.trim();

  const raw = await runResearch(query, 'base');
  return parseTopPlayers(raw);
}

export async function discoverEmergingTechnologiesByIndustry(industry: string): Promise<Array<{ name: string; category: string; maturityLevel: string }>> {
  const query = `
${getSearchRecencyInstruction()}Research and identify the top 10 emerging and strategic technologies in the "${industry}" industry as of ${new Date().getFullYear()}.

For each technology provide:
1. Technology name
2. Category/domain (e.g., "Artificial Intelligence", "Infrastructure", "Security")
3. Current maturity level: "emerging", "growth", or "mainstream"

Include both cutting-edge technologies just entering the market AND mature technologies becoming strategic. Prioritize technologies that are:
- Actively being adopted by leading companies
- Creating competitive advantage
- Likely to disrupt the industry

Format as JSON array:
[
  {
    "name": "Technology Name",
    "category": "Category",
    "maturityLevel": "growth"
  }
]

Return ONLY the JSON array. Ensure 10 technologies are returned.
`.trim();

  const raw = await runResearch(query, 'base');
  return parseEmergingTechs(raw);
}

function parseEmergingTechs(raw: string): Array<{ name: string; category: string; maturityLevel: string }> {
  try {
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((t) => t.name && t.category)
          .map((t) => ({
            name: t.name,
            category: t.category,
            maturityLevel: t.maturityLevel || 'growth',
          }))
          .slice(0, 10);
      }
    }
  } catch (e) {
    console.error('[parallelAI] Tech parse error:', e);
  }
  return [];
}

export async function discoverIndustrySegmentsByIndustry(industry: string): Promise<string[]> {
  const query = `
${getSearchRecencyInstruction()}Research and identify the top 10 major segments or subsectors within the "${industry}" industry as of ${new Date().getFullYear()}.

Segments should represent distinct business areas, customer types, or value chains within the industry. Examples:
- For banking: Retail Banking, Corporate Banking, Investment Banking, Wealth Management, etc.
- For automotive: Electric Vehicles, Autonomous Driving, Manufacturing, Supply Chain, etc.

For each segment provide the name only.

Format as JSON array:
[
  "Segment Name 1",
  "Segment Name 2"
]

Return ONLY the JSON array. Ensure 10 segments are returned.
`.trim();

  const raw = await runResearch(query, 'base');
  return parseSegments(raw);
}

function parseSegments(raw: string): string[] {
  try {
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((s) => typeof s === 'string' && s.trim().length > 0)
          .map((s) => s.trim())
          .slice(0, 10);
      }
    }
  } catch (e) {
    console.error('[parallelAI] Segment parse error:', e);
  }
  return [];
}

function parseTopPlayers(raw: string): Competitor[] {
  try {
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((c) => c.name && c.headquarters)
          .map((c) => ({
            name: c.name,
            headquarters: c.headquarters,
            estimatedRevenue: c.estimatedRevenue || 'N/A',
            relevanceScore: c.relevanceScore || 8,
            description: `Leading player in the industry`,
          }))
          .slice(0, 10);
      }
    }
  } catch (e) {
    console.error('[parallelAI] JSON parse error:', e);
  }
  return [];
}

export async function discoverCompetitors(
  targetCompany: string,
  industryContext?: string
): Promise<Competitor[]> {
  const industryLine = industryContext
    ? `in the ${industryContext} industry`
    : `(first determine the primary industry/sector that "${targetCompany}" operates in, then identify competitors within that space)`;

  const query = `
${getSearchRecencyInstruction()}Research and identify the top 8-10 direct competitors of "${targetCompany}" ${industryLine}.

For each competitor provide:
1. Company name (exact legal or commonly known name)
2. One-sentence business description
3. Headquarters country/city
4. Estimated annual revenue (USD)
5. Approximate employee count
6. Why they are a direct competitor to ${targetCompany} (relevance score 1-10)

Format your response as a JSON array like this:
[
  {
    "name": "Company Name",
    "description": "What they do",
    "headquarters": "City, Country",
    "estimatedRevenue": "$X billion",
    "employees": "~X,000",
    "relevanceScore": 8
  }
]

Only include direct competitors — companies competing for the same customers, contracts, or market segments as ${targetCompany}. Prioritize companies with publicly available technology/digital strategy information.
`.trim();

  const raw = await runResearch(query, 'base');
  return parseCompetitors(raw);
}

function parseCompetitors(raw: string): Competitor[] {
  try {
    const jsonMatch = raw.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (Array.isArray(parsed)) {
        return parsed.filter((c) => c.name && c.description).slice(0, 10);
      }
    }
  } catch {
    // fall through to manual parse
  }

  // Fallback: extract names from plain text
  const lines = raw.split('\n').filter((l) => l.trim());
  const competitors: Competitor[] = [];
  let current: Partial<Competitor> | null = null;

  for (const line of lines) {
    const nameMatch = line.match(/^\d+[.)]\s+(.+?)(?:\s[-–]\s|$)/);
    if (nameMatch) {
      if (current?.name) competitors.push(current as Competitor);
      current = { name: nameMatch[1].trim(), description: '', relevanceScore: 7 };
    } else if (current && line.length > 20) {
      current.description = current.description
        ? current.description
        : line.trim().replace(/^[-–•]\s*/, '');
    }
  }
  if (current?.name) competitors.push(current as Competitor);

  return competitors.slice(0, 10);
}

// ── Company Profile Research ─────────────────────────────────────────────────

export async function researchCompany(
  companyName: string,
  targetCompany: string,
  industryContext?: string
): Promise<string> {
  const sectorLine = industryContext
    ? `in the ${industryContext} sector`
    : '(determine the relevant industry sector from the companies involved)';
  const query = `
${getSearchRecencyInstruction()}Conduct detailed research on "${companyName}" for a competitive benchmarking analysis against "${targetCompany}" ${sectorLine}.

Research and report on the following dimensions. For each, cite the specific source (press release, annual report, earnings call, job postings, news article):

1. ERP & Core IT Stack
   - Which ERP system(s) do they use? (SAP, Oracle, Microsoft, custom?)
   - Cloud vs. on-premise? Any recent migrations?
   - Key technology partners

2. Digital Commerce & Customer Platform
   - Do they have ecommerce or self-service portal capabilities?
   - Any marketplace or B2B digital ordering?
   - Customer-facing digital products

3. AI / ML & Automation Investments
   - Named AI initiatives or vendor partnerships (Microsoft, Salesforce, etc.)
   - Deployed automation tools (RPA, intelligent document processing, etc.)
   - AI hiring signals from job postings

4. Estimated Annual IT Spend
   - IT spend as % of revenue (use Gartner/IDC benchmarks for the sector if not disclosed)
   - Any disclosed technology investments, CAPEX for digital transformation
   - Note if spend was suppressed (restructuring, bankruptcy) or elevated (post-IPO, digital transformation)

5. Stated IT Priority / Focus Area
   - What technology themes dominate their public messaging?
   - CEO/CIO public statements on tech priorities
   - Recent conference presentations

6. Financial Overview
   - Revenue (most recent year)
   - Employee count
   - Recent major events (acquisitions, restructuring, new contracts)

Cite every claim with a source. State "Not publicly disclosed" for any unavailable information.
`.trim();

  return runResearch(query, 'base');
}

// ── Google Custom Search JSON API — fallback when Parallel.AI comes up short ──
// A distinct third search backend (separate from Gemini's built-in Google
// Search grounding tool) for cases where Parallel.AI's crawl-based research
// returns thin or empty results for a specific query — most likely for a
// company's careers portal or LinkedIn Jobs page specifically, since those
// are often JS-rendered/paginated in ways a general crawl can miss. Requires
// GOOGLE_API_KEY + GOOGLE_CSE_ID (a Programmable Search Engine ID) to be set;
// no-ops with a warning (same pattern as the Gemini key check below) if
// either is absent, so this stays inert until credentials are configured
// rather than breaking the module.
const GOOGLE_CSE_TIMEOUT_MS = 20_000;

async function runGoogleCustomSearch(query: string): Promise<string> {
  const source = getCallerLabel();
  const apiKey = process.env.GOOGLE_API_KEY;
  const cseId = process.env.GOOGLE_CSE_ID;
  if (!apiKey || !cseId) {
    console.warn('GOOGLE_API_KEY/GOOGLE_CSE_ID not set — skipping Google Custom Search fallback');
    return '';
  }

  const startedAt = Date.now();
  try {
    const url = `https://www.googleapis.com/customsearch/v1?key=${apiKey}&cx=${cseId}&q=${encodeURIComponent(query)}&num=10`;
    const res = await fetchWithTimeout(url, {}, GOOGLE_CSE_TIMEOUT_MS);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`Google Custom Search failed: ${res.status} — ${errText.slice(0, 200)}`);
      logParallelUsage({ source: `googleCSE:${source}`, processor: 'google-cse', success: false, durationMs: Date.now() - startedAt });
      return '';
    }
    const data = await res.json() as { items?: Array<{ title?: string; link?: string; snippet?: string }> };
    const items = data.items || [];
    // Google bills the query whether or not it returned results — count it as
    // billed here (success: true) and let the zero-items case be visible via
    // the empty return value to callers, not conflated with an API failure.
    logParallelUsage({ source: `googleCSE:${source}`, processor: 'google-cse', success: true, durationMs: Date.now() - startedAt });
    if (items.length === 0) return '';
    return items
      .map((item) => `${item.title || 'Untitled'}\n${item.snippet || ''}\nURL: ${item.link || ''}`)
      .join('\n\n');
  } catch (err) {
    console.warn('Google Custom Search error:', err instanceof Error ? err.message : err);
    logParallelUsage({ source: `googleCSE:${source}`, processor: 'google-cse', success: false, durationMs: Date.now() - startedAt });
    return '';
  }
}

/**
 * Runs a Parallel.AI query, and if the result looks too thin to be useful
 * (empty, or under a length threshold — a rough proxy for "the crawl didn't
 * find the actual page"), falls back to a Google Custom Search query for the
 * same information. Used for IT Jobs' careers-portal and LinkedIn-jobs
 * queries specifically, where Parallel.AI's general-purpose crawl is most
 * likely to come up short on a JS-heavy or paginated jobs listing page.
 */
// googleQuery defaults to `query` for existing callers, but should be passed
// explicitly as a short keyword-style query where the caller's primary query
// is a long natural-language instructional paragraph — see the note on
// runResearchDualEngine below for why that matters for Google CSE specifically.
async function runResearchWithGoogleFallback(query: string, minUsefulLength = 200, googleQuery: string = query): Promise<string> {
  const primary = await runResearch(query, 'base').catch(() => '');
  if (primary && primary.trim().length >= minUsefulLength) return primary;
  const fallback = await runGoogleCustomSearch(googleQuery).catch(() => '');
  if (!fallback) return primary; // keep whatever thin result Parallel.AI gave, if any
  return primary
    ? `${primary}\n\n[Supplemented via Google Custom Search — Parallel.AI result was insufficient]\n${fallback}`
    : `[Via Google Custom Search — Parallel.AI returned no result]\n${fallback}`;
}

/**
 * Runs Parallel.AI AND Google Custom Search unconditionally and merges both,
 * rather than only falling back to Google when Parallel.AI looks thin. Used
 * specifically for the LinkedIn Jobs query: LinkedIn's own pages are
 * JS-rendered and aggressively bot-gated, so a "was the result long enough"
 * heuristic is a weak signal that Parallel.AI actually reached the real jobs
 * listing rather than a login wall or an unrelated page that happened to
 * return plenty of (wrong) text — always cross-checking against a second,
 * independent engine gives LinkedIn coverage genuine redundancy instead of
 * a single point of failure.
 */
// googleQuery is a SEPARATE, short keyword-style query for the Google Custom
// Search leg — Google CSE is a keyword-matching API, not an LLM, so reusing
// Parallel.AI's long natural-language instructional paragraph here dilutes
// the actual signal (company name, "linkedin", "jobs") into 100+ words of
// task instructions and returns noise or nothing useful. Callers should pass
// a plain search-engine-style query (e.g. `site:linkedin.com/jobs "Acme"
// software engineer`) instead of reusing the Parallel.AI research prompt.
// TEMPORARY diagnostics hook (debugging live LinkedIn coverage gap) — captures
// what each engine leg actually returned for the most recent dual-engine call,
// so the caller can surface it in the job result without needing server log
// access. Safe to remove once the LinkedIn coverage issue is resolved.
export let lastDualEngineDiagnostics: Record<string, unknown> = {};

async function runResearchDualEngine(query: string, googleQuery: string): Promise<string> {
  const [primaryResult, fallbackResult] = await Promise.allSettled([
    runResearch(query, 'base'),
    runGoogleCustomSearch(googleQuery),
  ]);
  const primary = primaryResult.status === 'fulfilled' ? primaryResult.value : '';
  const fallback = fallbackResult.status === 'fulfilled' ? fallbackResult.value : '';
  lastDualEngineDiagnostics = {
    googleQuery,
    primaryStatus: primaryResult.status,
    primaryLength: primary.length,
    primaryPreview: primary.slice(0, 300),
    primaryError: primaryResult.status === 'rejected' ? String(primaryResult.reason) : undefined,
    fallbackStatus: fallbackResult.status,
    fallbackLength: fallback.length,
    fallbackPreview: fallback.slice(0, 500),
    fallbackError: fallbackResult.status === 'rejected' ? String(fallbackResult.reason) : undefined,
  };
  if (primary && fallback) return `${primary}\n\n[Cross-checked via Google Custom Search]\n${fallback}`;
  return primary || fallback;
}

// ── Gemini Google Search grounding — vendor ↔ target relationship ────────────

const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const GEMINI_TIMEOUT_MS = 45_000;

// ── Model selection ──────────────────────────────────────────────────────────
// gemini-2.5-flash is deprecated: Google's pricing page lists it as shutting
// down on 2026-10-02, and access is already restricted to accounts with prior
// usage. Every grounded lookup in the app goes through here (Sales Play II
// executives and LinkedIn verification, firmographics, spend, Competition
// Benchmarking), so on shutdown they would all start returning empty text —
// and silently, because a failed call below degrades to '' rather than throws.
//
// gemini-3.8-flash is the current stable Flash with Google Search grounding.
// Its tokens cost more ($0.75/$3.75 vs $0.30/$2.50 per MTok) but grounding —
// the dominant cost of these calls — drops from $35 to $14 per 1,000, with
// 5,000 free a month.
//
// The fallback exists because the new model ID could not be verified before
// deploying (the Gemini key lives only on the server). If the primary is
// rejected as unknown, the call retries on the old model instead of failing,
// and the model that actually served is what gets logged — so the usage log
// shows directly whether the switch took. Override with GEMINI_SEARCH_MODEL.
const GEMINI_PRIMARY_MODEL = process.env.GEMINI_SEARCH_MODEL || 'gemini-3.8-flash';
const GEMINI_FALLBACK_MODEL = 'gemini-2.5-flash';

// Once the primary has been rejected as unknown, stop paying a failed round
// trip on every call for the life of the process.
let geminiPrimaryRejected = false;

function isUnknownModelError(status: number, body: string): boolean {
  if (status === 404) return true;
  return status === 400 && /model|not found|not supported|unsupported/i.test(body);
}

// POSTs a generateContent request, preferring the primary model. Returns the
// response along with the model that produced it, so callers log the truth.
async function geminiGenerate(apiKey: string, body: unknown): Promise<{ res: Awaited<ReturnType<typeof fetchWithTimeout>>; model: string }> {
  // Same accuracy rules as every Claude call (see accuracyDirective).
  body = { systemInstruction: { parts: [{ text: accuracyDirective() }] }, ...(body as Record<string, unknown>) };
  const post = async (model: string) => {
    const res = await fetchWithTimeout(
      `${GEMINI_BASE}/models/${model}:generateContent?key=${apiKey}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
      GEMINI_TIMEOUT_MS
    );
    // Record the pages this answer is grounded on: the grounding sources only,
    // never links that appear in the model's own text.
    if (res.ok) {
      res.clone().json().then((data: { candidates?: { groundingMetadata?: { groundingChunks?: { web?: { uri?: string } }[] }; urlContextMetadata?: { urlMetadata?: { retrievedUrl?: string }[] } }[] }) => {
        const uris = (data.candidates || []).flatMap((c) => [
          ...(c.groundingMetadata?.groundingChunks || []).map((g) => g.web?.uri || ''),
          ...(c.urlContextMetadata?.urlMetadata || []).map((u) => u.retrievedUrl || ''),
        ]).filter(Boolean);
        recordResearchLinks(uris);
      }).catch(() => undefined);
    }
    return res;
  };

  if (!geminiPrimaryRejected && GEMINI_PRIMARY_MODEL !== GEMINI_FALLBACK_MODEL) {
    const res = await post(GEMINI_PRIMARY_MODEL);
    if (res.ok) return { res, model: GEMINI_PRIMARY_MODEL };
    const errText = await res.text().catch(() => '');
    if (!isUnknownModelError(res.status, errText)) {
      // A real failure (rate limit, bad request) on a valid model — surface
      // it as-is rather than masking it by silently switching models.
      return { res: new Response(errText, { status: res.status }) as unknown as Awaited<ReturnType<typeof fetchWithTimeout>>, model: GEMINI_PRIMARY_MODEL };
    }
    geminiPrimaryRejected = true;
    console.warn(`[gemini] model "${GEMINI_PRIMARY_MODEL}" rejected (${res.status}), falling back to ${GEMINI_FALLBACK_MODEL}: ${errText.slice(0, 160)}`);
  }
  return { res: await post(GEMINI_FALLBACK_MODEL), model: GEMINI_FALLBACK_MODEL };
}

interface GeminiGroundingSource {
  title: string;
  uri: string;
}

export async function runGeminiGroundedSearch(prompt: string, source: string): Promise<{ text: string; sources: GeminiGroundingSource[] }> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn('GEMINI_API_KEY not set — skipping Gemini grounded search');
    return { text: '', sources: [] };
  }

  const { res, model } = await geminiGenerate(apiKey, {
        contents: [{ parts: [{ text: prompt }] }],
        tools: [{ google_search: {} }],
        // temperature: 0 — these lookups (revenue figures, firmographic facts,
        // spend estimates) are meant to be factual extraction, not creative
        // generation. Without this, Gemini's default sampling temperature made
        // the same company query return a different figure/ticker/source on
        // different calls — the root cause of "different users get different
        // results for the same company" in the Firmographic module.
        generationConfig: { temperature: 0 },
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.warn(`Gemini search failed: ${res.status} — ${errText.slice(0, 200)}`);
    return { text: '', sources: [] };
  }

  const bodyText = await readBodyLimited(res, 300_000, 20_000);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let data: any;
  try {
    data = JSON.parse(bodyText);
  } catch {
    return { text: '', sources: [] };
  }

  const candidate = data?.candidates?.[0];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const text = ((candidate?.content?.parts || []) as any[]).map((p) => p.text || '').join('').trim();
  const chunks = candidate?.groundingMetadata?.groundingChunks || [];
  const sources: GeminiGroundingSource[] = (chunks as Record<string, unknown>[])
    .map((c) => c.web as Record<string, unknown> | undefined)
    .filter((w): w is Record<string, unknown> => !!w?.uri)
    .map((w) => ({ title: String(w.title || w.uri), uri: String(w.uri) }));

  logGeminiUsage({ source, model, usageMetadata: data?.usageMetadata, groundingUsed: true });

  return { text, sources };
}

// ── Gemini url_context — fetch a company's own webpage directly ──────────────

async function fetchCompanyWebpage(domain: string, source: string): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn('GEMINI_API_KEY not set — skipping company webpage fetch');
    return '';
  }

  const url = domain.startsWith('http') ? domain : `https://${domain}`;
  const prompt = `Fetch the page at ${url} (and its "About Us" / "Who We Are" page if linked from it) and summarize, in your own words, what the company does: its products/services, business lines, target customers, and scale. Use only what is actually on the page — do not add outside knowledge.`;

  try {
    const { res, model } = await geminiGenerate(apiKey, {
      contents: [{ parts: [{ text: prompt }] }],
      tools: [{ url_context: {} }],
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`Gemini url_context fetch failed: ${res.status} — ${errText.slice(0, 200)}`);
      return '';
    }

    const bodyText = await readBodyLimited(res, 300_000, 20_000);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let data: any;
    try {
      data = JSON.parse(bodyText);
    } catch {
      return '';
    }

    const candidate = data?.candidates?.[0];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const text = ((candidate?.content?.parts || []) as any[]).map((p) => p.text || '').join('').trim();
    logGeminiUsage({ source, model, usageMetadata: data?.usageMetadata, groundingUsed: false });
    return text;
  } catch (err) {
    console.warn('Gemini url_context fetch threw:', err);
    return '';
  }
}

// ── Gemini Google Search grounding — company revenue lookup ──────────────────

export interface GeminiRevenueResult {
  latestRevenue: string;       // formatted, e.g. "$94.83B"
  latestRevenueRaw?: number;   // raw numeric amount, in native currency units
  revenueYear: string;
  currency?: string;
  yoyGrowth?: number;
  previousRevenue?: string;
  previousRevenueRaw?: number; // raw numeric amount, in native currency units
  previousYear?: string;
  source?: string;             // publication / filing cited
  revenueDrivers?: string;     // primary growth drivers — product lines, regions, acquisitions
  regionalBreakdown?: string;  // revenue by geography/segment/subsidiary, if disclosed
  sourceType?: string;         // explicit transparency: official filing vs third-party estimate
}

function buildRevenuePrompt(companyName: string, domain: string | undefined, isPublic: boolean | undefined, simplified: boolean): string {
  const identityAnchor = buildDomainIdentityAnchor(companyName, domain);
  const scopeHint = isPublic === false
    ? 'This is a privately-held company — provide the best available estimate from reliable business intelligence databases (e.g. ZoomInfo, Tracxn, RocketReach), industry reports, funding announcements, or press releases that cite a revenue figure.'
    : "This is a publicly-traded company — provide the latest audited FY (Fiscal Year) or TTM (Trailing Twelve Months) revenue as reported in its financial statements (10-K / annual report / regional regulatory filing), Yahoo Finance, or Google Finance.";

  // Ask for the raw native-currency number rather than trusting the model to do
  // USD conversion/formatting itself — that step is done deterministically in
  // code afterwards via formatRevenueUSD(), since LLM-formatted USD figures were
  // observed to skip conversion entirely (e.g. returning "₹9.0 Lakh" unconverted).
  const rawAmountRule = `RAW AMOUNT RULE (critical — apply to latestRevenueRaw AND previousRevenueRaw):
- These must be the PLAIN NUMBER in the company's NATIVE reporting currency's base unit (e.g. dollars, rupees, euros) — NOT abbreviated, NOT in millions/billions/lakhs/crore, and NOT converted to USD.
- Example: if revenue is "₹9 Lakh", latestRevenueRaw is 900000 (not 9, not "9L"). If revenue is "$485 million", latestRevenueRaw is 485000000.
- latestRevenue/previousRevenue (the display strings) can be a human-readable figure in the native currency for reference, but latestRevenueRaw/previousRevenueRaw MUST be the precise unabbreviated number. USD conversion of these figures is handled deterministically in code afterwards — do not attempt the conversion yourself.`;

  if (simplified) {
    // Fallback prompt: fewer constraints, in case the structured version made the
    // model over-cautious about qualifying as a "credible" search result. Keeps
    // the identity anchor regardless — a looser prompt is exactly where a wrong-
    // company match is most likely to slip through unchallenged.
    return `${getSearchRecencyInstruction()}${identityAnchor}What was ${companyName}'s latest reported annual revenue? ${scopeHint}

${rawAmountRule}

Reply with ONLY this JSON object, nothing else: {"latestRevenue": "<human-readable figure in native currency>", "latestRevenueRaw": <plain unabbreviated number in native currency, per the rule above>, "revenueYear": "<fiscal year label>", "currency": "<3-letter ISO code of the company's NATIVE reporting currency>", "yoyGrowth": <number or null>, "previousRevenue": "<prior year figure in native currency, or null>", "previousRevenueRaw": <plain unabbreviated number or null>, "previousYear": "<prior fiscal year label or null>", "source": "<where this came from>", "revenueDrivers": "<primary revenue drivers — product lines, regions, or acquisitions — or null>", "regionalBreakdown": "<revenue by region/segment if available, or null>", "sourceType": "<'Official regulatory filing' or 'Third-party intelligence platform', or null>"}`;
  }

  return `${getSearchRecencyInstruction()}${identityAnchor}Provide a comprehensive breakdown of the annual revenue for "${companyName}"${domain ? ` (${domain})` : ''}, structured as follows:

1. CORE REVENUE DATA (the only REQUIRED part — find this first, and report it even if you cannot confidently fill in parts 2-5 below) — ${scopeHint}
2. CURRENCY CONVERSION — state the figure in its native reported currency; USD conversion is handled deterministically in code from the raw figure you provide (see RAW AMOUNT RULE), not by you.
3. GROWTH & TRENDS (optional — fill in if known) — the year-over-year (YoY) growth percentage, and the primary revenue drivers (specific product lines, geographic regions, or recent acquisitions) behind that growth.
4. REGIONAL OR SEGMENT BREAKDOWN (optional — fill in only if disclosed) — revenue by major geographic region or business subsidiary/segment.
5. DATA SOURCES & TRANSPARENCY (optional — best effort) — state whether this figure comes from an official regulatory filing (e.g. SEC 10-K, a regional company registrar) or a third-party intelligence platform (e.g. ZoomInfo, Tracxn, RocketReach, a news report) if you can tell; use null if genuinely unclear rather than withholding the revenue figure over it.

IMPORTANT: parts 3-5 are enrichment, not gates. A found revenue number with those three fields null is a SUCCESS, not a reason to return {"latestRevenue": null} — only return null for latestRevenue itself if you truly cannot find any credible revenue figure at all.

${rawAmountRule}

Return ONLY a JSON object (no markdown, no explanation) with this exact shape:
{
  "latestRevenue": "human-readable figure in the company's native currency, e.g. ₹9 Lakh or $485 million",
  "latestRevenueRaw": <plain unabbreviated number in native currency, per the RAW AMOUNT RULE above>,
  "revenueYear": "fiscal year label, e.g. FY${new Date().getFullYear()} or ${new Date().getFullYear()} (or 'TTM' if using trailing twelve months)",
  "currency": "3-letter ISO code of the company's NATIVE reporting currency, e.g. INR",
  "yoyGrowth": <number, year-over-year growth percent, or null if unknown>,
  "previousRevenue": "prior year figure in native currency, or null",
  "previousRevenueRaw": <plain unabbreviated number in native currency, or null>,
  "previousYear": "prior fiscal year label, or null",
  "source": "the specific publication, filing, or platform the figure came from, e.g. 'SEC 10-K FY${new Date().getFullYear()}' or 'ZoomInfo'",
  "revenueDrivers": "1-2 sentences on the primary drivers behind the revenue/growth — specific product lines, geographic regions, or recent acquisitions — or null if not determinable",
  "regionalBreakdown": "revenue by major geographic region or business subsidiary if disclosed, e.g. 'North America: $2.1B, EMEA: $1.4B, APAC: $0.9B', or null if not disclosed",
  "sourceType": "EXACTLY one of: 'Official regulatory filing' or 'Third-party intelligence platform', or null if genuinely unclear — do not withhold latestRevenue just because this is uncertain"
}

If you cannot find a credible, sourced revenue figure, return exactly: {"latestRevenue": null}`;
}

// Parses a human-readable revenue string (e.g. "₹9.0 Lakh", "$485 million",
// "₹4,020 Cr", "€11.6B") into a plain unabbreviated number, for cases where
// the model didn't supply the requested raw numeric field directly.
const CJK_MAGNITUDE_UNITS: Record<string, number> = {
  // 万/萬 = 10^4, 億/亿 = 10^8, 兆 = 10^12 (Japanese/Chinese)
  '万': 1e4, '萬': 1e4, '億': 1e8, '亿': 1e8, '兆': 1e12,
};

const ASCII_MAGNITUDE_UNITS: Record<string, number> = {
  lakh: 1e5, lac: 1e5,
  crore: 1e7, cr: 1e7,
  thousand: 1e3, k: 1e3,
  million: 1e6, mn: 1e6, m: 1e6,
  billion: 1e9, bn: 1e9, b: 1e9,
  // Compound Indian magnitude phrases (order as commonly written)
  'lakh crore': 1e12, 'lac crore': 1e12,
  'thousand crore': 1e10,
};

function parseNativeRevenueString(value: string | null | undefined): number | null {
  if (!value) return null;
  const cleaned = value.replace(/[,₹$€£¥]/g, '').trim();

  // CJK magnitude units are a single specific character immediately after
  // the number, often directly abutting a currency-name character with no
  // separator (e.g. "50兆円" = 50 trillion yen, where 円 means "yen"). Match
  // only the known magnitude character itself — a greedy run of any CJK
  // character would glom the trailing currency word into the "unit" too
  // ("兆円"), which matches nothing and silently parses as unit-less.
  const cjkMatch = cleaned.match(/(-?\d+(?:\.\d+)?)\s*([万萬億亿兆])/);
  if (cjkMatch) {
    const num = parseFloat(cjkMatch[1]);
    if (!isNaN(num)) return num * CJK_MAGNITUDE_UNITS[cjkMatch[2]];
  }

  // ASCII/romanized units — capture up to two words so compound Indian
  // magnitude phrases ("Lakh Crore" = 1e5 * 1e7 = 1e12, common for
  // large-conglomerate revenue like Mahindra Group's ~₹2 Lakh Crore) are
  // read as a single unit instead of only the first word — previously
  // "₹2 Lakh Crore" silently dropped "Crore" entirely and parsed as literal
  // 2 Lakh (1e5), producing a revenue figure ~1e7x too small ("$2K" instead
  // of "$23.8B").
  const match = cleaned.match(/(-?\d+(?:\.\d+)?)\s*([a-zA-Z]+(?:\s+[a-zA-Z]+)?)?/);
  if (!match) return null;
  const num = parseFloat(match[1]);
  if (isNaN(num)) return null;
  const rawUnit = (match[2] || '').toLowerCase().trim();
  // Try the full two-word capture first (handles compound phrases), then
  // fall back to just its first word (handles the common single-unit case,
  // where the regex may have opportunistically captured a trailing
  // unrelated word like "annually").
  const mult = ASCII_MAGNITUDE_UNITS[rawUnit] ?? ASCII_MAGNITUDE_UNITS[rawUnit.split(/\s+/)[0] || ''] ?? 1;
  return num * mult;
}

// Formats a raw USD amount as "$X,XXXM" — always in millions (per the Spend
// module's display rule), never switching to Billions like formatRevenueUSD.
function formatUSDMillion(raw: number): string {
  const sign = raw < 0 ? '-' : '';
  const millions = Math.abs(raw) / 1e6;
  return `${sign}$${millions.toLocaleString(undefined, { maximumFractionDigits: 1 })}M`;
}

// Currencies that use the lakh/crore (or equivalent regional) numbering
// system, where large company-scale figures are conventionally stated with
// a magnitude unit (Lakh/Crore) rather than as a bare number.
export const LAKH_CRORE_CURRENCIES = new Set(['INR', 'NPR', 'PKR', 'BDT', 'LKR']);

/**
 * Flags a parsed native-currency amount as implausible for a real company's
 * annual revenue. Real companies researched via this lookup virtually always
 * report at least several lakh in revenue — a raw value under that threshold
 * almost always means the model stated a bare number without its magnitude
 * unit (e.g. "₹9,971" meant "₹9,971 Crore" — Indian financial tables often
 * state the unit once in a header rather than repeating it per value, and
 * the model dropped that context when quoting the figure). No string parser
 * can recover a magnitude that was never actually stated, so this must be
 * caught as a validity check rather than a parsing fix — the fix for
 * genuinely malformed strings (missing "Crore" suffix, CJK units, etc.) was
 * already made in parseNativeRevenueString; this catches the case where the
 * unit was never present in the source text at all (e.g. Taj Hotels
 * resolving to "$120" instead of ~$1.2B).
 */
export function isImplausibleNativeAmount(raw: number, currency: string): boolean {
  if (!LAKH_CRORE_CURRENCIES.has(currency.toUpperCase())) return false;
  return Math.abs(raw) > 0 && Math.abs(raw) < 1e6; // < 10 Lakh
}

/**
 * Generic grounded-search-and-parse helper for callers that just want a JSON
 * object back (competitor selection, research fan-out, etc.) rather than
 * hand-rolling their own runGeminiGroundedSearch + parse each time. Returns
 * null on empty response or unparseable JSON — callers should treat that as
 * "unverified" per this app's "never state what you couldn't confirm" rule,
 * not retry silently into a fabricated fallback.
 */
export async function runGeminiGroundedJSON<T>(prompt: string, source: string): Promise<Partial<T> | null> {
  const { text } = await runGeminiGroundedSearch(prompt, source).catch(() => ({ text: '', sources: [] }));
  if (!text) return null;
  return parseGeminiJson<T>(text);
}

export interface ExecutiveLinkedInVerification {
  linkedinUrl?: string;
  currentCompanyMatches: boolean;
}

/**
 * Sales Play II names a specific executive per win theme, which is exactly
 * the kind of claim most likely to be stale (people change jobs constantly)
 * or outright hallucinated. This independently re-checks the name+title
 * Claude proposed via Gemini grounded search against LinkedIn, and only
 * confirms it if the profile found currently lists targetAccount as the
 * employer — a title/company match on its own (without a name) is not
 * enough, since that's exactly the kind of plausible-but-wrong guess this
 * check exists to catch.
 */
export async function verifyExecutiveLinkedIn(
  name: string,
  title: string,
  targetAccount: string
): Promise<ExecutiveLinkedInVerification> {
  const prompt = `${getSearchRecencyInstruction()}Search for the LinkedIn profile of "${name}", reported to hold the title "${title}" at "${targetAccount}".

Confirm two things:
1. A LinkedIn profile for this specific person exists and is findable.
2. That profile CURRENTLY lists "${targetAccount}" (or an unambiguous variant of that company name) as their current employer — not a former employer.

Return ONLY this JSON, no markdown fences:
{"linkedinUrl": "https://www.linkedin.com/in/... or null if not found", "currentCompanyMatches": true or false}

Set "currentCompanyMatches" to true ONLY if you have clear, current evidence. If the person cannot be found, the profile is ambiguous, or ${targetAccount} is listed as a past (not current) employer, return {"linkedinUrl": null, "currentCompanyMatches": false}. Never guess.`;

  const result = await runGeminiGroundedJSON<ExecutiveLinkedInVerification>(prompt, 'verifyExecutiveLinkedIn');
  if (!result || !result.currentCompanyMatches || !result.linkedinUrl) {
    return { currentCompanyMatches: false };
  }
  return { linkedinUrl: result.linkedinUrl, currentCompanyMatches: true };
}

export interface ExecutiveDiscoveryResult {
  name: string;
  title: string;
  linkedinUrl: string;
}

interface ExecutiveResearchCandidate {
  name?: string | null;
  title?: string | null;
}

interface ExecutiveResearchResponse {
  regionalHead?: ExecutiveResearchCandidate | null;
  lieutenants?: ExecutiveResearchCandidate[] | null;
  siteLeaders?: ExecutiveResearchCandidate[] | null;
}

/**
 * Fallback for when Claude declines to name anyone for a Sales Play II win
 * theme (it's instructed to omit the name rather than guess when unsure —
 * see synthesizeSalesPlay2's prompt — which in practice means it names
 * someone only rarely). Rather than leaving the Target Executive column
 * permanently empty, ask Gemini's grounded search to find a real current
 * executive using an "expert corporate researcher" framing (a company/
 * department/geography leadership-mapping brief) rather than a single
 * yes/no name lookup — this surfaces a small slate of real candidates
 * (regional head, SVP/VP lieutenants, site leaders) instead of gambling
 * everything on one direct "who owns X" query. The top candidate found is
 * still independently re-verified via verifyExecutiveLinkedIn below before
 * ever reaching the UI, same bar as a Claude-proposed name.
 */
export async function discoverVerifiedExecutive(
  targetAccount: string,
  targetDepartment: string,
  themeContext: string
): Promise<ExecutiveDiscoveryResult | null> {
  const prompt = `Act as an expert corporate researcher and executive recruiter. I need to identify the current senior leadership and CXO-level executives for a specific company, within a precise department and geographic region.

- Company Name: ${targetAccount}
- Target Department/Function: ${targetDepartment} (context: ${themeContext})
- Geographic Context: Global / worldwide (company headquarters and primary operating regions) — this account has no specific region on file, so search broadly rather than assuming one

Please find:
1. Ultimate Regional Head / CXO: Name and exact title of the highest-ranking executive for this department (globally, or at the company's primary headquarters region).
2. Functional Lieutenants (SVP/VP Level): Currently active Senior VPs or Vice Presidents leading sub-functions or business units in this department.
3. Local Site/Center Leaders (if applicable): Managing Directors or site heads who oversee physical operations or regional hubs for this team.

Ensure the data reflects current leaders only, active as of ${new Date().getFullYear()} — never a former titleholder. Avoid listing mid-level managers or directors unless they are a primary site head. Only include a person if you have clear evidence they currently hold that role; omit any tier entirely (null) rather than guessing.

Return ONLY this JSON, no markdown fences:
{
  "regionalHead": {"name": "Full Name", "title": "Exact title"} or null,
  "lieutenants": [{"name": "Full Name", "title": "Exact title"}] or [],
  "siteLeaders": [{"name": "Full Name", "title": "Exact title"}] or []
}`;

  const result = await runGeminiGroundedJSON<ExecutiveResearchResponse>(prompt, 'discoverVerifiedExecutive');
  if (!result) return null;

  // Preference order matches how directly each tier maps to "owns this
  // department": the regional/global head first, then the first named
  // lieutenant, then the first named site leader — never more than one
  // candidate is carried forward, since verifyExecutiveLinkedIn below (and
  // the UI) only ever show a single Target Executive per win theme.
  const candidate: ExecutiveResearchCandidate | undefined =
    (result.regionalHead?.name && result.regionalHead?.title ? result.regionalHead : undefined) ??
    result.lieutenants?.find((c) => c?.name && c?.title) ??
    result.siteLeaders?.find((c) => c?.name && c?.title);

  if (!candidate?.name || !candidate?.title) return null;

  // The research prompt above surfaces plausible current titleholders but
  // doesn't itself confirm employment — reuse the same LinkedIn re-check
  // applied to a Claude-proposed name so a discovered candidate clears the
  // identical bar before ever reaching the UI.
  const verification = await verifyExecutiveLinkedIn(candidate.name, candidate.title, targetAccount);
  if (!verification.currentCompanyMatches || !verification.linkedinUrl) return null;

  return { name: candidate.name, title: candidate.title, linkedinUrl: verification.linkedinUrl };
}

export function parseGeminiJson<T>(text: string): Partial<T> | null {
  // Strip markdown code fences if present
  const cleaned = text.replace(/```(?:json)?\s*/gi, '').replace(/```\s*$/gm, '').trim();

  // Try direct parse first
  try {
    return JSON.parse(cleaned);
  } catch { /* fall through to regex extraction */ }

  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;
  // Repairs an unescaped double quote inside a string value — grounded answers
  // quote filings verbatim (Microsoft's 10-K advertising note, 2026-10-14), and
  // one stray quote otherwise throws away the whole response.
  try {
    return parseJsonRepairingQuotes(jsonMatch[0]) as Partial<T>;
  } catch {
    return null;
  }
}

export async function geminiRevenueLookup(
  companyName: string,
  domain?: string,
  isPublic?: boolean
): Promise<GeminiRevenueResult | null> {
  for (const simplified of [false, true]) {
    const prompt = buildRevenuePrompt(companyName, domain, isPublic, simplified);
    try {
      const { text } = await runGeminiGroundedSearch(prompt, 'geminiRevenueLookup');
      if (!text) {
        console.warn(`[gemini] Revenue lookup for ${companyName} (simplified=${simplified}) returned empty text`);
        continue;
      }

      const parsed = parseGeminiJson<GeminiRevenueResult>(text);
      if (!parsed) {
        console.warn(`[gemini] Revenue lookup for ${companyName} (simplified=${simplified}) — unparseable response: ${text.slice(0, 200)}`);
        continue;
      }
      if (!parsed.latestRevenue) {
        console.warn(`[gemini] Revenue lookup for ${companyName} (simplified=${simplified}) — no revenue found in response`);
        continue;
      }

      // Deterministically reformat to USD per the Firmographic module rule
      // (USD Millions unless >= $1B, native-currency figure in brackets) rather
      // than trusting the model's own USD conversion — it was observed to
      // sometimes skip conversion entirely and return the native figure as-is.
      // Prefer parsing the human-readable string (e.g. "₹1,98,639 Cr") over the
      // model-computed latestRevenueRaw field — stating a figure it already read
      // is far more reliable for an LLM than doing the raw multiplication itself;
      // large Indian-numbering conversions (lakh/crore) were observed to come back
      // off by 10x-1000x when trusting the raw field. Only fall back to the raw
      // field if the string doesn't parse.
      const currency = parsed.currency || 'USD';
      let latestRaw = parseNativeRevenueString(parsed.latestRevenue) ?? (typeof parsed.latestRevenueRaw === 'number' ? parsed.latestRevenueRaw : null);
      let previousRaw = parseNativeRevenueString(parsed.previousRevenue) ?? (typeof parsed.previousRevenueRaw === 'number' ? parsed.previousRevenueRaw : null);

      // Both the string parse AND the model's own raw field can independently
      // land on the same implausibly-small number when the model omits the
      // magnitude unit entirely (see isImplausibleNativeAmount) — discard and
      // retry with the alternate prompt rather than confidently displaying a
      // figure known to be wrong (e.g. "$120" for a hotel chain).
      if (latestRaw != null && isImplausibleNativeAmount(latestRaw, currency)) {
        console.warn(`[gemini] Revenue lookup for ${companyName} (simplified=${simplified}) — implausible raw amount ${latestRaw} ${currency} (likely missing magnitude unit like Crore/Lakh), discarding`);
        latestRaw = null;
      }
      if (previousRaw != null && isImplausibleNativeAmount(previousRaw, currency)) {
        previousRaw = null;
      }
      if (latestRaw == null) {
        continue;
      }

      const latestRevenue = formatRevenueUSD(latestRaw, currency);
      const previousRevenue = previousRaw != null ? formatRevenueUSD(previousRaw, currency) : parsed.previousRevenue || undefined;

      // Compute YoY ourselves from the raw figures above rather than trusting the
      // model's own percentage — same reasoning as the USD reformat above: LLM
      // arithmetic on financial figures is unreliable, and we already have the
      // two numbers needed to compute it exactly. Only fall back to the model's
      // stated yoyGrowth if one of the raw figures didn't parse.
      const computedYoy = latestRaw != null && previousRaw != null && previousRaw !== 0
        ? ((latestRaw - previousRaw) / Math.abs(previousRaw)) * 100
        : undefined;
      const yoyGrowth = computedYoy != null
        ? parseFloat(computedYoy.toFixed(1))
        : (typeof parsed.yoyGrowth === 'number' ? parsed.yoyGrowth : undefined);

      return {
        latestRevenue,
        latestRevenueRaw: latestRaw ?? undefined,
        revenueYear: parsed.revenueYear || '',
        currency: parsed.currency || undefined,
        yoyGrowth,
        previousRevenue,
        previousRevenueRaw: previousRaw ?? undefined,
        previousYear: parsed.previousYear || undefined,
        source: parsed.source || undefined,
        revenueDrivers: parsed.revenueDrivers || undefined,
        regionalBreakdown: parsed.regionalBreakdown || undefined,
        sourceType: parsed.sourceType || undefined,
      };
    } catch (err) {
      console.warn(`[gemini] Revenue lookup failed for ${companyName} (simplified=${simplified}):`, err instanceof Error ? err.message : err);
    }
  }

  return null;
}

// ── Gemini Google Search grounding — company firmographic profile ────────────

export interface GeminiFirmographicResult {
  foundedYear?: string;
  headquartersCity?: string;
  headquartersState?: string;
  headquartersCountry?: string;
  employeeRange?: string;
  website?: string;
  linkedinUrl?: string;
  source?: string;
}

function buildFirmographicPrompt(companyName: string, domain: string | undefined, simplified: boolean): string {
  const identityAnchor = buildDomainIdentityAnchor(companyName, domain);

  if (simplified) {
    return `${getSearchRecencyInstruction()}${identityAnchor}Look up basic company profile facts for ${companyName}: founding year, headquarters location, employee count, official website, and LinkedIn company page URL.

Reply with ONLY this JSON object, nothing else: {"foundedYear": "<year or null>", "headquartersCity": "<city or null>", "headquartersState": "<state/province or null>", "headquartersCountry": "<country or null>", "employeeRange": "<range or null>", "website": "<url or null>", "linkedinUrl": "<url or null>", "source": "<where this came from>"}`;
  }

  return `${getSearchRecencyInstruction()}${identityAnchor}Using Google Search, find firmographic profile information for "${companyName}".

Look for:
1. Founded year — the year the company was established, from its own website, filings or Wikipedia (not LinkedIn or directory sites)
2. Headquarters location — current head office city, state/province, and country, from its own website, filings or Wikipedia (not LinkedIn or directory sites)
3. Employee count — as a range (e.g. "1,001-5,000" or "10,001+") from LinkedIn or the company's own disclosures
4. Official company website URL
5. LinkedIn company page URL (must be a real linkedin.com/company/... URL, not a guess)

Return ONLY a JSON object (no markdown, no explanation) with this exact shape:
{
  "foundedYear": "year, e.g. 1981",
  "headquartersCity": "city name",
  "headquartersState": "state or province, or null if not applicable",
  "headquartersCountry": "country name",
  "employeeRange": "range, e.g. 10,001+",
  "website": "https://...",
  "linkedinUrl": "https://www.linkedin.com/company/...",
  "source": "the publication or site the profile came from"
}

Use null for any field you cannot verify — do not guess or fabricate. If you cannot find the LinkedIn URL with confidence, set "linkedinUrl" to null rather than inventing one.`;
}

export async function geminiFirmographicLookup(
  companyName: string,
  domain?: string
): Promise<GeminiFirmographicResult | null> {
  for (const simplified of [false, true]) {
    const prompt = buildFirmographicPrompt(companyName, domain, simplified);
    try {
      const { text } = await runGeminiGroundedSearch(prompt, 'geminiFirmographicLookup');
      if (!text) {
        console.warn(`[gemini] Firmographic lookup for ${companyName} (simplified=${simplified}) returned empty text`);
        continue;
      }

      const parsed = parseGeminiJson<GeminiFirmographicResult>(text);
      if (!parsed) {
        console.warn(`[gemini] Firmographic lookup for ${companyName} (simplified=${simplified}) — unparseable response: ${text.slice(0, 200)}`);
        continue;
      }

      // Consider it a success if we got at least one useful field
      const hasAnyField = !!(parsed.foundedYear || parsed.headquartersCity || parsed.employeeRange || parsed.website || parsed.linkedinUrl);
      if (!hasAnyField) {
        console.warn(`[gemini] Firmographic lookup for ${companyName} (simplified=${simplified}) — no fields found`);
        continue;
      }

      return {
        foundedYear: parsed.foundedYear || undefined,
        headquartersCity: parsed.headquartersCity || undefined,
        headquartersState: parsed.headquartersState || undefined,
        headquartersCountry: parsed.headquartersCountry || undefined,
        employeeRange: parsed.employeeRange || undefined,
        website: parsed.website || undefined,
        linkedinUrl: parsed.linkedinUrl || undefined,
        source: parsed.source || undefined,
      };
    } catch (err) {
      console.warn(`[gemini] Firmographic lookup failed for ${companyName} (simplified=${simplified}):`, err instanceof Error ? err.message : err);
    }
  }

  return null;
}

// ── Founded year verification ────────────────────────────────────────────────
// The profile lookup often reads the year off LinkedIn, which companies fill in
// themselves and frequently get wrong (parent's year, rebrand year, merger
// year). A second, independent grounded search asks only for the founding year
// with a verbatim quote from an authoritative page. A year is published only
// when it is backed by retrieved sources and either both lookups agree or the
// quote itself states it. Otherwise the field is left empty, not guessed.

export interface FoundedYearCheck { year?: string; evidence?: string; sourceUrl?: string }

const YEAR = /\b(1[5-9]\d{2}|20[0-2]\d)\b/;

export function pickFoundedYear(profileYear: string | undefined, check: FoundedYearCheck | null): string | undefined {
  const p = profileYear?.match(YEAR)?.[1];
  const c = check?.year?.match(YEAR)?.[1];
  const quoted = !!c && !!check?.evidence && check.evidence.includes(c);
  if (c && quoted) return c;           // stated on a retrieved page
  if (p && c && p === c) return p;     // two independent lookups agree
  return undefined;
}

export async function geminiFoundedYearCheck(companyName: string, domain?: string): Promise<FoundedYearCheck | null> {
  const prompt = `${buildDomainIdentityAnchor(companyName, domain)}Using Google Search, find the year "${companyName}" was founded (established, incorporated, or began operating under its own history).

Prefer, in order: the company's own website (About / History page), its annual report or regulatory filings, Wikipedia, then reputable business press. Do NOT rely on LinkedIn, Crunchbase, ZoomInfo or other self-reported directory pages for the year.
If the company is the result of a merger, spin-off or joint venture, give the year the current entity was formed and say so in the evidence.

Return ONLY JSON: {"year": "YYYY or null", "evidence": "a short verbatim sentence from the page that states the year", "sourceUrl": "the page URL"}
If no retrieved page states the year, return {"year": null}. Do not guess.`;
  try {
    const { text, sources } = await runGeminiGroundedSearch(prompt, 'geminiFoundedYearCheck');
    if (!text || sources.length === 0) return null; // nothing retrieved: not verified
    const parsed = parseGeminiJson<FoundedYearCheck>(text);
    if (!parsed?.year || !YEAR.test(String(parsed.year))) return null;
    return { year: String(parsed.year), evidence: parsed.evidence, sourceUrl: parsed.sourceUrl };
  } catch (err) {
    console.warn(`[gemini] Founded year check failed for ${companyName}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// ── Headquarters verification ────────────────────────────────────────────────
// Same rule as the founded year: HQ is published only when a retrieved,
// authoritative page names the city, or both independent lookups agree.

export interface Headquarters { city?: string; state?: string; country?: string }
export interface HeadquartersCheck extends Headquarters { evidence?: string; sourceUrl?: string }

const normPlace = (s: string | undefined) => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z]/g, '');

export function pickHeadquarters(profile: Headquarters | undefined, check: HeadquartersCheck | null): Headquarters {
  const c = check?.city && normPlace(check.city);
  const quoted = !!c && !!check?.evidence && normPlace(check.evidence).includes(c);
  if (c && quoted) return { city: check!.city, state: check!.state, country: check!.country };
  const p = profile?.city && normPlace(profile.city);
  if (p && c && p === c) return { city: profile!.city, state: profile!.state ?? check!.state, country: profile!.country ?? check!.country };
  return {};
}

export async function geminiHeadquartersCheck(companyName: string, domain?: string): Promise<HeadquartersCheck | null> {
  const prompt = `${buildDomainIdentityAnchor(companyName, domain)}Using Google Search, find where "${companyName}" is headquartered today (its current global head office, not a regional office, plant, or a former HQ).

Prefer, in order: the company's own website (Contact / About page), its annual report or regulatory filings, Wikipedia, then reputable business press. Do NOT rely on LinkedIn, Crunchbase, ZoomInfo or other self-reported directory pages.
If the HQ moved, give the current one.

Return ONLY JSON: {"city": "city or null", "state": "state/province or null", "country": "country or null", "evidence": "a short verbatim sentence or address line from the page naming the city", "sourceUrl": "the page URL"}
If no retrieved page states the HQ, return {"city": null}. Do not guess.`;
  try {
    const { text, sources } = await runGeminiGroundedSearch(prompt, 'geminiHeadquartersCheck');
    if (!text || sources.length === 0) return null;
    const parsed = parseGeminiJson<HeadquartersCheck>(text);
    if (!parsed?.city) return null;
    return { city: parsed.city, state: parsed.state || undefined, country: parsed.country || undefined, evidence: parsed.evidence, sourceUrl: parsed.sourceUrl };
  } catch (err) {
    console.warn(`[gemini] HQ check failed for ${companyName}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

// ── Spend Module — IT / R&D / AI spend research ───────────────────────────────

export interface GeminiSpendLineResult {
  found: boolean;
  value?: string;
  valueRaw?: number;   // plain unabbreviated USD amount (e.g. 19800000000 for $19.8B) — see RAW AMOUNT RULE
  fiscalYear?: string;
  sourceType?: string;
  sourceContext?: string;
}

export interface GeminiSpendResult {
  itSpend: GeminiSpendLineResult;
  rdSpend: GeminiSpendLineResult;
  aiSpend: GeminiSpendLineResult;
}

export interface GeminiMarketingSpendResult {
  marketingSpend: GeminiSpendLineResult;
  advertisingSpend: GeminiSpendLineResult;
  salesAndMarketingSpend?: GeminiSpendLineResult; // optional on parse: missing means not found, not a failed lookup
}

function spendIdentityLine(companyName: string, domainHint: string, geoHint: string, industry?: string, revenueUsdMillion?: number): string {
  return domainHint || geoHint || industry || revenueUsdMillion != null
    ? `\nCOMPANY IDENTITY: "${companyName}"${domainHint}${geoHint}${industry ? `, operating in the ${industry} industry` : ''}${revenueUsdMillion != null ? ` with annual revenue of approximately $${revenueUsdMillion.toLocaleString()}M` : ''}. Company names are frequently shared by unrelated businesses — verify you are researching the specific company matching this domain/geography/industry/revenue scale before reporting any figure, not a similarly-named company elsewhere. If the company you find has a materially different revenue or industry than stated here, flag that discrepancy in the sourceContext rather than silently reporting mismatched data.\n`
    : '';
}

const SPEND_RAW_AMOUNT_RULE = `RAW AMOUNT RULE (critical — applies whenever found=true): "valueRaw" must be the PLAIN UNABBREVIATED number in US Dollars (not millions, not billions, not any other currency). Example: if IT spend is "$19.8 billion", valueRaw is 19800000000. If a company reports in a non-USD currency, convert to USD at a recent exchange rate before setting valueRaw. "value" can be a human-readable figure for reference (in the currency you found it in), but valueRaw must always be the precise USD number.`;

const SPEND_JSON_SAFETY = `JSON SAFETY: inside any JSON string value, never use a double quote character — when quoting a filing, write single quotes instead (e.g. 'Advertising costs are expensed as incurred'). An unescaped double quote inside a value invalidates the entire response.`;

const SPEND_LINE_SHAPE = `{ "found": true|false, "value": "<human-readable figure with currency and fiscal year, e.g. '$19.8 billion for FY2026', or omit if not found>", "valueRaw": <plain unabbreviated USD number per the rule above, or omit if not found>, "fiscalYear": "<e.g. FY2026, or omit if not found>", "sourceType": "<'Company Disclosure' OR the exact analyst firm name, or omit if not found>", "sourceContext": "<if found: a 1-2 sentence description or quote of how/where it was reported, proving validity. If NOT found: a brief explanation of how the company bundles this cost under standard accounting, e.g. 'The company does not break out IT spend as a separate line item; it is bundled inside Selling, General, and Administrative (SG&A) expenses.'>" }`;

function buildSpendPrompt(companyName: string, domainHint: string, geoHint: string, industry?: string, revenueUsdMillion?: number): string {
  const identityLine = spendIdentityLine(companyName, domainHint, geoHint, industry, revenueUsdMillion);
  return `${getSearchRecencyInstruction()}You are an expert financial analyst and corporate intelligence researcher. Using Google Search, extract three specific metrics for "${companyName}"${domainHint}${geoHint} for the most recent fiscal year: IT Spend/Budget, R&D Spend/Budget, and AI Spend/Budget.
${identityLine}

CRITICAL CONSTRAINT: You must only report a value if it is explicitly published by the company itself or by a top-tier analyst firm. Do NOT estimate, guess, or extrapolate.

PERMITTED SOURCES:
- Official company disclosures (Annual Reports/10-K, Investor Relations presentations, earnings call transcripts, or senior executive interviews).
- Top-tier analyst firms (e.g., Gartner, IDC, Forrester, Everest Group).

DATA CATEGORIES:
- IT Spend/Budget: Total annual corporate spend on information technology, software, cloud infrastructure, and digital systems.
- R&D Spend/Budget: Total annual expense allocated to Research, Development, and Product Engineering.
- AI Spend/Budget: The specific subset of budget allocated to Artificial Intelligence, Machine Learning, or generative AI initiatives.

${SPEND_RAW_AMOUNT_RULE}

${SPEND_JSON_SAFETY}

Return ONLY a JSON object (no markdown, no explanation) with this exact shape:
{
  "itSpend": ${SPEND_LINE_SHAPE},
  "rdSpend": { same shape as itSpend, for R&D Spend/Budget },
  "aiSpend": { same shape as itSpend, for AI Spend/Budget }
}

If a category is not explicitly reported by a permitted source, set "found": false, omit "value"/"valueRaw"/"fiscalYear"/"sourceType", and use "sourceContext" to explain the accounting treatment. Do NOT fabricate a value under any circumstances.`;
}

// Marketing and advertising are researched in their own grounded search, not
// folded into the IT/R&D/AI one: asking for all five figures in one call ran past
// the 45s Gemini timeout in production (Nike, 2026-10-14) and failed the whole job.
function buildMarketingSpendPrompt(companyName: string, domainHint: string, geoHint: string, industry?: string, revenueUsdMillion?: number): string {
  const identityLine = spendIdentityLine(companyName, domainHint, geoHint, industry, revenueUsdMillion);
  return `${getSearchRecencyInstruction()}You are an expert financial analyst and corporate intelligence researcher. Using Google Search, extract three specific metrics for "${companyName}"${domainHint}${geoHint} for the most recent fiscal year: Marketing Spend/Budget, Advertising Expense, and Sales & Marketing Expense.
${identityLine}

CRITICAL CONSTRAINT: You must only report a value if it is explicitly published by the company itself or by a top-tier analyst firm. Do NOT estimate, guess, or extrapolate.

PERMITTED SOURCES:
- Official company disclosures (Annual Reports/10-K and their notes, Investor Relations presentations, earnings call transcripts, or senior executive interviews).
- Top-tier analyst firms (e.g., Gartner, Forrester, WARC).

DATA CATEGORIES:
- Marketing Spend/Budget: Total annual marketing expense or budget (media, martech, agencies, events, content, marketing staff, brand and promotion). Report it only when the company states a MARKETING total (e.g. "marketing expenses", "marketing and promotion costs", "demand creation expense", "brand and marketing investment"). Do NOT report a combined "Sales and Marketing" or "Selling, General & Administrative" line as marketing spend — that includes sales compensation; mention it in sourceContext instead.
- Advertising Expense: Annual advertising / advertising-and-promotion cost as disclosed in the financial statements or notes (US GAAP 10-K filers usually disclose "advertising costs" in the accounting-policies note; IFRS filers often in the notes on operating expenses). Report the advertising figure itself, not a broader marketing or SG&A line.
- Sales & Marketing Expense: The combined operating-expense line that covers BOTH selling and marketing, as reported on the income statement (e.g. "Sales and marketing", "Selling and marketing expenses", "Selling, marketing and distribution"). Do NOT report "Selling, General & Administrative" (it also contains general and administrative costs) — if SG&A is the only line, set found=false and say so in sourceContext.

${SPEND_RAW_AMOUNT_RULE}

${SPEND_JSON_SAFETY}

Return ONLY a JSON object (no markdown, no explanation) with this exact shape:
{
  "marketingSpend": ${SPEND_LINE_SHAPE},
  "advertisingSpend": { same shape as marketingSpend, for Advertising Expense },
  "salesAndMarketingSpend": { same shape as marketingSpend, for Sales & Marketing Expense }
}

If a category is not explicitly reported by a permitted source, set "found": false, omit "value"/"valueRaw"/"fiscalYear"/"sourceType", and use "sourceContext" to explain the accounting treatment. Do NOT fabricate a value under any circumstances.`;
}

// Deterministically reformat each found value to USD Million/Billion — same
// pattern as Firmographic revenue: prefer parsing the human-readable string
// over trusting the model's own raw-number arithmetic, since large-figure
// conversions were observed to be unreliable when trusted directly.
function normalizeSpendLine(line: GeminiSpendLineResult): SpendLineItemInternal {
  if (!line.found) {
    return { found: false, sourceContext: line.sourceContext };
  }
  const raw = parseNativeRevenueString(line.value) ?? (typeof line.valueRaw === 'number' ? line.valueRaw : null);
  return {
    found: true,
    value: raw != null ? formatUSDMillion(raw) : line.value,
    valueRaw: raw ?? undefined,
    fiscalYear: line.fiscalYear,
    sourceType: line.sourceType,
    sourceContext: line.sourceContext,
  };
}

export async function geminiSpendLookup(
  companyName: string,
  domain?: string,
  geography?: string,
  industry?: string,
  revenueUsdMillion?: number
): Promise<{ itSpend: SpendLineItemInternal; rdSpend: SpendLineItemInternal; aiSpend: SpendLineItemInternal } | null> {
  const domainHint = domain ? ` (${domain})` : '';
  const geoHint = geography ? `, headquartered in ${geography}` : '';
  const prompt = buildSpendPrompt(companyName, domainHint, geoHint, industry, revenueUsdMillion);

  try {
    const { text } = await runGeminiGroundedSearch(prompt, 'geminiSpendLookup');
    if (!text) {
      console.warn(`[gemini] Spend lookup for ${companyName} returned empty text`);
      return null;
    }

    const parsed = parseGeminiJson<GeminiSpendResult>(text);
    if (!parsed || !parsed.itSpend || !parsed.rdSpend || !parsed.aiSpend) {
      console.warn(`[gemini] Spend lookup for ${companyName} — unparseable or incomplete response: ${text.slice(0, 200)}`);
      return null;
    }

    return {
      itSpend: normalizeSpendLine(parsed.itSpend),
      rdSpend: normalizeSpendLine(parsed.rdSpend),
      aiSpend: normalizeSpendLine(parsed.aiSpend),
    };
  } catch (err) {
    console.warn(`[gemini] Spend lookup failed for ${companyName}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** Disclosed marketing total and advertising expense. Returns null on any failure —
 *  the caller falls back to the marketing benchmark rather than failing the job. */
export async function geminiMarketingSpendLookup(
  companyName: string,
  domain?: string,
  geography?: string,
  industry?: string,
  revenueUsdMillion?: number
): Promise<{ marketingSpend: SpendLineItemInternal; advertisingSpend: SpendLineItemInternal; salesAndMarketingSpend: SpendLineItemInternal } | null> {
  const domainHint = domain ? ` (${domain})` : '';
  const geoHint = geography ? `, headquartered in ${geography}` : '';
  const prompt = buildMarketingSpendPrompt(companyName, domainHint, geoHint, industry, revenueUsdMillion);

  try {
    const { text } = await runGeminiGroundedSearch(prompt, 'geminiMarketingSpendLookup');
    if (!text) {
      console.warn(`[gemini] Marketing spend lookup for ${companyName} returned empty text`);
      return null;
    }
    const parsed = parseGeminiJson<GeminiMarketingSpendResult>(text);
    if (!parsed || (!parsed.marketingSpend && !parsed.advertisingSpend && !parsed.salesAndMarketingSpend)) {
      console.warn(`[gemini] Marketing spend lookup for ${companyName} — unparseable response (${text.length} chars): ${text.slice(0, 200)}`);
      return null;
    }
    // A line the reply left out counts as not found; it does not void the others.
    const missing: GeminiSpendLineResult = { found: false, sourceContext: 'Not covered by the research response.' };
    return {
      marketingSpend: normalizeSpendLine(parsed.marketingSpend ?? missing),
      advertisingSpend: normalizeSpendLine(parsed.advertisingSpend ?? missing),
      salesAndMarketingSpend: normalizeSpendLine(parsed.salesAndMarketingSpend ?? missing),
    };
  } catch (err) {
    console.warn(`[gemini] Marketing spend lookup failed for ${companyName}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

interface SpendLineItemInternal {
  found: boolean;
  value?: string;
  valueRaw?: number;
  fiscalYear?: string;
  sourceType?: string;
  sourceContext?: string;
}

// ── Vendor ↔ Target existing relationship research ───────────────────────────

export async function researchVendorRelationship(
  targetCompany: string,
  vendorName: string,
  industryContext?: string
): Promise<string> {
  const sectorLine = industryContext ? ` in the ${industryContext} sector` : '';

  const prompt = `${getSearchRecencyInstruction()}Using Google Search, determine whether "${vendorName}" already has an existing business relationship, deployment, or implementation at "${targetCompany}"${sectorLine}.

Look for case studies, partnership announcements, press releases, customer references, or deployment evidence.

Summarize what you find in 3-5 sentences, citing specifics (dates, project names, sources) where available. If you find no evidence of an existing relationship, say so explicitly — do not guess or fabricate.`;

  try {
    const { text, sources } = await runGeminiGroundedSearch(prompt, 'researchVendorRelationship');
    if (!text) {
      // Fallback to Parallel.AI if Gemini unavailable or returned nothing
      const fallbackQuery = `${getSearchRecencyInstruction()}"${vendorName}" "${targetCompany}" existing deployment implementation partnership case study${sectorLine}`.trim();
      return runResearch(fallbackQuery, 'base');
    }
    const sourceLines = sources
      .slice(0, 8)
      .map((s, i) => `${i + 1}. ${s.title}\n   ${s.uri}`)
      .join('\n');
    return `Gemini Google Search grounding for "${vendorName}" + "${targetCompany}":\n\n${text}${sourceLines ? `\n\nSOURCES:\n${sourceLines}` : ''}`;
  } catch (err) {
    console.warn('Gemini vendor relationship search failed:', err);
    const fallbackQuery = `"${vendorName}" "${targetCompany}" existing deployment implementation partnership case study${sectorLine}`.trim();
    return runResearch(fallbackQuery, 'base');
  }
}

// ── Parallel company research ────────────────────────────────────────────────

export async function researchAllCompanies(
  companies: string[],
  targetCompany: string,
  industryContext?: string
): Promise<Record<string, string>> {
  const results: Record<string, string> = {};

  const entries = await Promise.all(
    companies.slice(0, 5).map(async (company) => {
      const text = await researchCompany(company, targetCompany, industryContext).catch((e) => {
        console.warn(`[parallelAI] researchAllCompanies failed for ${company}:`, e.message);
        return `Research unavailable for ${company}`;
      });
      return [company, text] as const;
    })
  );
  for (const [company, text] of entries) results[company] = text;
  return results;
}

// ── Themes Research ───────────────────────────────────────────────────────────

// The themes research brief. Also used by themeResearch.ts, which runs the
// same brief through Claude's web search so every source is a real page URL.
export function buildThemeResearchQuery(
  companyName: string,
  themeType: 'business' | 'technology' | 'sustainability',
  input?: ThemeInput
): string {
  const queries: Record<string, string> = {
    business: `
${getSearchRecencyInstruction()}Research the strategic business priorities and growth initiatives of "${companyName}" for ${currentYearRangeLabel()}.

Report on the following areas, citing specific sources (annual reports, earnings calls, investor days, press releases, news):
1. Revenue growth strategy and key markets or geographies being pursued
2. M&A, strategic partnerships and alliance activity
3. Major operational transformation or restructuring programmes
4. Customer experience, go-to-market and commercial model changes
5. Workforce strategy, talent priorities and organisational changes
6. Risk management, regulatory or compliance focus areas
7. Capital allocation and investment priorities
8. Key executive statements on strategic direction (CEO/CFO/COO)

State "Not publicly disclosed" for anything unavailable. Cite every factual claim.
`.trim(),

    technology: `
${techWindowInstruction()}Research the technology INVESTMENTS of "${companyName}": what it is investing in now, and what it has announced or is expected to invest in over the coming years.

For each investment report: what it is, the technology and named vendors or partners, the business area, the amount or scale if stated, the date announced, its status (planned, piloting, rolling out, live) and the expected outcome or timeline. Cite specific sources (annual reports, earnings calls, investor days, CIO interviews, press releases, vendor case studies, job postings).

Cover:
1. Digital transformation programmes underway or announced
2. Cloud: providers, migrations, new regions or platforms
3. AI and ML: platforms, vendors, use cases in development or deployment
4. Data and analytics: data platforms, BI tools, governance programmes
5. Cybersecurity investments and programmes
6. Core systems: ERP, CRM, SCM upgrades or migrations
7. Automation: RPA, intelligent document processing, workflow automation
8. Forward signals: capex plans, technology budgets, stated targets, hiring for planned capabilities

Leave out security incidents, breaches and outages, and anything that only says what the company has NOT disclosed. Report them only where the company announced an investment in response, and then report the investment.

State "Not publicly disclosed" for anything unavailable. Cite every factual claim.
`.trim(),

    sustainability: `
${getSearchRecencyInstruction()}Research the sustainability, ESG and environmental strategy of "${companyName}" for ${currentYearRangeLabel()}.

Report on the following areas, citing specific sources (sustainability reports, ESG disclosures, press releases, CDP submissions, news):
1. Net Zero and carbon reduction targets — scope 1/2/3, timelines, progress to date
2. Renewable energy commitments and actual percentage of renewables used
3. Supply chain sustainability — supplier standards, traceability, responsible sourcing
4. ESG reporting frameworks adopted (GRI, SASB, TCFD, ISSB, CDP)
5. Circular economy, waste reduction and product lifecycle initiatives
6. Social impact programmes — DEI commitments, community investment, labour standards
7. Water and resource management — targets, reduction programmes
8. Governance — board oversight of ESG, executive pay linked to ESG metrics

State "Not publicly disclosed" for anything unavailable. Cite every factual claim.
`.trim(),
  };

  // The discovery questions and any optional inputs are part of the query
  // itself, so they shape what is searched for, not just how it is written up.
  const extra = input
    ? `\n\nALSO ANSWER THESE DISCOVERY QUESTIONS, with evidence and dates:\n${discoveryQuestionsBlock(input)}${themeContextBlock(input) ? `\n\n${themeContextBlock(input)}` : ''}`
    : '';
  return queries[themeType] + extra;
}

export async function researchCompanyThemes(
  companyName: string,
  themeType: 'business' | 'technology' | 'sustainability',
  input?: ThemeInput
): Promise<string> {
  try {
    return await runResearch(buildThemeResearchQuery(companyName, themeType, input), 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${companyName}: ${msg}`;
  }
}

// ── Challenges & Growth Research ─────────────────────────────────────────────

export async function researchCompanyChallengesGrowth(
  companyName: string,
  domain?: string
): Promise<string> {
  const domainLine = domain
    ? `IMPORTANT: The company is identified by its website domain "${domain}". Research ONLY this specific company — do NOT confuse it with other companies that share a similar name. Start your research from ${domain}.`
    : '';
  const query = `
${getSearchRecencyInstruction()}Research the major challenges and key growth opportunities facing "${companyName}"${domain ? ` (website: ${domain})` : ''} in ${currentYearRangeLabel()}.

${domainLine}

For EACH of the following dimensions, provide specific evidence-based findings — cite earnings calls, analyst reports, news articles, regulatory filings, or industry data:

1. MACROECONOMICS — How do interest rates, inflation, currency movements, GDP trends, and geopolitical factors affect ${companyName}'s business? What macro tailwinds or headwinds are most material?

2. SUPPLY CHAIN & OPERATIONS — What are the key supply constraints, sourcing risks, logistics challenges, or input cost pressures? Where are the operational vulnerabilities and efficiency opportunities?

3. DEMAND & CUSTOMER — What demand trends (volume, mix, geography) are emerging? Are there shifts in customer behaviour, market saturation, or penetration opportunities?

4. REGULATORY & COMPLIANCE — What regulations are pending or recently enacted that create compliance cost or risk? What policy changes (tariffs, ESG mandates, sector-specific rules) are material?

5. PRICING & MARGIN — What are the key pressures on pricing power and gross margin? Where can ${companyName} improve pricing, product mix, or cost efficiency?

6. COMPETITION — Who are the most threatening competitors and why? What market share shifts or new entrant threats are most significant? Where does ${companyName} have competitive moat?

7. TECHNOLOGY & INNOVATION — What technology disruptions threaten the current business model? Where is digital investment creating growth? What AI or automation opportunities exist?

8. TALENT & WORKFORCE — What are the key hiring challenges, skills gaps, or labour cost pressures? Where is talent a competitive advantage or risk?

Cite specific data points, names, and sources throughout. State "Not publicly disclosed" where information is unavailable.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${companyName}: ${msg}`;
  }
}


// ── Public Company Segment & Geographic Revenue Research ────────────────────
// Called when FMP has no segment/geo data (common for non-US listed companies)

export async function researchCompanySegments(
  companyName: string,
  ticker: string,
  currency: string
): Promise<string> {
  const query = `
${getSearchRecencyInstruction()}Research the latest annual revenue breakdown for "${companyName}" (ticker: ${ticker}, reporting currency: ${currency}).

Find and report:
1. REVENUE BY BUSINESS SEGMENT — list each segment with:
   - Segment name (official name from annual report)
   - Revenue amount in ${currency}
   - % of total revenue
   - YoY growth %
   Source: most recent annual report or investor presentation

2. REVENUE BY GEOGRAPHY — list each region/country with:
   - Region name
   - Revenue amount in ${currency}
   - % of total revenue
   - YoY growth %
   Source: most recent annual report or investor presentation

Use the company's official annual report, earnings release, or investor day presentation as the primary source.
State the fiscal year this data is from.
Do NOT invent or estimate figures — only report what is officially disclosed.
`.trim();

  return runResearch(query, 'base');
}

// ── Private Company Research ──────────────────────────────────────────────────

export async function researchPrivateCompany(
  companyName: string,
  domain?: string
): Promise<string> {
  const identityAnchor = domain
    ? `COMPANY TO RESEARCH: "${companyName}", operating at the domain ${domain}. This domain is the definitive identifier — company names are frequently shared by multiple unrelated businesses, so before gathering any data, confirm you are researching the company that operates at ${domain} specifically. If search results surface a different company with the same or a similar name that does NOT operate at ${domain}, discard those results entirely and do not use them.\n\n`
    : `COMPANY TO RESEARCH: "${companyName}" (no domain provided — if this name is ambiguous or shared by multiple companies, state that explicitly rather than blending data from unrelated companies).\n\n`;
  const domainNote = domain ? ` (domain: ${domain})` : '';
  const query = `
${getSearchRecencyInstruction()}${identityAnchor}Research the financial profile and business intelligence for private company "${companyName}"${domainNote}.

Gather data from Crunchbase, Tracxn, Pitchbook references, LinkedIn, news articles, and press releases:

1. ESTIMATED REVENUE
   - Most recent revenue estimate or ARR (Annual Recurring Revenue for SaaS companies)
   - Revenue range if exact figure is unavailable
   - Source and year of estimate

2. REVENUE GROWTH
   - Estimated year-over-year revenue growth rate
   - Revenue trajectory (accelerating, stable, declining)
   - Key growth drivers

3. PROFITABILITY
   - Estimated EBITDA margin, net margin, or operating margin
   - Whether company is profitable or burning cash
   - Any disclosed profitability milestones

4. FUNDING & VALUATION
   - Funding stage (Seed, Series A/B/C/D, Pre-IPO, PE-backed, bootstrapped)
   - Total funding raised and most recent round amount
   - Most recent valuation (if disclosed)
   - Key investors

5. BUSINESS OVERVIEW
   - Headcount estimate (from LinkedIn or reports)
   - Primary markets and geographies served
   - Business model (SaaS, services, product, marketplace, etc.)
   - Recent major news (acquisitions, partnerships, leadership changes)

Cite all sources with dates. State "Not publicly disclosed" where data is unavailable.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${companyName}: ${msg}`;
  }
}

// ── Business Segments Research ───────────────────────────────────────────────

export async function researchBusinessSegments(
  companyName: string,
  domain?: string
): Promise<string> {
  const domainNote = domain ? ` (website: ${domain})` : '';
  const query = `
${getSearchRecencyInstruction()}Research the business segments and corporate structure of "${companyName}"${domainNote}.

Report on the following using annual reports, 10-K filings, investor presentations, and press releases:

1. BUSINESS SEGMENTS
   - Official segment names as reported in annual filings
   - Revenue contribution per segment (% of total or absolute)
   - What each segment sells, to whom, and in which geographies
   - Source (e.g., "10-K ${new Date().getFullYear() - 1}", "Investor Day ${new Date().getFullYear()}") — always the most recent filing available

2. RECENT STRATEGIC EVOLUTION
   - Major acquisitions, divestitures, or new business launches (last 5 years)
   - Any segment reorganisations, rebrands, or portfolio reshaping
   - Strategic pivots or business model changes

3. COMPETITIVE POSITION PER SEGMENT
   - Key competitors for each major segment
   - Any segment where the company is a market leader or follower

Cite every claim with a source and year. State "Not publicly disclosed" where data is unavailable.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${companyName}: ${msg}`;
  }
}

// ── Business Description Research ────────────────────────────────────────────

export async function researchCompanyOverview(
  companyName: string,
  domain?: string
): Promise<string> {
  const identityAnchor = domain
    ? `COMPANY TO RESEARCH: "${companyName}", operating at the domain ${domain}. This domain is the definitive identifier — company names are frequently shared by multiple unrelated businesses, so before gathering any data, confirm you are researching the company that operates at ${domain} specifically. If search results surface a different company with the same or a similar name that does NOT operate at ${domain}, discard those results entirely and do not use them.\n\n`
    : `COMPANY TO RESEARCH: "${companyName}" (no domain provided — if this name is ambiguous or shared by multiple companies, state that explicitly rather than blending data from unrelated companies).\n\n`;
  const domainNote = domain ? ` (website: ${domain})` : '';
  const query = `
${getSearchRecencyInstruction()}${identityAnchor}Research factual, current company-overview data for "${companyName}"${domainNote}.

Report on the following, citing the source and year for each fact:

1. CORE BUSINESS — what the company actually sells, to whom (industries/customer types), and how it makes money. Name ALL primary lines of business or service lines exactly as the company itself names them (e.g. for a professional services firm, list every line such as audit/assurance, tax, and advisory — do not omit any).

2. INDUSTRY AND MARKETS — primary industry classification and the main countries/regions where it operates or generates revenue.

3. SCALE — most recent disclosed figures: annual revenue, employee/headcount count, number of countries/offices, founding year if notable.

4. COMPETITIVE POSITION — 1-2 named direct competitors and how this company is differentiated from them (avoid vague claims; cite something concrete like market share, ranking, or a named capability).

Do NOT include marketing taglines, mission statements, or "purpose" slogans (e.g. avoid phrasing like "build trust in society" or "solve important problems") — only verifiable operating facts. State "Not publicly disclosed" for anything unavailable. Cite every numeric claim with a source and year.
`.trim();

  const [parallelResult, webpageResult] = await Promise.allSettled([
    runResearch(query, 'base'),
    domain ? fetchCompanyWebpage(domain, 'researchCompanyOverview') : Promise.resolve(''),
  ]);

  const parallelText = parallelResult.status === 'fulfilled' ? parallelResult.value : '';
  const webpageText = webpageResult.status === 'fulfilled' ? webpageResult.value : '';

  if (!parallelText && !webpageText) {
    const reason = parallelResult.status === 'rejected'
      ? (parallelResult.reason instanceof Error ? parallelResult.reason.message : 'Research failed')
      : 'No data found';
    return `Research unavailable for ${companyName}: ${reason}`;
  }

  return [
    webpageText ? `=== Company's own website (${domain}) ===\n${webpageText}` : '',
    parallelText ? `=== Web research ===\n${parallelText}` : '',
  ].filter(Boolean).join('\n\n');
}

// ── GCC Sales Play Research ──────────────────────────────────────────────────
// GCC Sales Play's synthesis stage (claudeAI.ts synthesizeGccSalesPlayChunk)
// previously had NO live search grounding at all — it called Claude directly
// on training knowledge only, with no google_search/Parallel.AI research step
// feeding it. That meant it could never surface anything genuinely recent
// (a leadership appointment, a new facility, a contract win) unless it
// happened to be in the model's training data — no amount of prompt wording
// about "temporal relevance" or "0-3 year sourcing window" can manufacture a
// fact the model was never trained on. This runs three targeted parallel
// research queries up front and feeds the combined results into every
// synthesis chunk as grounded RESEARCH DATA, the same pattern every other
// research-backed module in this app already uses.
export async function researchGccSalesPlay(input: {
  targetCompany: string;
  targetGeoRegion: string;
  coreIndustrySegment: string;
}): Promise<string> {
  const { targetCompany, targetGeoRegion, coreIndustrySegment } = input;

  // Parallel.AI queries — broad multi-source research crawls.
  const parallelQueries: { label: string; query: string }[] = [
    {
      label: 'GCC/GDC Facility Footprint & Structure',
      query: `${getSearchRecencyInstruction()}Research "${targetCompany}"'s Global Capability Center (GCC) or Global Delivery Center (GDC) facility footprint in ${targetGeoRegion}: which cities have confirmed captive delivery/technology/shared-services centers, approximate headcount per city, which functional domains and project lines (engineering, F&A, customer support, HR, procurement) are staffed at each site, and the legal entity names operating each facility. Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Leadership & Organizational Changes',
      query: `${getSearchRecencyInstruction()}Research recent leadership and organizational changes at "${targetCompany}"'s Global Capability Center (GCC) or Global Delivery Center (GDC) operations in ${targetGeoRegion}. Specifically look for: new executive appointments or hires (CEO, CFO, COO, CTO, CISO, or country/site head roles) at the local GCC entity, leadership departures, org-structure or reporting-line changes, and any named executives currently running the local operation. Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Expansion Signals & Facility Activity',
      query: `${getSearchRecencyInstruction()}Research recent expansion signals for "${targetCompany}" in ${targetGeoRegion} relevant to its Global Capability Center (GCC) or Global Delivery Center (GDC) footprint: new facility openings or expansions, headcount growth announcements, landmark contract wins, capital investment or real estate commitments, acquisitions or divestments touching the region, and government/regulatory empanelments. Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Recent Corporate Developments',
      query: `${getSearchRecencyInstruction()}Research the most recent corporate developments for "${targetCompany}" relevant to its ${coreIndustrySegment} business and overall strategy: recent earnings results, major restructuring, technology or AI strategy announcements, and any developments materially affecting its ${targetGeoRegion} operations. Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Technology Stack & Infrastructure',
      query: `${getSearchRecencyInstruction()}Research "${targetCompany}"'s core technology stack and infrastructure, especially as deployed or developed at its ${targetGeoRegion} Global Capability Center (GCC)/Global Delivery Center (GDC): cloud platforms in use, legacy systems being modernized, AI/ML platforms and tooling, application architecture, and cybersecurity/compliance frameworks. Cite the publication date and source for every fact found.`,
    },
  ];

  // Gemini Google Search grounding — a second, independent live-search
  // engine, run in parallel with Parallel.AI so the research base draws
  // from two distinct grounded-search sources rather than one.
  const geminiQueries: { label: string; query: string }[] = [
    {
      label: 'Gemini — C-Suite & Named Executives',
      query: `${getSearchRecencyInstruction()}Using Google Search, find the current named executives running "${targetCompany}"'s Global Capability Center (GCC) or Global Delivery Center (GDC) operations in ${targetGeoRegion} — CEO, CFO, COO, CTO, CISO, and business-unit leads based locally. For each, give their title, reporting line, functional scope, and the date/source of the most recent confirmation of their role. Prioritize the most recent appointments and organizational changes.`,
    },
    {
      label: 'Gemini — Consulting/Advisory Firm Relationship',
      query: `${getSearchRecencyInstruction()}Using Google Search, find any documented relationship between "${targetCompany}" and major consulting/advisory firms (Deloitte, Accenture, EY, KPMG, PwC, McKinsey, BCG) involving its ${targetGeoRegion} operations — compliance advisory, transformation projects, consortium work, or go-to-market partnerships. Cite the publication date and source for every fact found.`,
    },
  ];

  const [parallelSettled, geminiSettled] = await Promise.all([
    Promise.allSettled(parallelQueries.map((q) => runResearch(q.query, 'base'))),
    Promise.allSettled(geminiQueries.map((q) => runGeminiGroundedSearch(q.query, q.label).then((r) => r.text))),
  ]);

  const blocks: string[] = [];
  parallelSettled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) blocks.push(`=== [Parallel.AI] ${parallelQueries[idx].label} ===\n${r.value}`);
    else console.warn(`[parallelAI] GCC Sales Play Parallel.AI query "${parallelQueries[idx].label}" failed:`, r.status === 'rejected' ? r.reason : 'No data');
  });
  geminiSettled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) blocks.push(`=== [Gemini] ${geminiQueries[idx].label} ===\n${r.value}`);
    else console.warn(`[parallelAI] GCC Sales Play Gemini query "${geminiQueries[idx].label}" failed:`, r.status === 'rejected' ? r.reason : 'No data');
  });

  return blocks.join('\n\n');
}

// ── Industry Outsourcing Report Research ──────────────────────────────────────
// Same gap as GCC Sales Play had: synthesizeOutsourcingReportChunk called
// Claude directly on training knowledge only, with no live search step at
// all. Runs 7 queries across two independent search engines (5 Parallel.AI +
// 2 Gemini) up front, fed into all 4 synthesis chunks as grounded research —
// same architecture as researchGccSalesPlay above.
export async function researchOutsourcingReport(input: {
  vendorName: string;
  targetIndustry: string;
  geoFocus: string;
  focusTech: string;
  focusSegment: string;
}): Promise<string> {
  const { vendorName, targetIndustry, geoFocus, focusTech, focusSegment } = input;

  const parallelQueries: { label: string; query: string }[] = [
    {
      label: 'Vendor Positioning & Portfolio',
      query: `${getSearchRecencyInstruction()}Research "${vendorName}"'s current product/service portfolio, technology partnerships, and go-to-market positioning relevant to "${focusTech}" and the "${targetIndustry}" industry. Include named alliances, platform integrations, and how the company markets itself in this space. Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Industry Outsourcing Deals & Contracts',
      query: `${getSearchRecencyInstruction()}Research major outsourcing contracts, managed-services deals, and IT/digital transformation engagements (TCV over $25M where disclosed) signed in the "${targetIndustry}" industry, especially involving "${focusSegment}" and "${focusTech}". For each, give the customer, vendor, announcement date, deal description, and contract value if disclosed. Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Competitor Benchmarking',
      query: `${getSearchRecencyInstruction()}Research the top competitors to "${vendorName}" competing for "${targetIndustry}" outsourcing and technology services budgets, particularly around "${focusTech}". For each competitor, give their core strengths, notable recent wins or losses, and how they position against "${vendorName}". Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Key Customer Accounts',
      query: `${getSearchRecencyInstruction()}Research named enterprise accounts in the "${targetIndustry}" industry, prioritizing "${focusSegment}", that have publicly disclosed outsourcing relationships, technology suppliers, or digital transformation initiatives relevant to "${focusTech}". Cite the publication date and source for every fact found.`,
    },
    {
      label: 'Regional Market Dynamics & M&A Activity',
      query: `${getSearchRecencyInstruction()}Research recent business trends, technology trends, regulatory drivers/barriers, and M&A/consolidation activity (mergers, acquisitions, joint ventures, partnerships) in the "${targetIndustry}" industry's technology/outsourcing supplier ecosystem, focused on "${geoFocus}". Cite the publication date and source for every fact found.`,
    },
  ];

  const geminiQueries: { label: string; query: string }[] = [
    {
      label: 'Gemini — Emerging Outsourcing Trends',
      query: `${getSearchRecencyInstruction()}Using Google Search, find the most recent emerging outsourcing and technology-delivery trends affecting the "${targetIndustry}" industry, especially around "${focusTech}". Include named examples of companies adopting these trends and the source/date for each.`,
    },
    {
      label: 'Gemini — Vendor Competitive Capability',
      query: `${getSearchRecencyInstruction()}Using Google Search, find recent (last 3 years) evidence of "${vendorName}"'s capability and track record delivering "${focusTech}"-related services within the "${targetIndustry}" industry — named case studies, press releases, analyst commentary, or customer references. Cite the publication date and source for every fact found.`,
    },
  ];

  const [parallelSettled, geminiSettled] = await Promise.all([
    Promise.allSettled(parallelQueries.map((q) => runResearch(q.query, 'base'))),
    Promise.allSettled(geminiQueries.map((q) => runGeminiGroundedSearch(q.query, q.label).then((r) => r.text))),
  ]);

  const blocks: string[] = [];
  parallelSettled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) blocks.push(`=== [Parallel.AI] ${parallelQueries[idx].label} ===\n${r.value}`);
    else console.warn(`[parallelAI] Outsourcing Report Parallel.AI query "${parallelQueries[idx].label}" failed:`, r.status === 'rejected' ? r.reason : 'No data');
  });
  geminiSettled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) blocks.push(`=== [Gemini] ${geminiQueries[idx].label} ===\n${r.value}`);
    else console.warn(`[parallelAI] Outsourcing Report Gemini query "${geminiQueries[idx].label}" failed:`, r.status === 'rejected' ? r.reason : 'No data');
  });

  return blocks.join('\n\n');
}

// ── IT Jobs Research ──────────────────────────────────────────────────────────
// OSINT-style crawl of a company's Careers Portal and LinkedIn Jobs page for
// open IT/Software Engineering roles posted in the last 6 months, balanced
// across AMER/APAC/EMEA. Same dual-engine (Gemini + Parallel.AI) architecture
// as researchGccSalesPlay/researchOutsourcingReport — research runs once and
// feeds all 3 region-specific synthesis chunks.
export async function researchItJobs(input: { companyName: string; companyDomain: string; linkedinHandle?: string }): Promise<{ text: string; diagnostics: Record<string, unknown> }> {
  const { companyName, companyDomain, linkedinHandle } = input;
  const identityAnchor = `COMPANY: "${companyName}", operating at the domain ${companyDomain}. This domain is the definitive identifier — confirm every role you report belongs to this specific company's own careers portal or LinkedIn company page, not a similarly-named company.\n\n`;

  // A supplied LinkedIn handle (e.g. "stripe" from linkedin.com/company/stripe)
  // lets the LinkedIn Jobs query target the exact page directly instead of
  // asking the research engine to first guess the handle from the company
  // name — the same kind of precision win the domain anchor already gives
  // the careers-portal query.
  const linkedinJobsUrl = linkedinHandle
    ? `https://www.linkedin.com/company/${linkedinHandle}/jobs/`
    : undefined;
  const linkedinTarget = linkedinJobsUrl
    ? `"${companyName}"'s LinkedIn company jobs page at ${linkedinJobsUrl} specifically`
    : `"${companyName}"'s LinkedIn company jobs page (linkedin.com/company/.../jobs/ — identify the correct company handle first)`;

  // Careers Portal uses the thin-result fallback (Google only kicks in if
  // Parallel.AI's crawl looks too short to be real). LinkedIn Jobs always
  // cross-checks both engines unconditionally (runResearchDualEngine) — its
  // pages are JS-rendered and bot-gated, so a length-based "was this good
  // enough" heuristic is a weak signal there; the caller's DUAL-SOURCE
  // COVERAGE rule below depends on this block actually being reliable, not
  // just present.
  const careersPortalQuery = `${getSearchRecencyInstruction()}${identityAnchor}Research open IT and Software Engineering job postings on "${companyName}"'s official careers portal (likely at or linked from ${companyDomain}). For each role found, extract: exact job title, posting or last-modified date, office location (city, state/province, country), required technical skills/tech stack, and a brief description of the role's focus. Prioritize roles in Core Software Engineering, Cloud & Infrastructure Architecture, Cyber Security/DevSecOps, Data Analytics/AI/ML, and Technical Program Management. Include the exact URL for each listing.`;
  const linkedinJobsQuery = `${getSearchRecencyInstruction()}${identityAnchor}Research open IT and Software Engineering job postings on ${linkedinTarget}. For each role found, extract: exact job title, posting or last-refreshed date, office location (city, state/province, country), required technical skills/tech stack, and a brief description of the role's focus. Prioritize roles in Core Software Engineering, Cloud & Infrastructure Architecture, Cyber Security/DevSecOps, Data Analytics/AI/ML, and Technical Program Management. Include the exact LinkedIn job posting URL for each listing.`;

  // Short, keyword-style queries for the Google Custom Search leg specifically
  // — CSE does plain keyword matching, so it needs `site:` operators and a
  // handful of terms, not a paragraph of research instructions.
  const careersPortalGoogleQuery = `site:${companyDomain} careers OR jobs software engineer`;
  const linkedinJobsGoogleQuery = linkedinHandle
    ? `site:linkedin.com/jobs "${companyName}" software engineer`
    : `site:linkedin.com/company "${companyName}" jobs software engineer`;

  const parallelOnlyQueries: { label: string; query: string }[] = [
    {
      label: 'AMER Region IT Roles',
      query: `${getSearchRecencyInstruction()}${identityAnchor}Research open IT/Software Engineering job postings at "${companyName}" specifically located in the Americas (AMER) region — United States, Canada, Mexico, Brazil, or other American countries. Include exact posting dates, city/state, required tech skills, and the source URL (careers portal or LinkedIn jobs page) for each listing.`,
    },
    {
      label: 'APAC Region IT Roles',
      query: `${getSearchRecencyInstruction()}${identityAnchor}Research open IT/Software Engineering job postings at "${companyName}" specifically located in the Asia-Pacific (APAC) region — India, Singapore, Japan, Australia, China, or other APAC countries. Include exact posting dates, city/state, required tech skills, and the source URL (careers portal or LinkedIn jobs page) for each listing.`,
    },
    {
      label: 'EMEA Region IT Roles',
      query: `${getSearchRecencyInstruction()}${identityAnchor}Research open IT/Software Engineering job postings at "${companyName}" specifically located in the Europe, Middle East, or Africa (EMEA) region — UK, Germany, France, UAE, South Africa, or other EMEA countries. Include exact posting dates, city/state, required tech skills, and the source URL (careers portal or LinkedIn jobs page) for each listing.`,
    },
  ];

  const geminiQueries: { label: string; query: string }[] = [
    {
      label: 'Gemini — Cyber Security/DevSecOps and Data/AI/ML Roles',
      query: `${getSearchRecencyInstruction()}${identityAnchor}Using Google Search, find open Cyber Security, DevSecOps, Data Analytics, and AI/ML engineering job postings at "${companyName}" (careers portal or LinkedIn jobs page), posted within the last 6 months. Include exact posting dates, office locations (city, state/province, country), required tech skills, and the exact source URL for each listing.`,
    },
    {
      label: 'Gemini — Cloud Infrastructure and Technical Program Management Roles',
      query: `${getSearchRecencyInstruction()}${identityAnchor}Using Google Search, find open Cloud & Infrastructure Architecture and Technical Program Management job postings at "${companyName}" (careers portal or LinkedIn jobs page), posted within the last 6 months. Include exact posting dates, office locations (city, state/province, country), required tech skills, and the exact source URL for each listing.`,
    },
  ];

  const [careersSettled, linkedinSettled, parallelOnlySettled, geminiSettled] = await Promise.all([
    runResearchWithGoogleFallback(careersPortalQuery, 200, careersPortalGoogleQuery),
    runResearchDualEngine(linkedinJobsQuery, linkedinJobsGoogleQuery),
    Promise.allSettled(parallelOnlyQueries.map((q) => runResearch(q.query, 'base'))),
    Promise.allSettled(geminiQueries.map((q) => runGeminiGroundedSearch(q.query, q.label).then((r) => r.text))),
  ]);

  const blocks: string[] = [];
  if (careersSettled) blocks.push(`=== [Careers Portal] Careers Portal — IT/Software Engineering Openings ===\n${careersSettled}`);
  else console.warn('[parallelAI] IT Jobs Careers Portal query returned no data');
  if (linkedinSettled) blocks.push(`=== [LinkedIn Jobs] LinkedIn Jobs — IT/Software Engineering Openings ===\n${linkedinSettled}`);
  else console.warn('[parallelAI] IT Jobs LinkedIn Jobs query returned no data');
  parallelOnlySettled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) blocks.push(`=== [Parallel.AI] ${parallelOnlyQueries[idx].label} ===\n${r.value}`);
    else console.warn(`[parallelAI] IT Jobs Parallel.AI query "${parallelOnlyQueries[idx].label}" failed:`, r.status === 'rejected' ? r.reason : 'No data');
  });
  geminiSettled.forEach((r, idx) => {
    if (r.status === 'fulfilled' && r.value) blocks.push(`=== [Gemini] ${geminiQueries[idx].label} ===\n${r.value}`);
    else console.warn(`[parallelAI] IT Jobs Gemini query "${geminiQueries[idx].label}" failed:`, r.status === 'rejected' ? r.reason : 'No data');
  });

  return {
    text: blocks.join('\n\n'),
    diagnostics: {
      linkedinDualEngine: lastDualEngineDiagnostics,
      linkedinBlockPresent: !!linkedinSettled,
      linkedinBlockLength: linkedinSettled?.length || 0,
      careersBlockPresent: !!careersSettled,
      careersBlockLength: careersSettled?.length || 0,
    },
  };
}

// ── Sales Play Context Research ────────────────────────────────────────────────
// Comprehensive competitive intelligence gathering for a sales play.
// Covers: target account landscape, competitor weaknesses, your company's strengths.

export async function researchSalesPlayContext(
  yourCompany: string,
  competitorName: string,
  targetAccount: string,
  targetIndustry: string,
  strategicPriorities?: string[],
  solutionAreas?: string
): Promise<string> {
  const hasPriorities = strategicPriorities && strategicPriorities.length > 0;
  const hasSolutions  = solutionAreas && solutionAreas.trim().length > 0;

  const prioritySection = hasPriorities
    ? `- Target Account's Strategic Priorities (user-supplied):\n${strategicPriorities!.map((p, i) => `${i + 1}. ${p}`).join('\n')}`
    : `- Target Account's Strategic Priorities: NOT PROVIDED — you MUST discover and list 4–5 top strategic IT/digital priorities for ${targetAccount} in SECTION A item 6.`;

  const solutionSection = hasSolutions
    ? `- Selling Company's Key Solution Areas (user-supplied): ${solutionAreas}`
    : `- Selling Company's Key Solution Areas: NOT PROVIDED — you MUST identify and list ${yourCompany}'s key solution portfolio for ${targetIndustry} in SECTION C item 1.`;

  const query = `
${getSearchRecencyInstruction()}B2B sales intelligence brief — be concise, bullet points only, max 800 words total.

Context: ${yourCompany} selling to ${targetAccount} (${targetIndustry}), displacing ${competitorName}.
${prioritySection}
${solutionSection}

A) ${targetAccount}: Current tech stack, top 3 digital initiatives, key IT decision-makers, known pain points.
${!hasPriorities ? `Also list DISCOVERED STRATEGIC PRIORITIES (4-5 items, labeled exactly that way).` : ''}

B) ${competitorName} weaknesses in ${targetIndustry}: Product gaps, G2/Gartner complaints, pricing issues, failed deals.

C) ${yourCompany} strengths: ${!hasSolutions ? `DISCOVERED SOLUTION AREAS (labeled exactly that way), then:` : ''} 2-3 case studies in ${targetIndustry} with outcomes, key tech differentiators vs ${competitorName}, relevant partnerships.

Be specific and evidence-based. Skip anything not publicly documented.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for sales play (${yourCompany} vs ${competitorName} at ${targetAccount}): ${msg}`;
  }
}

// ── Key Prospective Buyers Research ──────────────────────────────────────────
// Deep research on senior executives' public statements, interviews, posts,
// annual reports, LinkedIn activity, press releases, YouTube appearances,
// and X/Twitter commentary to surface business focus areas for pitching.

export async function researchKeyBuyers(
  companyName: string,
  domain?: string
): Promise<string> {
  const domainLine = domain
    ? `IMPORTANT: The company is identified by its website domain "${domain}". Research ONLY this specific company — do NOT confuse it with other companies that share a similar name. Start your research from ${domain}.`
    : '';
  const query = `
${getSearchRecencyInstruction()}Research the key senior executives of "${companyName}"${domain ? ` (website: ${domain})` : ''} and their publicly expressed business priorities, strategic focus areas, and thought leadership.

${domainLine}

Your goal is to identify 10-15 insights that a B2B sales team can use to tailor their pitch to specific executives based on their stated priorities.

SOURCES TO RESEARCH (check ALL of these):
1. Company website (${domain || 'company website'}) — leadership page, blog posts, press releases, investor presentations
2. LinkedIn — executive profiles, posts, articles, and activity (CEO, CFO, CTO, CIO, CDO, CMO, COO, SVPs, VPs)
3. Annual reports and quarterly earnings call transcripts — executive commentary
4. Press releases and media interviews — quotes from executives on strategy
5. Conference keynotes and panel appearances — executive presentations (Gartner, CES, Davos, industry events)
6. YouTube — executive interviews, company channel keynotes, fireside chats
7. X (Twitter) — executive posts and commentary on business topics
8. Podcasts — executive guest appearances
9. Testimonials and customer events — executive statements about partnerships or technology

FOR EACH INSIGHT FOUND, provide:
1. EXECUTIVE: Full name, exact job title, and department/function (e.g. "Jane Smith, Chief Technology Officer, Technology")
2. THEME: The strategic business focus area the executive is discussing (e.g. "AI-driven Supply Chain Optimisation", "Cloud-first Digital Transformation", "Sustainability & ESG Reporting")
3. REFERENCE: The EVENT or OCCASION where the executive made this statement (e.g. "Annual General Meeting ${new Date().getFullYear()}", "Investor Day Keynote, Nov ${new Date().getFullYear() - 1}", "World Economic Forum Panel, Jan ${new Date().getFullYear()}", "Q3 FY${new Date().getFullYear()} Earnings Call", "NASSCOM Technology Leadership Forum ${new Date().getFullYear()}", "Banking Technology Summit, Feb ${new Date().getFullYear()}"). This should be the event/forum/occasion — NOT the publication or website.
4. EXCERPT: The most relevant direct quote from the executive if available, OR a close paraphrase of their key statement. Prefer direct quotes in quotation marks.

IMPORTANT RULES:
- Focus on C-suite and SVP/VP level executives — the decision-makers
- Each insight should surface a different business focus area or angle
- Prioritise recent statements (${currentYearRangeLabel()})
- Include the executive's EXACT title as listed on LinkedIn or the company website
- If a direct quote is available, use it verbatim in quotation marks
- Cover a diverse range of themes: technology, operations, growth, sustainability, talent, M&A, innovation, customer experience, cost optimisation, etc.
- If multiple executives speak to the same theme, include both — this shows organisational alignment

Format your response as structured text with clear sections per insight so it can be parsed into a table.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${companyName}: ${msg}`;
  }
}

// ── Industry Trends Research ─────────────────────────────────────────────────
// Research both business and technology trends affecting an industry segment.

export async function researchIndustryTrends(
  industrySegment: string,
  geography: string = 'Global'
): Promise<string> {
  const isGlobal = !geography || geography === 'Global';

  const geographyExamplesLine = isGlobal
    ? '- Give concrete examples from MULTIPLE GLOBAL REGIONS (Americas, EMEA, APAC)'
    : `- Focus ALL examples specifically on the ${geography} region/market\n- Provide examples from companies, regulations, and market dynamics within ${geography}\n- Include region-specific data points, analyst reports, and regulatory context for ${geography}`;

  const geographyContext = isGlobal
    ? ''
    : `\n\nGEOGRAPHIC FOCUS: ${geography}\nAll trends, data, and examples should be specifically relevant to the ${geography} market. Discuss how global trends manifest specifically in ${geography}.`;

  const query = `
${getSearchRecencyInstruction()}Research the major Business Trends and Technology Trends shaping the "${industrySegment}" industry in ${currentYearRangeLabel()}.${geographyContext}

PART A — BUSINESS TRENDS
Research trends across ALL of the following dimensions. For each, provide specific data, named examples, and evidence:

1. MACROECONOMY — How do interest rates, inflation, GDP growth, currency shifts, trade policies, and geopolitical tensions affect the ${industrySegment} industry? What macro tailwinds and headwinds are most material?

2. DEMAND — What are the key shifts in demand patterns? Are there new customer segments, geographic markets, or use cases driving growth? What is the growth trajectory of the industry?

3. SUPPLY — What supply-side dynamics are changing? Raw material availability, manufacturing capacity, supply chain restructuring, nearshoring/reshoring trends, logistics evolution?

4. CUSTOMER — How are customer expectations and behaviours changing? What do customers now demand in terms of experience, sustainability, personalisation, and digital engagement?

5. COMPETITION — How is the competitive landscape evolving? New entrants, consolidation via M&A, platform plays, ecosystem strategies, cross-industry disruption?

6. REGULATORY — What regulations are pending or recently enacted? ESG mandates, data privacy, AI governance, trade barriers, sector-specific compliance requirements?

7. PRICING — What pricing model shifts are underway? Subscription vs. one-time, value-based pricing, dynamic pricing, margin compression or expansion trends?

8. OTHER KEY ISSUES — Any other significant business trends not covered above: workforce changes, sustainability pressures, geopolitical supply chain risks, new business models, etc.

PART B — TECHNOLOGY TRENDS
Research BOTH emerging and traditional technology trends:

1. EMERGING TECHNOLOGY TRENDS — Generative AI, AI/ML at scale, edge computing, digital twins, quantum computing readiness, blockchain/Web3, spatial computing, autonomous systems, biotech convergence — whichever are most relevant to ${industrySegment}.

2. TRADITIONAL TECHNOLOGY TRENDS — Cloud migration (multi-cloud, hybrid), ERP modernisation, cybersecurity evolution, data platform consolidation, IoT/IIoT maturity, RPA/intelligent automation scaling, legacy system decommissioning — whichever are most relevant to ${industrySegment}.

FOR EVERY TREND:
- Name the trend clearly
- Describe its impact on the ${industrySegment} industry
- Provide a detailed description with specific data points
${geographyExamplesLine}
- Cite sources: analyst reports (Gartner, Forrester, McKinsey, IDC), industry publications, company announcements, regulatory filings

Provide specific, evidence-based findings. Cite every claim with a source. State "Not publicly disclosed" where data is unavailable.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${industrySegment} industry trends: ${msg}`;
  }
}

// ── Industry Report Research ────────────────────────────────────────────────
// Runs up to 4 research queries concurrently for a comprehensive industry report.

export async function researchIndustryReport(
  queries: string[],
  onQueryDone?: (completedIdx: number, total: number) => void
): Promise<string[]> {
  // 6 (was 4). The scope wizard typically produces 8 queries covering market
  // size, trends, competitive landscape, regulation, applications and
  // innovation; capping at 4 discarded entire research dimensions before any
  // request was made. These run concurrently and each successful call costs
  // ~$0.01, so the extra depth is cheap in both time and money.
  const limited = queries.slice(0, 6);
  // The queries themselves come from Claude's scope-extraction step (see
  // extractScopeWithWizard in claudeAI.ts) and do not carry any recency
  // instruction of their own, so prepend it here before dispatching to the
  // research engine — same treatment as every other query built in this file.
  const settled = await Promise.allSettled(
    limited.map((q) => runResearch(`${getSearchRecencyInstruction()}${q}`, 'base'))
  );
  const results = settled.map((r, idx) => {
    if (r.status === 'fulfilled') {
      onQueryDone?.(idx + 1, limited.length);
      return r.value;
    }
    const msg = r.reason instanceof Error ? r.reason.message : 'Research failed';
    console.warn(`[parallelAI] Industry report query ${idx + 1} failed: ${msg}`);
    onQueryDone?.(idx + 1, limited.length);
    return `Research unavailable for query ${idx + 1}: ${msg}`;
  });
  return results;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── High Growth Niche Industry Research ──────────────────────────────────────

export async function researchNicheIndustries(
  input: {
    industryVertical: string;
    subSegmentOrTheme?: string;
    geography: string;
    minimumCAGR: string;
    outputMode: string;
    numberOfTopics: number;
    segmentationDepth: string;
    additionalContext?: string;
  }
): Promise<string> {
  const modeLabel =
    input.outputMode === 'white_space' ? 'white-space'
    : input.outputMode === 'bestseller' ? 'bestseller'
    : 'white-space AND bestseller';

  const depthNote = input.segmentationDepth === 'deep'
    ? 'Also include application layer and buyer type as segmentation axes.'
    : '';

  const themeLine = input.subSegmentOrTheme
    ? `\nSub-segment or theme focus: ${input.subSegmentOrTheme}`
    : '';

  const contextLine = input.additionalContext
    ? `\nAdditional context (regulatory signals, M&A, tariffs, emerging tech angles):\n${input.additionalContext.slice(0, 5000)}`
    : '';

  const query = `
${getSearchRecencyInstruction()}You are a senior market intelligence strategist specializing in syndicated research report topic identification, with deep expertise in how firms like MarketsandMarkets, GlobalData, Grand View Research, Global Market Insights, Market Research Future, Wise Guy Reports, IMARC, and Research&Markets select and validate niche high-growth topics.

INDUSTRY VERTICAL: ${input.industryVertical}${themeLine}
GEOGRAPHY FOCUS: ${input.geography}
MINIMUM CAGR THRESHOLD: ≥${input.minimumCAGR}%
OUTPUT MODE: ${modeLabel}
NUMBER OF TOPICS: ${input.numberOfTopics}${contextLine}

Identify ${input.numberOfTopics} ${modeLabel} report topics passing ALL THREE filters:

FILTER 1 — SPECIFICITY: Narrow enough that a buyer would pay $3,000–$5,000 for a standalone report. Generic parent-level topics fail. Must be specific product + specific application + geographic qualifier.

FILTER 2 — GROWTH SIGNAL: Structural CAGR ≥${input.minimumCAGR}% driven by ≥2 megatrends (AI/digitization, decarbonization, demographic shift, reshoring, regulatory tailwinds, platform convergence).

FILTER 3 — SEGMENTABILITY: Segmentable along ≥3 axes (technology type, region, end-use, company type, price tier, etc.). ${depthNote}

For white-space topics: NO major research platform has a standalone report yet, OR coverage is 3+ years old. Justify why this gap exists.
For bestseller topics: mirror highest-selling reports — specific product + specific application + geographic qualifier + near-future forecast window (${new Date().getFullYear()}–${new Date().getFullYear() + 6} or similar).

FOR EACH TOPIC provide:
- A specific report title (in the style of MarketsandMarkets / Grand View Research report names)
- Whether it is "white_space" or "bestseller"
- Estimated CAGR range (e.g. "18–22%")
- Base market size estimate (e.g. "$2.4B (${new Date().getFullYear() - 1})")
- White space score (1–10, where 10 = completely uncovered)
- Competition level: none/low/moderate/high
- Primary growth driver: one sentence naming the specific megatrend(s)
- Segmentation axes: 3–5 specific axes
- Verdict: "strong buy", "pursue", or "monitor"
- Rationale: 2 sentences max explaining why this topic qualifies

Cite research platform coverage gaps, analyst reports, and industry data wherever possible. Be extremely specific — avoid generic market names.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for niche industry topics: ${msg}`;
  }
}

// ── Marketing Strategy Framework Research ────────────────────────────────────

export async function researchMarketingStrategy(
  industryOrSegment: string,
  framework: string,
  productContext?: string,
  companyName?: string,
  companyDomain?: string,
  focusTech?: string,
  otherContext?: string
): Promise<string> {
  const productLine = productContext
    ? `\nPRODUCT/SERVICE CONTEXT:\n${productContext.slice(0, 3000)}`
    : '';

  const frameworkInstructions: Record<string, string> = {
    'BCG Matrix': `Analyse the ${industryOrSegment} industry using the BCG Growth-Share Matrix. Identify products/segments/business units that fall into: Stars (high growth, high share), Cash Cows (low growth, high share), Question Marks (high growth, low share), Dogs (low growth, low share). Provide market growth rates and relative market share data for each.`,
    'SWOT': `Conduct a comprehensive SWOT analysis for operating in the ${industryOrSegment} industry. Identify internal Strengths and Weaknesses, and external Opportunities and Threats. For each item, provide specific evidence, data points, and strategic implications.`,
    'Porters Five Forces': `Analyse the ${industryOrSegment} industry using Porter's Five Forces: (1) Competitive Rivalry — number of competitors, market concentration, differentiation; (2) Threat of New Entrants — barriers to entry, capital requirements, regulation; (3) Threat of Substitutes — alternative solutions, switching costs; (4) Bargaining Power of Customers — customer concentration, price sensitivity; (5) Bargaining Power of Suppliers — supplier concentration, input criticality. Rate each force as High/Medium/Low with evidence.`,
    'Ansoff Matrix': `Analyse growth strategies for the ${industryOrSegment} industry using the Ansoff Matrix: (1) Market Penetration — existing products in existing markets; (2) Market Development — existing products in new markets; (3) Product Development — new products in existing markets; (4) Diversification — new products in new markets. Provide specific strategies, examples, and risk assessments for each quadrant.`,
    '4P and 7P Marketing Mix': `Analyse the ${industryOrSegment} industry using the 4P and 7P Marketing Mix: Product, Price, Place, Promotion (core 4Ps) and People, Process, Physical Evidence (extended 7Ps). For each P, provide current industry practices, best-in-class examples, emerging trends, and strategic recommendations.`,
    'AIDA': `Analyse how companies in the ${industryOrSegment} industry can apply the AIDA model: Attention (awareness strategies), Interest (engagement tactics), Desire (value proposition building), Action (conversion optimization). Provide channel-specific strategies, metrics, and best practices for each stage.`,
    'PESTEL': `Conduct a PESTEL analysis of the ${industryOrSegment} industry: Political (regulations, trade policies, government stability), Economic (GDP growth, inflation, exchange rates, industry spending), Social (demographics, cultural trends, workforce shifts), Technological (emerging tech, R&D investment, digital transformation), Environmental (sustainability mandates, climate impact, ESG requirements), Legal (compliance frameworks, IP, data privacy). Cite specific regulations, data points, and trends.`,
    'North Star': `Identify the North Star metric and framework for the ${industryOrSegment} industry. Analyse: the primary value metric that drives long-term success, leading indicators that predict growth, input metrics that teams can directly influence, and how top companies in this industry define and track their North Star. Provide specific metrics, benchmarks, and case studies.`,
    'Flywheel Model': `Design a Flywheel growth model for the ${industryOrSegment} industry. Identify: the core flywheel loop (what creates momentum), key stages/components, how each stage reinforces the next, friction points that slow the flywheel, and strategies to reduce friction and increase momentum. Provide examples from successful companies in this industry.`,
    'Blue Ocean': `Apply Blue Ocean Strategy to the ${industryOrSegment} industry. Analyse: (1) Eliminate — which factors the industry takes for granted should be eliminated; (2) Reduce — which factors should be reduced well below industry standard; (3) Raise — which factors should be raised well above industry standard; (4) Create — which factors should be created that the industry has never offered. Identify uncontested market spaces and value innovation opportunities.`,
    '7S Framework': `Analyse the ${industryOrSegment} industry using McKinsey's 7S Framework: Strategy (competitive positioning), Structure (organizational models), Systems (processes and workflows), Shared Values (culture and mission), Style (leadership approaches), Staff (talent and capabilities), Skills (core competencies). Assess alignment between elements and identify gaps.`,
    'GE-McKinsey Matrix': `Analyse segments within the ${industryOrSegment} industry using the GE-McKinsey 9-Box Matrix. Evaluate each segment on: Industry Attractiveness (market size, growth rate, profitability, competition intensity) and Competitive Strength (market share, brand strength, technology position, margins). Classify segments as Invest and Grow, Hold and Selective, or Harvest and Divest.`,
    'Eisenhower Matrix': `Apply the Eisenhower Priority Matrix to strategic initiatives in the ${industryOrSegment} industry. Classify key strategic actions into: (1) Urgent and Important — do immediately; (2) Important but Not Urgent — schedule and plan; (3) Urgent but Not Important — delegate and automate; (4) Neither — eliminate. Provide specific actionable initiatives for each quadrant.`,
  };

  const frameworkInstruction = frameworkInstructions[framework] || `Analyse the ${industryOrSegment} industry using the ${framework} framework. Provide comprehensive analysis with specific data points, examples, and strategic implications.`;

  const companyLine   = companyName   ? `\nCOMPANY: ${companyName}` : '';
  const domainLine    = companyDomain ? `\nCOMPANY WEBSITE: ${companyDomain}` : '';
  const techLine      = focusTech     ? `\nFOCUS TECHNOLOGY: ${focusTech}` : '';
  const otherLine     = otherContext  ? `\nADDITIONAL CONTEXT: ${otherContext.slice(0, 2000)}` : '';
  const companyFocus  = companyName
    ? `Focus the analysis specifically on how ${companyName} can apply this framework, using the company's known positioning and offerings.`
    : '';
  const techFocus     = focusTech
    ? `Give particular emphasis to ${focusTech} technology and its strategic implications within each dimension.`
    : '';

  const query = `
${getSearchRecencyInstruction()}You are a seasoned McKinsey senior partner conducting a strategic analysis for a Fortune 500 client.${productLine}${companyLine}${domainLine}${techLine}${otherLine}

INDUSTRY: ${industryOrSegment}
FRAMEWORK: ${framework}
${companyFocus ? `\n${companyFocus}` : ''}${techFocus ? `\n${techFocus}` : ''}

${frameworkInstruction}

FOR EVERY ELEMENT/DIMENSION:
- Provide specific data points, percentages, and market figures
- Name real companies and examples${companyName ? ` — include ${companyName} where relevant` : ''}
- Cite analyst reports and industry sources (Gartner, McKinsey, BCG, Bain, Forrester, IDC)
- Rate strategic importance/priority: High/Medium/Low
- Include strategic implications and actionable recommendations

Be thorough, data-driven, and consultancy-grade in your analysis. Avoid generic statements — every insight should be specific and actionable.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable for ${framework} analysis of ${industryOrSegment}: ${msg}`;
  }
}

// ── Consulting Intelligence: Discovery + Per-firm Deep Research ───────────────

/**
 * Broad discovery query — finds which firms have published thought leadership
 * on the topic. Returns raw text listing firms, reports, themes.
 */
/**
 * Returns 4 rich topic-focused research blobs covering different firm clusters.
 * Topic-centric queries perform far better in Parallel.AI than firm-centric ones.
 */
export async function researchConsultingTLTopicBatches(
  topic: string,
  geography: string
): Promise<Array<{ label: string; rawText: string }>> {
  const queries = [
    {
      label: 'strategy-consulting',
      query: `${getSearchRecencyInstruction()}What are the latest strategic insights, frameworks, and reports on "${topic}" in ${geography} from McKinsey, BCG, Bain, Accenture, Oliver Wyman, Kearney, Roland Berger? Include report titles, key findings, statistics, market outlook, strategic recommendations, executive quotes, and URLs from ${currentYearRangeLabel()}, expanding to earlier years only if insufficient recent material exists — present the newest findings first and tag every data point with its publication year.`,
    },
    {
      label: 'big4-advisory',
      query: `${getSearchRecencyInstruction()}What are Deloitte, PwC, EY, KPMG, IBM Consulting, and Capgemini saying about "${topic}" in ${geography}? Include their published reports, white papers, industry outlooks, transformation studies, digital surveys, and key data points from ${currentYearRangeLabel()}, expanding to earlier years only if insufficient recent material exists — present the newest findings first and tag every data point with its publication year.`,
    },
    {
      label: 'tech-analysts',
      query: `${getSearchRecencyInstruction()}What are Gartner, Forrester, IDC, Everest Group, HFS Research, and ISG saying about "${topic}" in ${geography}? Include analyst predictions, market forecasts, hype cycles, Wave reports, technology assessments, adoption statistics, and vendor positioning from ${currentYearRangeLabel()}, expanding to earlier years only if insufficient recent material exists — present the newest findings first and tag every data point with its publication year.`,
    },
    {
      label: 'market-research',
      query: `${getSearchRecencyInstruction()}What are the latest market size, investment trends, startup activity, and economic research findings on "${topic}" in ${geography}? Include reports from CB Insights, PitchBook, World Economic Forum, Oxford Economics, MIT Sloan, HBR, S&P Global — key statistics, growth rates, investment volumes, and strategic outlooks from ${currentYearRangeLabel()}, expanding to earlier years only if insufficient recent material exists — present the newest findings first and tag every data point with its publication year.`,
    },
  ];

  const results = await Promise.all(
    queries.map(async ({ label, query }) => {
      try {
        const rawText = await runResearch(query, 'base');
        return { label, rawText: rawText.slice(0, 15000) };
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Research failed';
        return { label, rawText: `Research batch "${label}" failed: ${msg}` };
      }
    })
  );

  return results;
}

// ── Objection Handling Research ───────────────────────────────────────────────

export async function researchObjectionHandling(
  yourCompany: string,
  competitorName: string,
  targetAccount: string,
  targetIndustry: string,
  isIncumbent: boolean,
  competitorWeaknesses?: string
): Promise<string> {
  const incumbentLine = isIncumbent
    ? `CRITICAL: ${competitorName} is already DEPLOYED at ${targetAccount}. Focus heavily on switching cost drivers, migration complexity, and political/contractual lock-in risks.`
    : `${competitorName} is being evaluated against ${yourCompany} (not yet deployed).`;

  const weaknessLine = competitorWeaknesses?.trim()
    ? `Known ${competitorName} weaknesses: ${competitorWeaknesses}`
    : '';

  const query = `
${getSearchRecencyInstruction()}B2B competitive intelligence for objection handling — bullet points only, max 900 words.

Context: ${yourCompany} displacing ${competitorName} at ${targetAccount} (${targetIndustry}).
${incumbentLine}
${weaknessLine}

A) ${competitorName} weaknesses in ${targetIndustry}: G2/Gartner reviews, Glassdoor R&D red flags, pricing complaints, support issues, product gaps, failed deals or public criticism.

B) ${yourCompany} vs ${competitorName} head-to-head: Key differentiators, areas where ${yourCompany} wins on capability, TCO, support, industry fit. Include any analyst rankings.

C) ${targetAccount} context: Known vendor relationships, IT budget signals, digital transformation priorities, risk appetite, key decision-maker profiles.

D) Common objections heard in ${targetIndustry} displacement deals and what rebuttals work.

${isIncumbent ? `E) Incumbent displacement specifics: switching cost estimates, migration success stories from ${targetIndustry}, contractual flexibility signals, change-management playbooks that worked.` : ''}

Be specific, cite sources where possible, skip anything unverified.
`.trim();

  try {
    return await runResearch(query, 'base');
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Research failed';
    return `Research unavailable (${yourCompany} vs ${competitorName} at ${targetAccount}): ${msg}`;
  }
}
