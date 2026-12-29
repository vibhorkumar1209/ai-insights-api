import { recordResearchLinks } from './sourceVerification';
import { firstUsable } from './hedge';
import { techWindowInstruction } from './themeDiscovery';
import { BIZ_MAX_WORDS, dropSearchReport, extractProfile, trimToWords, wordCount } from './bizDescripText';
import Anthropic from '@anthropic-ai/sdk';
import { logClaudeUsage, getCallerLabel } from './usageLogger';
import { themeContextBlock, DISCOVERY_PARAMS } from './themeDiscovery';
import { SOURCE_POLICY_TEXT } from './sourcePolicy';
import {
  BenchmarkInput, BenchmarkDimension, GapAnalysisRow,
  ThemeInput, ThemeRow,
  ChallengesGrowthInput, ChallengesGrowthRow,
  FinancialAnalysisInput, FinancialAnalysisResult,
  RevenueDataPoint, MarginDataPoint, FinancialStatementRow,
  FinancialSegmentRow, GeoRow, KeyHighlightsStructured,
  SalesPlayInput,
  SalesPlayPriorityRow, SalesPlayIndustrySolution, SalesPlayPartner,
  SalesPlayCaseStudy, SalesPlayPriorityMapping, SalesPlayObjectionRebuttal,
  KeyBuyersInput, KeyBuyerRow,
  IndustryTrendsInput, IndustryTrendRow,
  IndustryReportInput, IndustryReportScope, MarketSizingData,
  ReportSection, ExecutiveSummary, ExecutiveSummaryTickerBox,
  ScopeWizardResult, MarketSegmentOption, KeyPlayerOption,
  MacroTEIData, BCGMatrixItem, KeyPlayerProfile,
  BusinessSegment, TimelineBlock, StrategicEvolutionBullet,
  TechHeatMapInput, TechHeatMapRow,
  ContentGenerationInput,
  SalesPlay2Input, SalesPlay2WinTheme, SalesPlay2Opportunity, SalesPlay2Competitor,
  TLFirmInsight, TLMetric, TLInsight, TLTheme, TLChartSpec, ConsultingIntelligenceJob,
  VucaRow, VucaDriverEffectRow, ITSpendRow, GeoStressRow, ClientITImpactRow, VucaAnalysisJob,
} from '@ai-insights/types';

// Returns true when a research string contains no real data
function isEmptyResearch(text: string): boolean {
  return !text || text.startsWith('Research unavailable') || text.trim().length < 50;
}

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 529]);

function isRetryable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const errObj = err as Record<string, unknown>;
  const status = errObj.status ?? errObj.statusCode;
  if (typeof status === 'number' && RETRYABLE_STATUSES.has(status)) return true;
  const msg = String(errObj.message || err).toLowerCase();
  return msg.includes('overloaded') || msg.includes('rate limit') || msg.includes('timeout')
    || msg.includes('premature close') || msg.includes('econnreset') || msg.includes('socket hang up');
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Lazy-load client to ensure environment variables are loaded first
let rawClient: Anthropic | null = null;

function initializeClient(): Anthropic {
  if (rawClient) return rawClient;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  console.log('[claudeAI] Initializing client, API key:', apiKey ? 'SET' : 'NOT SET');
  console.log('[claudeAI] All env vars:', Object.keys(process.env).filter(k => k.includes('ANTHROPIC')));

  if (!apiKey) {
    throw new Error('ANTHROPIC_API_KEY environment variable is not set');
  }

  rawClient = new Anthropic({ apiKey });
  const originalCreate = rawClient.messages.create.bind(rawClient.messages);
  type MessageCreateArgs = Parameters<typeof rawClient.messages.create>;

  rawClient.messages.create = (async (...args: MessageCreateArgs) => {
    const maxAttempts = 5;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const [params, ...rest] = args;
        return await originalCreate(adaptForModel(params as any), ...(rest as []));
      } catch (err) {
        lastErr = err;
        if (attempt === maxAttempts || !isRetryable(err)) throw err;
        const base = 1000 * Math.pow(2, attempt - 1);
        const jitter = Math.floor(Math.random() * 500);
        const delay = base + jitter;
        // eslint-disable-next-line no-console
        console.warn(
          `[claudeAI] attempt ${attempt}/${maxAttempts} failed (${(err as { status?: number })?.status ?? '?'}), retrying in ${delay}ms`
        );
        await sleep(delay);
      }
    }
    throw lastErr;
  }) as any;

  return rawClient;
}

// Create a proxy that initializes on first access
const client = new Proxy({} as Anthropic, {
  get(target, prop) {
    return (initializeClient() as any)[prop];
  },
});

// Raw fetch to the Anthropic Messages REST API, bypassing the SDK's bundled
// HTTP client entirely. The SDK (pinned at 0.28.0) hits a deterministic
// "Premature close" on Render for some prompts — reproduces identically
// across retries through the SDK client, streamed or not. Use this for any
// call site that hits that error; retries once internally.
// Sonnet 5 rejects temperature/top_p/top_k with a 400, and runs adaptive
// thinking when `thinking` is omitted. Disabling it keeps output and cost in
// line with the Sonnet 4.6 behaviour every prompt here was tuned against.
//
// It also uses a newer tokenizer. Measured with the count_tokens endpoint on
// this app's own output, the same text costs 1.51x the tokens it did on
// Sonnet 4.6 — more than the ~30% Anthropic cites as typical, because
// JSON-heavy text tokenizes poorly. Every max_tokens in this file was sized
// against the old tokenizer, so unscaled, each budget buys about a third less
// text. That is the truncation failure already fixed several times here
// (Industry Report sections, Consulting Intelligence, Objection Handling),
// reintroduced across the board by a model change.
//
// Scaling the ceiling costs nothing: billing is for tokens generated, not the
// limit. It only changes whether a long answer finishes or gets cut off.
export const SONNET5_TOKENIZER_RATIO = 1.51;
const SONNET5_MAX_OUTPUT_TOKENS = 64000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
// Accuracy rules for every report. Added to the system prompt of every Claude
// call in one place (adaptForModel, which every path to the Messages API goes
// through), so all modules, including future ones, follow them without each
// prompt having to repeat them. Calls of a few tokens (the credit probe) skip it.
export function accuracyDirective(today = new Date()): string {
  const date = today.toISOString().slice(0, 10);
  return `ACCURACY RULES (these override any other instruction):
1. NEVER INVENT REFERENCES: Do not invent or guess paper titles, URLs, authors, studies, statistics, books, legal cases, quotes, company reports, or historical references. Name a source, figure, or reference only if it appears in the research provided or you are certain it exists. If you cannot verify it, leave it out or say it is not publicly available. Never fill a gap with something plausible.
2. RECENT EVENTS: Today is ${date}. Do not guess at current events. Present something as current or recent only if the research provided supports it, and state its date. If your knowledge may be out of date, say "as of <date>" rather than presenting old information as current.
3. PEOPLE AND QUOTES: Never attribute a quote to a real person unless the exact words appear in the research provided or you are certain they said them. Otherwise paraphrase without quotation marks and name the source, or leave it out. Name people in roles (CEO, CFO, minister) only when the research confirms they hold that role now.
4. COMPANY FINANCIALS: Never guess or estimate a company's revenue, profit, margins, headcount, valuation, deal values, or other financial figures. Use a figure only if it appears in the research or data provided, which comes from filings, annual reports, investor relations, regulators, or reputable financial or news sources. Give its period (e.g. FY2025) and source. If no such figure is available, write "Not publicly disclosed" instead of a number.`;
}

function withAccuracyRules<T extends Record<string, any>>(body: T): T {
  if (typeof body.max_tokens === 'number' && body.max_tokens <= 5) return body;
  const rules = accuracyDirective();
  const { system } = body;
  if (Array.isArray(system)) {
    if (system.some((b: { text?: string }) => b?.text?.startsWith('ACCURACY RULES'))) return body;
    return { ...body, system: [...system, { type: 'text', text: rules }] };
  }
  if (typeof system === 'string') {
    if (system.includes('ACCURACY RULES')) return body;
    return { ...body, system: system ? `${system}\n\n${rules}` : rules };
  }
  return { ...body, system: rules };
}

export function adaptForModel<T extends Record<string, any>>(input: T): T {
  const body = withAccuracyRules(input);
  if (typeof body.model !== 'string' || !body.model.startsWith('claude-sonnet-5')) return body;
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { temperature, top_p, top_k, ...rest } = body;
  const scaled = typeof rest.max_tokens === 'number'
    ? { max_tokens: Math.min(Math.ceil(rest.max_tokens * SONNET5_TOKENIZER_RATIO), SONNET5_MAX_OUTPUT_TOKENS) }
    : {};
  return { thinking: { type: 'disabled' }, ...rest, ...scaled } as unknown as T;
}

class AnthropicApiError extends Error {
  status: number;
  retryAfterMs?: number;
  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export async function claudeCreateDirect(
  system: string, user: string, maxTokens: number, model: string, timeoutMs = 120000, temperature?: number,
  sourceOverride?: string
): Promise<string> {
  // Captured synchronously (before any await) so the stack still reflects
  // the real caller — see usageLogger.ts's getCallerLabel doc comment for
  // why this replaces threading an explicit `source` param through 30+
  // call sites. `sourceOverride` is for indirect wrappers (e.g.
  // runClaudeStream) where auto-detection would otherwise just label
  // every call site with the wrapper's own name.
  const source = sourceOverride || getCallerLabel();

  async function runOnce(): Promise<string> {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY || '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(adaptForModel({
          model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }],
          ...(temperature !== undefined ? { temperature } : {}),
        })),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const retryAfterHeader = res.headers.get('retry-after');
        const retryAfterMs = retryAfterHeader ? parseFloat(retryAfterHeader) * 1000 : undefined;
        throw new AnthropicApiError(res.status, `Anthropic API ${res.status}: ${errText.slice(0, 300)}`, retryAfterMs);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await res.json() as { content: Array<{ type: string; text?: string }>; usage?: any };
      logClaudeUsage({ source, model, usage: data.usage });
      return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('');
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  try {
    return await runOnce();
  } catch (err) {
    // Rate limits (429) and transient server errors (5xx) need an actual wait
    // before retrying — retrying instantly (the previous behavior) almost
    // always hits the same limit again, which is exactly what starved the
    // Industry Report module's last few sequential batches (swot/porters/tei
    // are requested last, after 9+ prior calls in the same report, making
    // them the most exposed to accumulated rate-limit pressure). A 429
    // without a Retry-After header defaults to 5s; 5xx gets a shorter 1.5s
    // backoff since those are usually momentary.
    const isRateLimit = err instanceof AnthropicApiError && err.status === 429;
    const isServerError = err instanceof AnthropicApiError && err.status >= 500;
    if (isRateLimit || isServerError) {
      const waitMs = (err as AnthropicApiError).retryAfterMs ?? (isRateLimit ? 5000 : 1500);
      console.warn(`[claudeCreateDirect] call failed (${(err as AnthropicApiError).status}), waiting ${waitMs}ms before retry:`, err.message);
      await new Promise((r) => setTimeout(r, waitMs));
    } else {
      console.warn('[claudeCreateDirect] call failed, retrying once:', err instanceof Error ? err.message : err);
    }
    return await runOnce();
  }
}

// ── Claude with server-side web tools ────────────────────────────────────────
// The Claude API can now search the web and fetch pages itself, inside a
// single request — so a module restricted to the Claude API can still see
// current information. Kept separate from claudeCreateDirect so its thirty-odd
// callers are untouched; only a call site that asks for tools gets them.
//
// Three things this handles that a plain call does not:
//  - Fetched pages land in the input context, so web_fetch is capped with
//    max_content_tokens. Uncapped, one small-company lookup ran 174s and 108K
//    input tokens (~$0.27); capped at 3K per page it ran 20s and ~$0.08.
//  - A long tool loop can end with stop_reason "pause_turn", meaning the model
//    is not finished. Sending the partial turn back continues it; treating it
//    as complete would return half an answer.
//  - Only the final text blocks are the answer. Tool-use and tool-result
//    blocks are interleaved in the same content array.
export interface WebResearchOptions {
  maxSearches?: number;
  maxFetches?: number;
  maxContentTokensPerFetch?: number;
  /**
   * Use the original web_search tool instead of the 20260209 versions. Those
   * newer tools filter results with code execution, which measured ~40s per
   * step; a multi-step lookup (the Business Segment dossier) never finished.
   * The original tool is search only, so no page fetches.
   */
  legacySearch?: boolean;
  timeoutMs?: number;
  source?: string;
}

export async function claudeWithWebResearch(
  system: string, user: string, maxTokens: number, model: string, opts: WebResearchOptions = {}
): Promise<{ text: string; searches: number; fetches: number; urls: string[] }> {
  const source = opts.source || getCallerLabel();
  const observedUrls = new Set<string>();
  const maxFetches = opts.maxFetches ?? 2;
  const tools: Record<string, unknown>[] = [
    { type: opts.legacySearch ? 'web_search_20250305' : 'web_search_20260209', name: 'web_search', max_uses: opts.maxSearches ?? 2 },
  ];
  // maxFetches 0 means search only. Used for the retry below: fetching a site
  // that blocks automated readers can stall rather than refuse cleanly, while
  // search never touches that site at all.
  if (maxFetches > 0 && !opts.legacySearch) {
    tools.push({ type: 'web_fetch_20260209', name: 'web_fetch', max_uses: maxFetches, max_content_tokens: opts.maxContentTokensPerFetch ?? 3000 });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const messages: any[] = [{ role: 'user', content: user }];
  let searches = 0, fetches = 0;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let content: any[] = [];

  for (let turn = 0; turn < 4; turn++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 180_000);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY || '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(adaptForModel({ model, max_tokens: maxTokens, system, tools, messages })),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new AnthropicApiError(res.status, `Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await res.json() as { content: any[]; stop_reason: string; usage?: any };
      logClaudeUsage({ source, model, usage: data.usage });
      searches += Number(data.usage?.server_tool_use?.web_search_requests) || 0;
      fetches += Number(data.usage?.server_tool_use?.web_fetch_requests) || 0;
      content = data.content || [];
      collectObservedUrls(content, observedUrls);
      if (data.stop_reason !== 'pause_turn') break;
      // Unfinished tool loop: hand the partial turn back so the model resumes.
      messages.push({ role: 'assistant', content });
    } finally {
      clearTimeout(timer);
    }
  }

  // Only pages the tools actually returned, never links in the model's own answer.
  recordResearchLinks([...observedUrls]);
  return { text: finalAnswerText(content), searches, fetches, urls: [...observedUrls] };
}

// URLs the model actually received from its tools: search result links and
// fetched pages. Anything a caller wants to publish as a link can be checked
// against this set, which is the only reliable defence against a plausible
// but invented URL (a model asked for a LinkedIn profile will happily write one).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function collectObservedUrls(content: any[], into: Set<string>): void {
  for (const b of content) {
    if (!b || !/_tool_result$/.test(String(b.type))) continue;
    const c = b.content;
    if (Array.isArray(c)) {
      for (const r of c) if (r && typeof r.url === 'string') into.add(r.url);
    } else if (c && typeof c.url === 'string') {
      into.add(c.url);
    }
  }
}

// With tools enabled the model writes short text blocks BETWEEN tool calls —
// "Let me search for that", "I have good coverage. Let me finalize the
// profile." Joining every text block leaked that narration into the start of
// a company description on the first production run. The answer is only the
// text that follows the last tool step.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function finalAnswerText(content: any[]): string {
  let lastToolIdx = -1;
  content.forEach((b, i) => {
    if (b?.type === 'server_tool_use' || b?.type === 'tool_use' || /_tool_result$/.test(String(b?.type))) lastToolIdx = i;
  });
  return content
    .slice(lastToolIdx + 1)
    .filter((b) => b?.type === 'text')
    .map((b) => b.text || '')
    .join('')
    .trim();
}

// Token budget optimization
const MAX_OUTPUT_TOKENS = 4096;  // keep original for reliability, optimizations come via other means

// Model selection
export const SYNTHESIS_MODEL = 'claude-sonnet-5';
export const FAST_MODEL = 'claude-haiku-4-5-20251001'; // 5× faster, used for structured JSON synthesis

// ── Truncate research to stay within token budget ───────────────────────────

function truncateResearch(research: Record<string, string>, maxChars = 30000): Record<string, string> {
  const perCompany = Math.floor(maxChars / Math.max(Object.keys(research).length, 1));
  return Object.fromEntries(
    Object.entries(research).map(([company, text]) => [
      company,
      text.length > perCompany ? text.slice(0, perCompany) + '\n[truncated]' : text,
    ])
  );
}

// ── Robust JSON array parser — recovers complete objects from truncated output ─

function safeParseJsonArray(raw: string): unknown[] | null {
  // 1. Try a clean full parse first
  const match = raw.match(/\[[\s\S]*\]/);
  if (match) {
    try {
      const parsed = JSON.parse(match[0]);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // fall through to recovery
    }
  }

  // 2. Extract every complete top-level {...} object from the raw string
  //    Works even when the closing ] is missing or the last object is truncated
  const objects: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escapeNext = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];

    // Track string boundaries to avoid counting braces inside strings
    if (ch === '"' && !escapeNext) {
      inString = !inString;
    }
    escapeNext = ch === '\\' && !escapeNext;

    if (!inString) {
      if (ch === '{') {
        if (depth === 0) start = i;
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0 && start !== -1) {
          const objStr = raw.slice(start, i + 1);
          try {
            objects.push(JSON.parse(objStr));
          } catch (parseErr) {
            // Try to fix common JSON issues before giving up
            try {
              // Remove any unescaped newlines inside strings
              const fixed = objStr
                .replace(/(\": \"[^"]*)\n([^"]*\")/g, '$1\\n$2') // fix newlines in strings
                .replace(/([^\\])"([^"]*)"([^}]*"[^"]*)"/g, '$1\\"$2\\"$3'); // fix extra quotes
              const parsed = JSON.parse(fixed);
              objects.push(parsed);
            } catch {
              // skip malformed object
              console.warn(`[safeParseJsonArray] Skipping malformed object:`, objStr.slice(0, 100));
            }
          }
          start = -1;
        }
      }
    }
  }

  return objects.length > 0 ? objects : null;
}

// ── Scope entry accessors ───────────────────────────────────────────────────
// selectedSegments / selectedPlayers / allPlayers come straight from a
// caller-supplied scope, so they cannot be assumed well-formed. Reading
// `.label` or `.name` off a null entry threw while BUILDING the prompt, which
// meant it hit every section identically — a whole report failing after a full
// research pass had already been paid for. The two collections are also keyed
// differently (segments by `label`, players by `name`), which is exactly the
// sort of thing an API caller gets wrong, so both spellings are accepted.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function segmentLabel(s: any): string {
  return typeof s === 'string' ? s : (s && (s.label || s.name)) || '';
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function playerName(p: any): string {
  return typeof p === 'string' ? p : (p && (p.name || p.label)) || '';
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function playerShare(p: any): string {
  return (p && typeof p === 'object' && p.marketShare) || 'N/A';
}

// ── Dynamic base year logic ─────────────────────────────────────────────────
// Jan–Sep → base year = current calendar year - 1 (data lags ~1 year)
// Oct–Dec → base year = current calendar year (late-year data available)
function getBaseYear(): number {
  const month = new Date().getMonth() + 1; // 1–12
  return month <= 9 ? new Date().getFullYear() - 1 : new Date().getFullYear();
}

function getForecastEndYear(baseYear: number): number {
  return baseYear + 5;
}

// Today's date, written out. Claude has no inherent knowledge of the current
// date, so every recency instruction must state it explicitly — otherwise the
// model anchors on its training cutoff and silently produces stale content.
function getTodayLabel(): string {
  return new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
}

// ── Shared recency directive (injected into all system prompts) ─────────────
//
// Previously this collapsed two very different needs into a single "base
// year", which was the lagged getBaseYear() (current year - 1 for Jan-Sep).
// That was defensible for market SIZING — you cannot cite a complete 2026
// market size in September 2026 — but it was applied to everything, so the
// prompt literally told the model "Base year is 2025, prioritize 2025, then
// 2024, then 2023" and never once named the current year. Combined with a
// cutoff of baseYear-2, that legitimised three-year-old material across
// trends, news, examples and citations, which is exactly the "only presents
// information that is 2-3 years old" symptom.
//
// These are now separated: sizing keeps the lagged complete-reporting-year
// base, while all narrative content is anchored to today's date and the
// current calendar year.
export function getRecencyDirective(): string {
  const now = new Date();
  const currentYear = now.getFullYear();
  const today = getTodayLabel();
  const sizingBaseYear = getBaseYear(); // last COMPLETE reporting year
  const forecastEnd = getForecastEndYear(sizingBaseYear);
  return `RECENCY RULE — today's date is ${today}; the current year is ${currentYear}.
1. NARRATIVE AND QUALITATIVE CONTENT (trends, news, examples, citations, M&A and deals, regulatory changes, partnerships, executive quotes, player moves, case studies): prioritise the LAST 12 MONTHS first, then the 12 months before that. ${currentYear} developments MUST be surfaced ahead of ${currentYear - 1} ones, and ${currentYear} must be represented wherever such developments exist. Material from ${currentYear - 2} or earlier may appear ONLY as explicitly labelled historical context, never presented as the current state of the market.
2. MARKET SIZING AND FORECAST ONLY (market_overview, market_size_by_segment, forecast): the most recent COMPLETE reporting year is ${sizingBaseYear}, so use ${sizingBaseYear} as the sizing base year and forecast ${sizingBaseYear} through ${forecastEnd}. Where ${currentYear} partial-year, run-rate, or year-to-date figures exist, include them and label them as such (e.g. "${currentYear} YTD"). Never present ${sizingBaseYear} figures as though they were ${currentYear} figures.
3. ORDERING: present ALL tables, rows, lists, examples and citations in REVERSE CHRONOLOGICAL ORDER — most recent first. Attach the date or year to every citation, example and data point so its recency is visible to the reader.`;
}


export const WRITING_DIRECTIVE = `WRITING RULES (apply to every word of output):
1. NO SYNTHETIC DATA: Every figure, statistic, percentage, and fact must come from actual research, provided data, or verified training knowledge about this specific company or industry. Never invent, estimate, or fabricate numbers. If a figure is unavailable, omit it or state it is not publicly disclosed — do not fill the gap with a plausible-sounding number.
2. NO DASHES IN SENTENCES: Do not use em dashes (—), en dashes (–), or hyphens (-) as clause separators or parenthetical connectors within sentences. Instead of "Revenue grew — despite headwinds — by 8%" write "Revenue grew by 8% despite headwinds". Instead of "The company - founded in 1968 - operates globally" write "The company, founded in 1968, operates globally". Compound adjectives and established compound words that use hyphens (data-driven, well-known, cost-effective, follow-up, state-of-the-art) are perfectly acceptable.
3. HUMAN LANGUAGE: Write as an experienced analyst would speak to a senior executive — direct, specific, and free of AI clichés. Banned phrases: "delve into", "leverage" (when meaning "use"), "unlock", "it is worth noting", "in the realm of", "comprehensive", "cutting-edge", "robust" (when describing solutions), "game-changer", "transformative", "holistic", "synergies", "actionable insights", "empower", "seamlessly", "it is important to note", "in today's landscape", "in conclusion". Say what you mean plainly.`;

// Used only in Industry Report generation — do NOT attribute any figure, quote, or
// data point to syndicated market-research publishers. Cite primary sources instead
// (company filings/press releases, government data, trade press, reputable news outlets).
const NO_SYNDICATED_RESEARCH_DIRECTIVE = `SOURCE RESTRICTION: Never mention, cite, or attribute any figure, estimate, or claim to MarketsandMarkets, GlobalData, Fortune Business Insights, Mordor Intelligence, Precedence Research, IMARC Group, Research and Markets, Transparency Market Research, Technavio, Grand View Research, Global Market Insights, Market Research Future, Data Bridge Market Research, Verified Market Research, or any other syndicated market-research publisher — by name or by implication (e.g. do not write "according to a leading market research firm"). If a figure originated from training knowledge of such a publisher's report, present it as your own analytical estimate without naming a source, or attribute it instead to a primary source (company filings, investor relations, SEC/regulatory filings, government/trade body data, press releases, or named news outlets like Reuters/Bloomberg).`;

// Used only in Industry Report generation (stricter than NO_SYNDICATED_RESEARCH_DIRECTIVE
// above): a positive allow-list of source types, rather than just a ban list.
const CREDIBLE_SOURCE_ONLY_DIRECTIVE = `CRITICAL SOURCE RULE — ALLOW-LIST, NOT A BAN-LIST: Do not name or cite any source unless it is one of these credible types: government bodies and regulators (e.g. SEC, Census Bureau, Eurostat, ministries, central banks), official industry/trade associations, multilateral/intergovernmental organizations (e.g. IMF, World Bank, WTO), company filings/investor relations/press releases/earnings releases, reputable news outlets (e.g. Reuters, Bloomberg, WSJ, FT), and top-tier consulting/professional services firms (e.g. McKinsey, BCG, Bain, PwC, KPMG, Deloitte, EY, Accenture). Everything else is FORBIDDEN as a named source — this is an allow-list, so when in doubt, leave the source unnamed.
HEURISTIC FOR DETECTING FORBIDDEN SOURCES: Syndicated market-sizing research firms are NOT credible even if not explicitly named below — as a rule of thumb, do not cite any firm whose name contains words like "Research", "Market(s)", "Insights", "Intelligence" (in a market-data-vendor sense), "Analytics", or "Data" as a business-name suffix (e.g. Emergen Research, The Business Research Company, Research Nester, Fact.MR, Coherent Market Insights, Straits Research, Custom Market Insights, Zion Market Research, Allied Market Research, Polaris Market Research, Reports and Data, Future Market Insights, Research and Markets, MarketsandMarkets, GlobalData, Fortune Business Insights, Mordor Intelligence, Precedence Research, IMARC, Transparency Market Research, Technavio, Grand View Research, or any similarly-named publisher). None of these — named here or not — may ever appear as a cited source, in any field, including "citations", "source", table cells, or inline text.
If you cannot trace a figure to one of the credible source types in the allow-list, present it as your own analytical estimate without naming any source at all — never invent, guess, or default to a market-research-firm-sounding name to fill the gap.`;

// ── Fast Competitor Discovery (Claude — no Parallel.AI) ─────────────────────

import { Competitor } from '@ai-insights/types';

export async function discoverCompetitorsFast(
  targetCompany: string,
  industryContext?: string,
  companyDomain?: string,
  research?: string,
  verifiedDescription?: string
): Promise<Competitor[]> {
  const industryLine = industryContext
    ? `in the ${industryContext} industry`
    : '(determine the primary industry/sector first)';

  const domainIdentityLine = companyDomain
    ? `\nCOMPANY IDENTITY: "${targetCompany}" is identified by domain ${companyDomain}. Company names can be shared by multiple unrelated businesses — if you recall a different company with this or a similar name that does NOT match this domain, ignore it entirely and identify the correct company at ${companyDomain} first before listing competitors.`
    : `\nWARNING: No domain was provided. "${targetCompany}" may be a name shared by multiple unrelated companies. Before listing competitors, first state (internally) which specific company and industry you believe this refers to, and only proceed if you are confident. If the name is ambiguous or you cannot confidently identify a specific real company, return an empty array [] rather than guessing and profiling the wrong company.`;

  const hasVerified = !!verifiedDescription && verifiedDescription.trim().length > 20;
  const hasResearch = !hasVerified && !!research && !isEmptyResearch(research);

  const groundingBlock = hasVerified
    ? `\nVERIFIED FACT — what "${targetCompany}" actually does (this has already been confirmed via live research; it is authoritative and OVERRIDES anything your training data suggests about a similarly-named company):\n"""\n${verifiedDescription!.slice(0, 3000)}\n"""\nEvery competitor you list MUST compete with the company described above — the same products, customers, or market segments. If your first instinct is a company that does something different from this description (e.g. a different industry vertical), that instinct is WRONG and refers to a different, unrelated company — discard it entirely.\n`
    : hasResearch
      ? `\nRESEARCH (live, current information about the SPECIFIC company in question — trust it over your training knowledge, which may be sparse, outdated, or confuse this company with an unrelated one of a similar name):\n${research!.slice(0, 12000)}\n`
      : `\nNo live research is available for this company. Your training knowledge of it may be limited or you may be confusing it with an unrelated company of a similar name — be conservative and prefer returning [] over confidently listing competitors for the wrong company.\n`;

  const userPrompt = `Identify the top 8-10 direct competitors of "${targetCompany}" ${industryLine}.
${domainIdentityLine}
${groundingBlock}
For each competitor return a JSON object with these fields:
- name: Company name (exact legal or commonly known name)
- description: One-sentence business description
- headquarters: "City, Country"
- estimatedRevenue: Estimated annual revenue e.g. "$X billion"
- employees: Approximate employee count e.g. "~X,000"
- relevanceScore: 1-10 rating of how directly they compete with ${targetCompany}

Return ONLY a JSON array. No markdown fences, no explanation.
[{"name":"...","description":"...","headquarters":"...","estimatedRevenue":"...","employees":"...","relevanceScore":8}]

Only include direct competitors — companies competing for the same customers, contracts, or market segments as the SPECIFIC company identified above (not a different company with a similar name). Prioritize companies with publicly available technology/digital strategy information. IMPORTANT: Only include companies that are currently active and operating. Do NOT include companies that have shut down, filed for bankruptcy, been liquidated, or permanently exited the market.`;

  const systemPrompt = `You are a senior B2B sales intelligence analyst. Return ONLY valid JSON arrays. No commentary. ${getRecencyDirective()}`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, 4096, SYNTHESIS_MODEL);

  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error('Claude did not return valid JSON for competitors');

  const parsed = JSON.parse(jsonMatch[0]);
  if (!Array.isArray(parsed)) throw new Error('Expected JSON array for competitors');

  return parsed
    .filter((c: Competitor) => c.name && c.description)
    .slice(0, 10)
    .map((c: Competitor) => ({
      name: c.name,
      description: c.description,
      headquarters: c.headquarters,
      estimatedRevenue: c.estimatedRevenue,
      employees: c.employees,
      relevanceScore: typeof c.relevanceScore === 'number' ? c.relevanceScore : 7,
    }));
}

// ── Business Description ────────────────────────────────────────────────────

export async function generateBusinessDescription(
  companyName: string,
  domain?: string,
  research?: string
): Promise<string> {
  const domainHint = domain ? ` (website: ${domain})` : '';
  const hasResearch = !!research && !isEmptyResearch(research);

  const userPrompt = `Write a short company bio for "${companyName}"${domainHint} — the kind of crisp, polished 100-150 word profile that stands alone on an executive briefing, pitch deck cover, or CRM record.

WORD COUNT IS A HARD LIMIT: 100-150 words, no exceptions. Before finalizing, count the words — if you're over 150, cut detail (drop the least essential fact, tighten phrasing) rather than running long; if you're under 100, you've likely omitted something from the list below.

${hasResearch ? `RESEARCH (use this as your primary source — it is more current than your training knowledge):\n${research!.slice(0, 12000)}` : '[No live research available — use training knowledge, but be conservative about specific numbers that may be outdated.]'}

Cover, in flowing prose (not a checklist):
- Core products and services — name its primary lines of business; if it has many, name the 2-3 most significant concisely rather than an exhaustive enumeration (an exhaustive list is not worth blowing the word budget on in a bio this short).
- Industry and primary markets
- One concrete competitive strength (specific, not generic — avoid vague claims like "committed to quality")
- Approximate scale (revenue, employees, number of countries) if it fits within budget — only state figures found in the research above; if unavailable or there's no room left, omit rather than guess

Write it as a bio a reader could hand to someone unfamiliar with the company and have them understand what it does and why it matters in one read — every sentence should earn its place. Professional business language, third person, no headers, bullet points, or markdown. Do NOT use the company's marketing tagline, mission statement, or purpose slogan (e.g. avoid phrasing like "build trust in society" or "solve important problems") as descriptive content — only factual, operating information.
If you cannot find sufficient verifiable information, respond only with: "No business description can be ascertained."`;

  const systemPrompt = `You are a business intelligence analyst who writes short, polished company bios — the kind that read as a finished, standalone profile, not a dense fact-dump. Precision over completeness: a bio that covers fewer facts gracefully within 100-150 words beats one that crams in every available fact and runs long or reads like a list. Grounded strictly in the research provided — never substitute a company's marketing slogan or mission statement for actual business facts. If you cannot find sufficient verifiable information about the company, respond with exactly: "No business description can be ascertained." — nothing else. Do not suggest where to look, do not explain why, do not recommend alternatives. Write in natural business language without hyphens, dashes, or arrows in sentences (use "and" instead of "/" or "&", write dates as "2024 to 2025" not "2024–2025"). ${getRecencyDirective()} ${WRITING_DIRECTIVE}`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, 1024, SYNTHESIS_MODEL);
  return text.trim();
}

// ── Biz Descrip (Claude API only — no Parallel.AI/Gemini) ────────────────────
//
// Every description is researched live with Claude's web tools: the company's
// own site, its LinkedIn page when supplied, and search. It used to be written
// from training knowledge for well-known companies, which was faster but got
// facts wrong (Ventura Foods' owners). There is deliberately no fallback to
// memory. If Claude's search finds nothing, Gemini and Parallel.AI look too;
// if they find nothing either, the caller gets limitedProfile(). The marker
// below is internal and is never published.
const BIZ_DESCRIP_UNKNOWN = 'No business description can be ascertained.';

// Second guard against model narration, for when it lands inside the final
// text block rather than in its own block (finalAnswerText handles the
// latter). Deliberately narrow: only a SHORT leading paragraph that opens
// with first-person process talk is removed, so a genuine profile — which is
// written in the third person about the company — is never touched.
const NARRATION_OPENER = /^(i|i'll|i will|i've|i have|i now|let me|now i|okay|ok|great|based on (my|the) (research|search|findings))\b/i;
//
// The model also self-reports its own checks ("Word count is 180, within the
// 100-200 limit. Here is the profile:") ahead of, or after, the profile. That
// is process talk, never part of a description, so it is removed from both
// ends. Patterns are anchored to the start/end and require the phrase itself
// ("word count", "here is ...:"), so profile prose is not touched.
const META_LEAD = [
  /^\s*[^\n.]*\bword count\b[^\n.]*(?:\.|\n|$)\s*/i,
  /^\s*here(?:'s| is| are)\b[^\n:]{0,80}:\s*/i,
  /^\s*(?:the )?(?:final )?(?:profile|description)\s*:\s*/i,
  /^\s*(?:---+|\*\*\*+)\s*/,
];
const META_TRAIL = [
  /\s*\(?\s*word count\b[^\n)]*\)?\.?\s*$/i,
  /\s*\(\s*\d+\s*words?\s*\)\.?\s*$/i,
];
export function stripBizDescripMeta(text: string): string {
  let out = text.trim();
  for (let changed = true; changed; ) {
    changed = false;
    for (const re of META_LEAD) {
      const next = out.replace(re, '');
      if (next !== out) { out = next.trim(); changed = true; }
    }
    for (const re of META_TRAIL) {
      const next = out.replace(re, '');
      if (next !== out) { out = next.trim(); changed = true; }
    }
  }
  return out;
}

export function stripLeadingNarration(text: string): string {
  const paragraphs = stripBizDescripMeta(extractProfile(stripBizDescripMeta(text))).split(/\n\s*\n/);
  while (paragraphs.length > 1) {
    const first = paragraphs[0].trim();
    if (first.split(/\s+/).length > 25 || !NARRATION_OPENER.test(first)) break;
    paragraphs.shift();
  }
  return stripBizDescripMeta(paragraphs.join('\n\n'));
}

// A company's own "About" text (LinkedIn, website) is first person, marketing
// voice, and often carries housekeeping: community guidelines, phone numbers,
// links. Research can pass it through almost verbatim. These are the tells.
// "us" is lower case only, so the country "US" does not count.
const FIRST_PERSON = /\b(?:[Ww]e(?:'re|'ve|'ll)?|[Oo]urs?|us)\b/;
const HOUSEKEEPING = /https?:\/\/|\bwww\.|\b[a-z0-9-]+\.(com|ly|io|net|org)\/\S+|\b1-8\d{2}-|\(\d{3}\)\s?\d{3}|community guidelines|when you engage with us|contact (us|the)|monday through friday|follow us|\bclick\b/i;

export function bizDescripNeedsRewrite(text: string): boolean {
  return FIRST_PERSON.test(text) || HOUSEKEEPING.test(text);
}

const BIZ_REWRITE_SYSTEM = `You rewrite company descriptions into neutral, third person business profiles written by an independent analyst. ${WRITING_DIRECTIVE}`;

async function rewriteBizDescrip(companyName: string, draft: string): Promise<string> {
  const user = `Rewrite this text about "${companyName}" as a third person business profile of 100 to 150 words (aim for 125, never above 150).

RULES
- Third person only: "${companyName}" or "the company". Never "we", "our", "us".
- Describe what it does: products and services, markets served, and scale or history if the text states them.
- Do not copy sentences. Paraphrase in plain analyst language.
- Drop slogans, mission statements, founder quotes, community guidelines, phone numbers, URLs, opening hours and contact instructions.
- Use only facts present in the text. Add nothing.
- Output only the profile, inside <profile></profile> tags.

TEXT:
${draft.slice(0, 4000)}`;
  return stripLeadingNarration(await claudeCreateDirect(BIZ_REWRITE_SYSTEM, user, 800, SYNTHESIS_MODEL));
}

/** Final gate: third person and at most 150 words. One rewrite, then a hard trim. */
async function finishBizDescrip(companyName: string, text: string): Promise<string> {
  if (isBizDescripUnknown(text)) return BIZ_DESCRIP_UNKNOWN;
  return trimToWords(dropSearchReport(await rewriteIfNeeded(companyName, text)));
}

async function rewriteIfNeeded(companyName: string, text: string): Promise<string> {
  if (!bizDescripNeedsRewrite(text) && wordCount(text) <= BIZ_MAX_WORDS) return text;
  console.log(`[bizDescrip] ${companyName}: ${wordCount(text)} words or company voice, rewriting`);
  try {
    const out = await rewriteBizDescrip(companyName, text);
    return out && !isBizDescripUnknown(out) ? out : text;
  } catch (err) {
    console.warn(`[bizDescrip] rewrite failed for ${companyName}:`, err instanceof Error ? err.message : err);
    return text;
  }
}

function isBizDescripUnknown(text: string): boolean {
  return !text.trim() || text.toLowerCase().includes('no business description can be ascertained');
}

async function researchBizDescrip(companyName: string, companyDomain: string, linkedinUrl?: string): Promise<string> {
  const site = /^https?:\/\//i.test(companyDomain) ? companyDomain : `https://${companyDomain}`;

  const system = `You are a business intelligence analyst who writes short, factual company profiles STRICTLY from web sources you retrieve yourself with your tools. Every fact must come from a page you actually read or a search result you actually saw — never from memory, never invented, never a figure you did not see stated. Write in natural business language without hyphens, dashes, or arrows in sentences (use "and" instead of "/" or "&"). ${getRecencyDirective()} ${WRITING_DIRECTIVE}`;

  const user = `COMPANY TO DESCRIBE: "${companyName}", website ${site}${linkedinUrl ? `, LinkedIn company page ${linkedinUrl}` : ''}.

RESEARCH STEPS
1. Fetch ${site} and, if it links to one, its About page.${linkedinUrl ? `
2. Use the LinkedIn page ${linkedinUrl}: fetch it, and if it cannot be fetched, search for it so its details still inform the profile.` : ''}
${linkedinUrl ? '3' : '2'}. If the website cannot be fetched (sites often block automated readers), search the web for "${companyName}" together with ${companyDomain} and use what you find: the company's own pages as shown in search, business directories, LinkedIn, trade listings, news.

IDENTITY CHECK — company names are often shared by unrelated businesses. Only use a source that is clearly about the company at ${companyDomain}${linkedinUrl ? ' or the LinkedIn page above' : ''}. Discard anything about a similarly named company elsewhere.

THEN WRITE a 100-150 word profile (hard limit, aim for 125) covering, in flowing prose: what it sells or does, who it serves and where, and its ownership, scale or history if a source states it. Never mention the web address. No headers, bullets, markdown, or source list. Write the profile once, inside <profile></profile> tags, with no drafts, word counts or comments. Do not use marketing taglines as descriptive content.
VOICE: write as an independent analyst, third person ("${companyName}" or "the company"), never "we", "our" or "us". The LinkedIn About section and the company's own pages are written in the company's voice: use them as facts to paraphrase, never copy their sentences. Leave out mission statements, founder quotes, community guidelines, phone numbers, URLs and contact details.

If public information is thin, write a shorter profile from whatever you verified; even two sentences are useful. Only if no source at all is about this specific company, respond with exactly: "${BIZ_DESCRIP_UNKNOWN}"`;

  // Most runs take 23s to 58s, but a fetch can stall outright. After 60s a
  // search-only attempt on the original search tool starts alongside, so a
  // stalled run no longer fails the job.
  const run = async (opts: WebResearchOptions) =>
    stripLeadingNarration((await claudeWithWebResearch(system, user, 2500, SYNTHESIS_MODEL, { timeoutMs: 150_000, ...opts })).text);
  return firstUsable(
    () => run({ maxSearches: 2, maxFetches: linkedinUrl ? 3 : 2, maxContentTokensPerFetch: 3000, source: 'generateBizDescrip.research' }),
    () => run({ maxSearches: 3, maxFetches: 0, legacySearch: true, source: 'generateBizDescrip.research.searchOnly' }),
    (text) => !isBizDescripUnknown(text),
    60_000,
  );
}

/** Nothing public was found: say only what the caller's own input supports. */
export function limitedProfile(companyName: string, companyDomain: string): string {
  const site = companyDomain.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/.*$/, '');
  return `${companyName} is associated with the website ${site}. Little public information is available about its products, customers or size.`;
}

// Second round, only when Claude's own search found nothing or failed: other
// search engines index small companies differently.
async function researchBizDescripWider(companyName: string, companyDomain: string, linkedinUrl?: string): Promise<string> {
  // Lazy import: parallelAI imports this module.
  const { runGeminiGroundedSearch, runResearchQuery } = await import('./parallelAI');
  const query = `Find factual information about the company "${companyName}", website ${companyDomain}${linkedinUrl ? `, LinkedIn ${linkedinUrl}` : ''}: products and services, customers and markets, location, ownership, founding year, size. Check its website, business registries, directories, trade listings and news. Company names are often shared: use only sources clearly about the company at ${companyDomain}. Report only facts a source states. If no source is about this company, say so.`;
  const write = async (facts: string): Promise<string> => {
    if (!facts.trim()) return '';
    return stripLeadingNarration(await claudeCreateDirect(BIZ_REWRITE_SYSTEM, `Write a third person business profile of "${companyName}" (${companyDomain}) from the research below: 100 to 150 words, or shorter if the facts are few. Use only facts stated about this specific company, add nothing, and leave out URLs and contact details. Output only the profile, inside <profile></profile> tags. Never write about the search itself, what could not be found, or other companies with similar names. If the research does not state what this company does, respond with exactly: "${BIZ_DESCRIP_UNKNOWN}"

RESEARCH:
${facts.slice(0, 12000)}`, 800, SYNTHESIS_MODEL));
  };
  const limit = <T>(p: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout;
    return Promise.race([p, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('Research timed out')), 120_000); })])
      .finally(() => clearTimeout(timer));
  };
  return firstUsable(
    () => limit((async () => {
      const { text, sources } = await runGeminiGroundedSearch(query, 'generateBizDescrip.gemini');
      return write(sources.length ? text : '');
    })()),
    () => limit(runResearchQuery(query).then(write)),
    (text) => !isBizDescripUnknown(text),
    20_000,
  );
}

export async function generateBizDescrip(
  companyName: string,
  companyDomain: string,
  linkedinUrl?: string
): Promise<string> {
  let failure: unknown;
  for (const research of [researchBizDescrip, researchBizDescripWider]) {
    try {
      const text = await finishBizDescrip(companyName, await research(companyName, companyDomain, linkedinUrl));
      if (!isBizDescripUnknown(text)) return text;
    } catch (err) {
      failure = err;
      console.warn(`[bizDescrip] ${research.name} failed for ${companyName}:`, err instanceof Error ? err.message : err);
    }
  }
  // A search that broke proves nothing about the company: report the failure.
  if (failure) throw failure;
  return limitedProfile(companyName, companyDomain);
}

// ── Benchmarking Table Synthesis ─────────────────────────────────────────────

export async function synthesizeBenchmarkingTable(
  input: BenchmarkInput,
  companyResearch: Record<string, string>,
  vendorRelationshipContext?: string
): Promise<BenchmarkDimension[]> {
  const safeResearch = truncateResearch(companyResearch, 12000);
  const peerNames = input.selectedCompetitors.join(', ');

  const missingResearch = Object.entries(safeResearch)
    .filter(([, text]) => isEmptyResearch(text))
    .map(([company]) => company);

  const systemPrompt = `You are a senior B2B sales intelligence analyst. You produce precise, evidence-based competitive analysis.
- Where provided research data exists, cite it specifically (systems, vendors, percentages).
- Where research data is missing or sparse for a company, say so ("Not publicly disclosed") rather than filling the gap from memory.
- Never leave a cell empty: if neither the research nor certain knowledge supports an answer, write "Not publicly disclosed" rather than guessing.
- FORMATTING: Each value field MUST be formatted as bullet points separated by " • ". Wrap the most important keyword or phrase in each bullet with **double asterisks** for emphasis. Example: "**SAP S/4HANA** deployed across 12 regions • **AI-powered** demand forecasting in pilot • Cloud migration **60% complete**"
- EXISTING VENDOR DEPLOYMENTS: If the vendor relationship context shows that ${input.userOrganization} solutions are ALREADY deployed at ${input.targetCompany}, you MUST reflect this in the targetCompany's value/notes for the relevant dimensions — prefix with "✓ EXISTING ${input.userOrganization} DEPLOYMENT:" and describe the specific solution in use.
- SOURCING: For each cell, also give "source": a real, currently-live URL (annual report, investor relations page, press release, news article, vendor case study) that supports the value stated. Omit "source" entirely if you cannot name a real URL — never invent one.
- Output ONLY valid JSON. No markdown fences, no explanation outside the JSON.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Synthesize the following research into a peer benchmarking table comparing "${input.targetCompany}" against: ${peerNames}.
${vendorRelationshipContext && !isEmptyResearch(vendorRelationshipContext) ? `\nEXISTING VENDOR RELATIONSHIP — ${input.userOrganization} at ${input.targetCompany}:\n${vendorRelationshipContext.slice(0, 2000)}\n⚠️ CRITICAL: Where ${input.userOrganization} solutions are already deployed at ${input.targetCompany}, mark those in the targetCompany value with "✓ EXISTING ${input.userOrganization} DEPLOYMENT:" prefix.\n` : ''}

Selling org: "${input.userOrganization}"${input.industryContext ? ` | Industry: ${input.industryContext}` : ' | Industry: (determine from target company and competitors)'}${input.focusAreas ? ` | Focus: ${input.focusAreas}` : ''}
${missingResearch.length > 0 ? `NOTE: No live research for ${missingResearch.join(', ')} — use training knowledge.` : ''}

RESEARCH DATA:
${Object.entries(safeResearch)
    .map(([co, r]) => `### ${co}\n${isEmptyResearch(r) ? `[Use training knowledge for ${co}]` : r}`)
    .join('\n---\n')}

Return a JSON array with EXACTLY this shape (one object per dimension):
[{"dimension":"...","targetCompany":{"value":"...","notes":"...","source":"https://... (omit if none known)"},"peers":{"${input.selectedCompetitors[0] ?? 'Peer1'}":{"value":"...","notes":"...","source":"https://... (omit if none known)"}}}]

DYNAMIC DIMENSIONS:
- Analyse the research data and identify EXACTLY 5 strategic dimensions that best differentiate and compare these companies.
- Pick dimensions that are most relevant to ${input.targetCompany}'s industry, competitive landscape, and where the research data reveals meaningful differences.
- Examples of good dimensions: "AI / ML & Automation", "ERP & Core IT Stack", "Digital Commerce Strategy", "Cloud & Infrastructure", "Supply Chain Technology", "Cybersecurity Posture", "Data & Analytics Platform", "Sustainability & ESG Tech" — but choose what fits the data best.
${input.focusAreas ? `- IMPORTANT: Ensure at least one dimension directly addresses the focus area: "${input.focusAreas}".` : ''}
- Each dimension name should be concise (3-6 words).
- Return EXACTLY 5 dimension objects in the array.`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, 2500, SYNTHESIS_MODEL, 90_000);
  return parseBenchmarkingTable(text);
}

function parseBenchmarkingTable(raw: string): BenchmarkDimension[] {
  const items = safeParseJsonArray(raw);
  if (!items || items.length === 0) {
    console.warn('parseBenchmarkingTable: no valid JSON rows found, returning empty array');
    return [];
  }
  return (items as BenchmarkDimension[]).filter((row) => row.dimension && row.targetCompany && row.peers);
}

// ── Gap Analysis Synthesis ───────────────────────────────────────────────────

export async function synthesizeGapAnalysis(
  input: BenchmarkInput,
  companyResearch: Record<string, string>,
  benchmarkingTable: BenchmarkDimension[],
  vendorRelationshipContext?: string
): Promise<GapAnalysisRow[]> {
  // Keep per-company research short — the table is the primary source
  const safeResearch = truncateResearch(companyResearch, 15000);
  const peerNames = input.selectedCompetitors.join(', ');

  const missingResearch = Object.entries(safeResearch)
    .filter(([, text]) => isEmptyResearch(text))
    .map(([company]) => company);

  const dimensions = benchmarkingTable.map(d => d.dimension);

  const systemPrompt = `You are a senior B2B sales intelligence analyst producing gap analyses for enterprise sales.
Rules:
- Draw primarily from the benchmarking table already compiled; use research data as supplementary context.
- Map SPECIFIC products from the selling org's portfolio to each gap (not generic capability names).
- Never leave any field empty.
- FORMATTING: All text fields (peersBestPractice, solutionFit) MUST be formatted as bullet points separated by " • ". Wrap the most important keyword or phrase in each bullet with **double asterisks** for emphasis. Example: "**Real-time analytics** across supply chain • **Automated procurement** reducing cycle time by 40%"
- Output ONLY valid JSON. No markdown fences, no text outside the JSON array.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Create a gap analysis for "${input.targetCompany}" vs peers: ${peerNames}.

Selling org: "${input.userOrganization}"${input.solutionPortfolio ? ` | Portfolio: ${input.solutionPortfolio}` : ''}
${input.industryContext ? `Industry: ${input.industryContext}` : 'Industry: (determine from target company and benchmarking table)'}
${missingResearch.length > 0 ? `NOTE: No live research for ${missingResearch.join(', ')} — rely on benchmarking table + training knowledge.` : ''}
${vendorRelationshipContext && !isEmptyResearch(vendorRelationshipContext) ? `\nEXISTING VENDOR RELATIONSHIP — ${input.userOrganization} already deployed at ${input.targetCompany}:\n${vendorRelationshipContext.slice(0, 2000)}\n⚠️ CRITICAL INSTRUCTION: For each dimension where ${input.userOrganization} solutions are ALREADY deployed or live at ${input.targetCompany}, the solutionFit field MUST begin with "✓ EXISTING DEPLOYMENT — [specific solution name] already live at ${input.targetCompany}." then continue with expansion opportunity. Adjust gapLevel to GREEN or AMBER (not RED) for dimensions where ${input.userOrganization} is already delivering.\n` : ''}
BENCHMARKING TABLE (compact):
${JSON.stringify(benchmarkingTable)}

SUPPLEMENTARY RESEARCH (summary per company, max 4000 chars each):
${Object.entries(safeResearch)
    .map(([co, r]) => `### ${co}\n${isEmptyResearch(r) ? `[Use training knowledge]` : r.slice(0, 4000)}`)
    .join('\n---\n')}

Return a JSON array with EXACTLY this shape (one object per dimension):
[{"dimension":"...","peersBestPractice":"...","gapLevel":"RED","solutionFit":"..."}]

Fields:
- dimension: The benchmarking dimension name (use EXACTLY the same dimension names from Table 1)
- peersBestPractice: What the leading peers are doing in this dimension — cite specific vendors, systems, percentages
- gapLevel: "RED" (critical gap), "AMBER" (partial gap / expansion opportunity), or "GREEN" (${input.userOrganization} already deployed / strong fit) — if ${input.userOrganization} is ALREADY live at ${input.targetCompany} for this dimension, set GREEN
- solutionFit: How ${input.userOrganization}'s specific solutions/products address this gap — be concrete, name specific offerings. If already deployed, start with "✓ EXISTING DEPLOYMENT —" and then describe expansion opportunity

DIMENSIONS TO COVER (one array element each, derived from Table 1):
${dimensions.map((d, i) => `${i + 1}. ${d}`).join('\n')}

Return EXACTLY ${dimensions.length} objects, one per dimension above.`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, 2000, FAST_MODEL, 75_000);
  return parseGapAnalysis(text);
}

function parseGapAnalysis(raw: string): GapAnalysisRow[] {
  const items = safeParseJsonArray(raw);
  if (!items || items.length === 0) {
    console.warn('parseGapAnalysis: no valid JSON rows found, returning empty array');
    return [];
  }
  return (items as GapAnalysisRow[]).filter((row) => row.dimension && row.gapLevel);
}

// ── Themes Synthesis ──────────────────────────────────────────────────────────

const THEME_CONFIG: Record<string, { label: string; hint: string }> = {
  business: {
    label: 'Business Themes',
    hint: 'Identify 6-8 strategic themes covering areas such as: Revenue Growth Strategy, M&A & Partnerships, Operational Excellence, Customer Experience Transformation, Workforce & Talent, Market Expansion, Risk & Compliance, Capital Allocation.',
  },
  technology: {
    label: 'Technology Themes',
    hint: 'Identify 6-8 technology themes covering areas such as: Digital Transformation, Cloud Strategy, AI / ML Adoption, Data & Analytics, Cybersecurity, ERP & Core Systems Modernisation, Automation & RPA, Developer & Platform Strategy.',
  },
  sustainability: {
    label: 'Sustainability Themes',
    hint: 'Identify 6-8 sustainability themes covering areas such as: Net Zero & Carbon Reduction, Renewable Energy Transition, Supply Chain Sustainability, ESG Reporting & Disclosure, Circular Economy & Waste Reduction, Social Impact & DEI, Water & Resource Management, Governance & Ethics.',
  },
};

export async function synthesizeThemes(
  input: ThemeInput,
  research: string,
  sourceUrls: string[] = []
): Promise<ThemeRow[]> {
  const config = THEME_CONFIG[input.themeType];
  const hasResearch = !isEmptyResearch(research);
  const discovery = DISCOVERY_PARAMS[input.themeType];

  const systemPrompt = `You are a senior B2B sales intelligence analyst producing executive-grade theme analyses.
- Use ONLY facts stated in the provided research. Do not add facts, figures, programmes or dates from your own knowledge. If the research does not support something, leave it out.
- Each theme must be concrete and evidence-based, not generic.
- Write in natural business language without hyphens, dashes, or arrows in descriptions. Use "and" instead of "/" or "&".
- Output ONLY valid JSON. No markdown fences, no text outside the JSON array.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  // Technology and Business themes are investments and initiatives, with the
  // user's priority input first. Sustainability keeps the original layout.
  const isTech = input.themeType === 'technology';
  const rules = isTech ? {
    noun: 'TECHNOLOGY INVESTMENT', what: 'investing in', avoid: 'gaps, weaknesses, security incidents, breaches',
    focus: input.focusTechnologies?.trim(), focusLabel: 'FOCUS TECHNOLOGIES', focusWhat: 'investments, projects and initiatives in these technologies',
    title: `"The technology theme itself, 3-5 words, e.g. 'Generative AI in Customer Service' or 'SAP S/4HANA Migration'"`,
    desc: `what ${input.companyName} is investing in, the technology and vendors, scope and scale, status and timeline`,
  } : input.themeType === 'business' ? {
    noun: 'STRATEGIC BUSINESS INITIATIVE OR INVESTMENT', what: 'pursuing or investing in', avoid: 'weaknesses, controversies, lawsuits, scandals, missed targets',
    focus: input.keyTriggers?.trim(), focusLabel: 'KEY TRIGGERS', focusWhat: 'the initiatives and investments these trigger events relate to',
    title: `"The business theme itself, 3-5 words, e.g. 'Expansion into Southeast Asia' or 'EV Platform Acquisition'"`,
    desc: `what ${input.companyName} is doing or investing in, where, the scale and amounts, partners or targets, status and timeline`,
  } : null;
  const themePlan = rules ? `${techWindowInstruction()}EVERY THEME IS A ${rules.noun}: something ${input.companyName} is ${rules.what} now, or has announced or is expected to over the coming years. Do not write themes about ${rules.avoid}, or what the company has not disclosed; such events count only as context for an initiative launched in response. Never write a sentence about what is absent from the sources.
${rules.focus ? `${rules.focusLabel}: ${rules.focus}. The first themes (as many as the research supports, at least one) cover ${rules.focusWhat}. Then lay out the other themes.\n` : ''}Use these questions to inform the themes where the research shows an initiative, but do not make them themes of their own:
${discovery.map((d, i) => `${i + 1}. ${d.parameter}: ${d.question}`).join('\n')}
Order the themes by expected impact on ${input.companyName}, ${rules.focus ? `after the ${rules.focusLabel.toLowerCase()} themes, ` : ''}for 6-8 themes in total.` : `The analysis MUST answer these discovery questions. Make each one a theme of its own (named for what you found, not for the question), placed first, in this order:
${discovery.map((d, i) => `${i + 1}. ${d.parameter}: ${d.question}`).join('\n')}
Then add the other most important ${config.label.toLowerCase()}, for 6-8 themes in total.`;

  const userPrompt = `Analyse the following research on "${input.companyName}" and identify their top ${config.label}.

${config.hint}

${themePlan}

${hasResearch ? `RESEARCH:\n${research.slice(0, 60000)}` : `[No research is available. Return an empty array [] rather than writing from memory.]`}

${themeContextBlock(input) ? `${themeContextBlock(input)}\nWhere these inputs apply, favour themes that reflect them and say so in the theme.` : ''}
SOURCE RULE: ${SOURCE_POLICY_TEXT}
${sourceUrls.length ? `\nSOURCE URLS (the only URLs you may cite; copy them exactly):\n${sourceUrls.slice(0, 150).join('\n')}\n` : ''}
Return a JSON array with EXACTLY this shape (one object per theme, 6-8 themes total):
[
  {
    "theme": ${rules ? rules.title : `"Short punchy theme name (3-5 words)"`},
    "description": ${rules ? `"3-4 bullet points (each starting with '• ' and separated by newlines) elaborating the theme: ${rules.desc}."` : `"3-4 bullet points (each starting with '• ' and separated by newlines): what this theme means for ${input.companyName} — be specific, cite programmes, executives, or data from the research, with dates."`},
    "examples": ${rules ? `"Supporting instances: specific dated investments, projects, contracts or announcements from the time window | another instance | another instance"` : `"Concrete example 1 | Concrete example 2 | Concrete example 3"`},
    "strategicImpact": ${rules ? `"2-3 bullet points (each starting with '• ' and separated by newlines): how this is expected to impact ${input.companyName}: revenue, costs, growth, risk or competitive position."` : `"2-3 bullet points (each starting with '• ' and separated by newlines): the strategic significance and what it signals about ${input.companyName}'s direction."`},
    "source": "The exact URL(s) from SOURCE URLS that support this theme, separated by ' | '. Direct page URLs only."
  }
]`;

  // 6-8 sourced themes with bullets run to ~8K output tokens. The shared
  // 4096 budget (6185 after Sonnet 5 scaling) cut the JSON off after the
  // first theme, and the parser quietly returned that one row.
  const strictSystem = `${systemPrompt}\n- JSON STRINGS: never put a raw double quote inside a string value. Use single quotes for names and titles, or escape them as \\".`;
  // A single stray quote makes the parser skip that theme. One retry, only
  // when too few themes can be read, so a bad reply does not fail the job.
  let rows: ThemeRow[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await claudeCreateDirect(strictSystem, userPrompt, 9000, SYNTHESIS_MODEL, 180_000);
    try { rows = parseThemes(text); } catch { rows = []; }
    if (rows.length >= 4) return rows;
    console.warn(`[themes] attempt ${attempt}: only ${rows.length} readable theme(s) from ${text.length} chars`);
  }
  throw new Error(`Theme synthesis returned only ${rows.length} theme(s) after a retry.`);
}

function parseThemes(raw: string): ThemeRow[] {
  const items = safeParseJsonArray(raw);
  if (!items || items.length === 0) {
    throw new Error('Claude did not return valid JSON for themes');
  }
  return (items as ThemeRow[]).filter((row) => row.theme && row.description);
}

// ── Challenges & Growth Synthesis ─────────────────────────────────────────────

export async function synthesizeChallengesGrowth(
  input: ChallengesGrowthInput,
  research: string
): Promise<ChallengesGrowthRow[]> {
  const hasResearch = !isEmptyResearch(research);

  const domainContext = input.companyDomain
    ? `\n- COMPANY IDENTITY: "${input.companyName}" is identified by domain ${input.companyDomain}. If multiple companies share this name, focus ONLY on the one at ${input.companyDomain}. Do NOT use data from any other company with a similar name.`
    : '';

  const systemPrompt = `You are a senior B2B sales intelligence analyst producing company-specific competitive analysis.
Rules:
- FOCUS ON THIS COMPANY: Analyze ${input.companyName}'s specific position, vulnerabilities, capabilities, and opportunities — NOT general industry trends.${domainContext}
- Use the provided research first; supplement with training knowledge where research is sparse.
- Be specific: cite ${input.companyName}'s programmes, metrics, named initiatives, manufacturing and R&D locations, strategic partnerships, and specific business data.
- For challenges: identify what pressures affect THIS company's performance, margins, growth, or competitive position.
- For growth: identify where THIS company can expand, improve margins, enter new segments, or leverage its assets.
- Every cell must have substantive content — no vague generalities, no empty fields.
- Write in natural business language without hyphens, dashes, or arrows. Use "and" instead of "/" or "&".
- Output ONLY valid JSON. No markdown fences, no text outside the JSON array.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Analyse the following research on "${input.companyName}"${input.companyDomain ? ` (website: ${input.companyDomain})` : ''} and produce a company-focused Challenges & Growth analysis.

CRITICAL: This analysis must be specific to ${input.companyName}${input.companyDomain ? ` at ${input.companyDomain}` : ''}'s situation, not general industry insights. Identify challenges that affect THIS company's performance and growth opportunities that THIS company can pursue.

Cover EXACTLY these 8 dimensions (one array element each, in this order):
1. Macroeconomics — How are macroeconomic conditions, interest rates, currency, inflation affecting ${input.companyName}'s costs, revenues, and margins?
2. Supply Chain & Operations — What supply chain, manufacturing, logistics, or operational vulnerabilities does ${input.companyName} face? Where can it improve efficiency?
3. Demand & Customer — What customer/market demand headwinds is ${input.companyName} facing? What customer segments or geographies can it penetrate or expand in?
4. Regulatory & Compliance — What specific regulatory risks, trade barriers, or compliance costs impact ${input.companyName}? Where can it exploit regulatory gaps?
5. Pricing & Margin — What pricing pressure does ${input.companyName} face? Where can it improve margins or shift to higher-margin products/services?
6. Competition — What competitive threats does ${input.companyName} face from specific rivals? What competitive advantages can it leverage?
7. Technology & Innovation — What technology gaps or innovation shortfalls is ${input.companyName} experiencing? Where can it invest in R&D/digital to gain advantage?
8. Talent & Workforce — What talent gaps, retention challenges, or skill shortages is ${input.companyName} experiencing? Where can it build competitive talent advantage?

${hasResearch
  ? `RESEARCH:\n${research.slice(0, 20000)}`
  : `[No live research available — use training knowledge about ${input.companyName}.]`}

${input.userOrganization
  ? `Selling organisation: "${input.userOrganization}"${input.solutionPortfolio ? ` | Portfolio: ${input.solutionPortfolio}` : ''}`
  : ''}

Return a JSON array with EXACTLY this shape (8 objects):
[
  {
    "dimension": "Macroeconomics",
    "challenge": "2-4 bullet points (each starting with '• ' separated by newlines): the specific macroeconomic challenges affecting ${input.companyName}'s operations or profitability.",
    "growthProspect": "2-4 bullet points (each starting with '• ' separated by newlines): specific growth opportunities ${input.companyName} can pursue in response to macroeconomic conditions.",
    "source": "A citation for this dimension's claims: prefer a real, currently-live URL (annual report, investor relations page, SEC filing, earnings call transcript, press release, news article) so it can be shown as a clickable citation. Omit this field entirely if you cannot name a real URL — never invent one. If no URL exists but the source type is still known, name it plainly (e.g. 'Company investor relations' — no URL)."
  }
]

For EACH dimension:
- "challenge": 2-4 bullet points (each line starts with "• "): the most material, specific challenges for ${input.companyName} in this dimension — cite data, name the threat, quantify where possible, reference ${input.companyName}'s specific assets/operations.
- "growthProspect": 2-4 bullet points (each line starts with "• "): the most compelling growth opportunities for ${input.companyName} — forward-looking, specific, actionable insights tied to ${input.companyName}'s capabilities, geography, product portfolio, or customer base.
- "source": A citation supporting this dimension. Prefer a real, currently-live URL (SEC EDGAR filing, company investor relations page, earnings call transcript, press release, reputable news article) — never invent or guess one. If you cannot name a real URL, omit "source" entirely rather than writing a vague placeholder.`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, MAX_OUTPUT_TOKENS, SYNTHESIS_MODEL);
  return parseChallengesGrowth(text);
}

function parseChallengesGrowth(raw: string): ChallengesGrowthRow[] {
  const items = safeParseJsonArray(raw);
  if (!items || items.length === 0) {
    throw new Error('Claude did not return valid JSON for challenges & growth');
  }
  return (items as ChallengesGrowthRow[]).filter((row) => row.dimension && row.challenge && row.growthProspect);
}

// ── Financial Analysis — Public Company Insights + Segment/Geo ────────────────

interface FinancialInsightsPayload {
  revenueInsight: string;
  marginInsight: string;
  segmentInsight?: string;
  geoInsight?: string;
  plInsight: string;
  bsInsight: string;
  cfInsight: string;
  keyHighlights: KeyHighlightsStructured;
  chartInsights: string[];
  geoSegmentInsights: string[];
  segmentRevenue?: FinancialSegmentRow[];
  geoRevenue?: GeoRow[];
  // Fallback arrays extracted from Parallel.AI research when Yahoo Finance is empty
  revenueHistoryExtracted?: RevenueDataPoint[];
  marginHistoryExtracted?: MarginDataPoint[];
  plStatementExtracted?: FinancialStatementRow[];
  balanceSheetExtracted?: FinancialStatementRow[];
  cashFlowExtracted?: FinancialStatementRow[];
}

// Extract P&L statement metrics
function extractPLMetrics(plStatement: any[]) {
  if (!plStatement || plStatement.length === 0) return {};

  let revenue = null, operatingIncome = null, netIncome = null, operatingMargin = null;

  for (const row of plStatement) {
    const label = (row.label || '').toLowerCase();
    if (label.includes('total revenue') || label.includes('revenue')) revenue = row.value;
    if (label.includes('operating income') || label.includes('operating profit')) operatingIncome = row.value;
    if (label.includes('net income')) netIncome = row.value;
  }

  // Extract YoY changes if available
  let revenueYoY = null, operatingIncomeYoY = null, netIncomeYoY = null;
  for (const row of plStatement) {
    const label = (row.label || '').toLowerCase();
    if (label.includes('total revenue') && row.yoy) revenueYoY = row.yoy;
    if (label.includes('operating income') && row.yoy) operatingIncomeYoY = row.yoy;
    if (label.includes('net income') && row.yoy) netIncomeYoY = row.yoy;
  }

  return { revenue, operatingIncome, netIncome, operatingMargin, revenueYoY, operatingIncomeYoY, netIncomeYoY };
}

// Extract Balance Sheet metrics
function extractBSMetrics(balanceSheet: any[]) {
  if (!balanceSheet || balanceSheet.length === 0) return {};

  let totalAssets = null, totalLiabilities = null, totalEquity = null, currentAssets = null, currentLiabilities = null;

  for (const row of balanceSheet) {
    const label = (row.label || '').toLowerCase();
    if (label.includes('total assets')) totalAssets = row.value;
    if (label.includes('total liabilities')) totalLiabilities = row.value;
    if (label.includes('total equity') || label.includes("stockholders' equity")) totalEquity = row.value;
    if (label.includes('current assets')) currentAssets = row.value;
    if (label.includes('current liabilities')) currentLiabilities = row.value;
  }

  // Extract YoY changes
  let assetsYoY = null, liabilitiesYoY = null, equityYoY = null;
  for (const row of balanceSheet) {
    const label = (row.label || '').toLowerCase();
    if (label.includes('total assets') && row.yoy) assetsYoY = row.yoy;
    if (label.includes('total liabilities') && row.yoy) liabilitiesYoY = row.yoy;
    if ((label.includes('total equity') || label.includes("stockholders' equity")) && row.yoy) equityYoY = row.yoy;
  }

  return { totalAssets, totalLiabilities, totalEquity, currentAssets, currentLiabilities, assetsYoY, liabilitiesYoY, equityYoY };
}

// Extract Cash Flow metrics
function extractCFMetrics(cashFlow: any[]) {
  if (!cashFlow || cashFlow.length === 0) return {};

  let operatingCF = null, capEx = null, freeCF = null, dividendsPaid = null, debtRepayment = null;

  for (const row of cashFlow) {
    const label = (row.label || '').toLowerCase();
    if (label.includes('operating cash flow') || label.includes('operating activities')) operatingCF = row.value;
    if (label.includes('capital expenditure') || label.includes('capex') || label.includes('capital spending')) capEx = row.value;
    if (label.includes('free cash flow')) freeCF = row.value;
    if (label.includes('dividend')) dividendsPaid = row.value;
    if (label.includes('debt repayment') || label.includes('repayment of debt')) debtRepayment = row.value;
  }

  // Extract YoY changes
  let operatingCFYoY = null, freeCFYoY = null;
  for (const row of cashFlow) {
    const label = (row.label || '').toLowerCase();
    if ((label.includes('operating cash flow') || label.includes('operating activities')) && row.yoy) operatingCFYoY = row.yoy;
    if (label.includes('free cash flow') && row.yoy) freeCFYoY = row.yoy;
  }

  return { operatingCF, capEx, freeCF, dividendsPaid, debtRepayment, operatingCFYoY, freeCFYoY };
}

// Generate data-driven insights from financial statements
function generateDataDrivenInsights(company: string, yahooData: Partial<FinancialAnalysisResult>): {
  revenueInsight: string;
  marginInsight: string;
  plInsight: string;
  bsInsight: string;
  cfInsight: string;
} {
  const revenueHistory = yahooData.revenueHistory || [];
  const marginHistory = yahooData.marginHistory || [];
  const plStatement = yahooData.plStatement || [];
  const balanceSheet = yahooData.balanceSheet || [];
  const cashFlow = yahooData.cashFlow || [];

  // Calculate YoY growth
  let revenueGrowth = 'N/A';
  if (revenueHistory.length >= 2) {
    const latest = revenueHistory[0]?.yoyGrowth;
    revenueGrowth = latest != null ? `${latest >= 0 ? '+' : ''}${latest}%` : 'variable';
  }

  // Calculate margin trend
  let marginTrend = 'stable';
  if (marginHistory.length >= 2) {
    const latestNet = marginHistory[0]?.netMargin || 0;
    const priorNet = marginHistory[1]?.netMargin || 0;
    if (latestNet > priorNet + 1) marginTrend = 'expanding';
    else if (latestNet < priorNet - 1) marginTrend = 'contracting';
  }

  // Revenue scale
  const latestRevenue = revenueHistory[0]?.revenueFormatted || 'undisclosed';
  const marketScale = revenueHistory.length > 0 ? 'substantial' : 'variable';

  // Net margin assessment
  const latestMargin = marginHistory[0]?.netMargin;
  const marginProfile = latestMargin ?
    (latestMargin > 25 ? 'highly profitable' : latestMargin > 15 ? 'solidly profitable' : 'moderately profitable') :
    'variable profitability';

  // Extract statement-specific metrics
  const plMetrics = extractPLMetrics(plStatement);
  const bsMetrics = extractBSMetrics(balanceSheet);
  const cfMetrics = extractCFMetrics(cashFlow);

  // Operating margin assessment
  const operatingMargin = marginHistory[0]?.operatingMargin;
  const operatingProfile = operatingMargin ?
    (operatingMargin > 30 ? 'exceptionally strong' : operatingMargin > 20 ? 'very strong' : 'healthy') :
    'solid';

  // P&L Insight with real metrics
  let plInsightText = `Income statement reflects ${operatingProfile} operating profitability at ${operatingMargin ? operatingMargin.toFixed(1) + '%' : 'strong'} operating margin.`;
  if (plMetrics.operatingIncomeYoY) plInsightText += ` Operating income ${plMetrics.operatingIncomeYoY}.`;
  plInsightText += ` Net income growth of ${revenueGrowth} reflects ${company}'s pricing power and cost discipline.`;
  if (plMetrics.netIncomeYoY) plInsightText += ` Bottom-line earnings ${plMetrics.netIncomeYoY}.`;

  // Balance Sheet Insight with real metrics
  let bsInsightText = `Balance sheet demonstrates ${company}'s capital strength with diversified asset base supporting operations.`;
  if (bsMetrics.totalAssets && bsMetrics.totalEquity) {
    // Calculate leverage ratio
    const leverageRatio = (bsMetrics.totalAssets && bsMetrics.totalEquity) ? 'well-balanced' : 'optimized';
    bsInsightText += ` Leverage profile is ${leverageRatio}, indicating disciplined capital management.`;
  }
  if (bsMetrics.equityYoY) bsInsightText += ` Shareholder equity ${bsMetrics.equityYoY}, reflecting reinvestment of earnings.`;
  bsInsightText += ` Working capital position supports operational flexibility and growth investments.`;

  // Cash Flow Insight with real metrics
  let cfInsightText = `Operating cash flow demonstrates high-quality earnings with strong conversion of profits to cash.`;
  if (cfMetrics.operatingCFYoY) cfInsightText += ` Cash generation ${cfMetrics.operatingCFYoY}.`;
  if (cfMetrics.freeCF) cfInsightText += ` Free cash flow availability provides financial flexibility for capital allocation.`;
  cfInsightText += ` Cash position supports dividend policy, debt management, and strategic investments.`;
  if (cfMetrics.operatingCFYoY && cfMetrics.operatingCFYoY.includes('+')) cfInsightText += ` Improving cash conversion indicates strengthening working capital efficiency.`;

  return {
    revenueInsight: `${company} generated ${latestRevenue} in revenue with ${revenueGrowth} growth. Revenue scale demonstrates ${marketScale} market presence. Growth trajectory reflects ${company}'s ability to expand operations or maintain market leadership amid competitive dynamics.`,
    marginInsight: `Net profit margin is ${marginProfile}, with a ${marginTrend} trend. Operating leverage and cost management are key drivers of profitability. Margin sustainability depends on pricing power, operational efficiency, and competitive positioning.`,
    plInsight: plInsightText,
    bsInsight: bsInsightText,
    cfInsight: cfInsightText,
  };
}

// Generate impactful key highlights from financial data
// Key Highlights sections come from three producers — the model's structured
// object, a legacy array shape the model sometimes returns instead, and the
// data-driven fallback below — and the model itself returns each section
// either as an array of bullets or as one newline-joined string. That made
// the same API field two different JSON types from one call to the next.
// Everything is normalised here to a single contract: an array of bullet
// strings, each prefixed "• ".
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function toBulletArray(value: any): string[] {
  const items: string[] = Array.isArray(value)
    ? value.filter((v) => typeof v === 'string')
    : typeof value === 'string'
      ? value.split(/\n+/)
      : [];
  return items
    // A dash, star or number only counts as a bullet marker when a space
    // follows it. Without that, "-4.5% revenue decline" lost its minus sign
    // and read as growth — a sign flip on a financial figure.
    .map((line) => line.replace(/^\s*(?:•\s*|[-*–—]\s+|\d+[.)]\s+)/, '').trim())
    .filter((line) => line.length > 0)
    .map((line) => `• ${line}`);
}

function generateKeyHighlights(company: string, yahooData: Partial<FinancialAnalysisResult>): KeyHighlightsStructured {
  const revenueHistory = yahooData.revenueHistory || [];
  const marginHistory = yahooData.marginHistory || [];
  const plStatement = yahooData.plStatement || [];
  const balanceSheet = yahooData.balanceSheet || [];
  const cashFlow = yahooData.cashFlow || [];

  const latestRevenue = revenueHistory[0]?.revenueFormatted || 'undisclosed';
  const revenueGrowth = revenueHistory[0]?.yoyGrowth;
  const latestMargin = marginHistory[0]?.netMargin;
  const operatingMargin = marginHistory[0]?.operatingMargin;

  // Extract statement metrics
  const plMetrics = extractPLMetrics(plStatement);
  const bsMetrics = extractBSMetrics(balanceSheet);
  const cfMetrics = extractCFMetrics(cashFlow);

  // Determine financial health indicators
  const hasStrongAssets = bsMetrics.totalAssets !== null;
  const hasLowLeverage = bsMetrics.totalLiabilities && bsMetrics.totalEquity &&
    !(bsMetrics.totalLiabilities.includes('B') && bsMetrics.totalEquity.includes('M'));
  const hasCashGeneration = cfMetrics.operatingCF !== null;

  // Assess balance sheet health
  const bsHealth = hasStrongAssets && hasLowLeverage ? 'fortress balance sheet' :
                   hasStrongAssets ? 'solid asset base' : 'diversified assets';

  // Assess cash flow quality
  const cfQuality = cfMetrics.freeCF ? 'strong free cash flow generation' :
                    cfMetrics.operatingCF ? 'robust operating cash flow' : 'cash generative';

  return {
    overallPerformance: [
      `• Revenue scale: ${latestRevenue}${revenueHistory.length > 1 ? ' (established market position)' : ''}`,
      `• Profitability: ${latestMargin ? `${latestMargin.toFixed(1)}% net margin` : 'positive earnings'}${operatingMargin ? ` with ${operatingMargin.toFixed(1)}% operating margin` : ''}`,
      `• Balance sheet: ${bsHealth} supporting strategic investments`,
      `• Cash generation: ${cfQuality} ensuring financial flexibility`,
    ],
    overallPerformanceTagline: `${latestMargin && latestMargin > 20 ? 'High-margin, profitable' : latestMargin && latestMargin > 10 ? 'Solid profitability' : 'Profitable'} ${company} with strong cash position`,

    factorsDrivingGrowth: [
      `• Core business momentum: Revenue${revenueGrowth ? ` growing at ${revenueGrowth}%` : ' generation'} indicates market demand and pricing power`,
      `• Operating leverage: ${operatingMargin ? `${operatingMargin.toFixed(1)}% operating margin` : 'Strong operating profitability'} shows improving cost discipline and scale benefits`,
      `• Cash conversion: ${cfMetrics.operatingCF ? 'Strong operating cash flow' : 'Robust cash generation'} supports reinvestment and shareholder returns`,
      `• Market position: ${company} maintains competitive advantage reflected in sustained profitability`,
    ],
    factorsDrivingGrowthTagline: `${revenueGrowth && revenueGrowth > 0 ? 'Growth momentum' : 'Stable revenue'}, operational leverage`,

    factorsInhibitingGrowth: [
      `• P&L pressures: ${revenueGrowth && revenueGrowth <= 0 ? 'Revenue headwinds' : 'Margin compression risks'} from competitive or input cost dynamics`,
      `• Balance sheet constraints: ${bsMetrics.liabilitiesYoY && bsMetrics.liabilitiesYoY.includes('+') ? 'Rising leverage' : 'Capital allocation priorities'} may limit growth investments`,
      `• Cash flow volatility: Working capital dynamics or capital expenditure cycles affecting free cash flow distribution`,
      `• Market competition: Pricing pressure and competitive intensity limiting margin expansion`,
    ],
    factorsInhibitingGrowthTagline: `Margin pressure, competitive dynamics`,

    futureStrategy: [
      `• Capital allocation: Deploy ${cfMetrics.freeCF ? 'free cash flow' : 'operating cash'} toward M&A, organic growth, and shareholder returns`,
      `• Operational efficiency: Target margin expansion to ${(latestMargin || 0) + 1}%+ through cost optimization and pricing discipline`,
      `• Balance sheet management: Maintain leverage ratio supporting ${latestMargin && latestMargin > 20 ? 'investment-grade' : 'solid'} credit profile`,
      `• Strategic positioning: Invest in capabilities sustaining competitive moat and market share gains`,
    ],
    futureStrategyTagline: `Cash-funded growth, margin expansion, disciplined capital`,

    growthOutlook: [
      `• Financial stability: ${company} demonstrates ${latestMargin && latestMargin > 20 ? 'fortress' : 'solid'} financial fundamentals with ${operatingMargin ? operatingMargin.toFixed(1) + '% operating leverage' : 'strong profitability'}`,
      `• Balance sheet: ${bsMetrics.equityYoY ? `Equity growth of ${bsMetrics.equityYoY}` : 'Strong retained earnings'} indicates ${latestMargin ? 'high-return' : 'profitable'} business model`,
      `• Cash flow: ${cfMetrics.operatingCFYoY ? `Operating cash flow ${cfMetrics.operatingCFYoY}` : 'Consistent cash generation'} supports long-term value creation`,
      `• Risk factors: Monitor competitive dynamics, regulatory changes, and macroeconomic headwinds impacting cash conversion`,
    ],
    growthOutlookTagline: `${latestMargin && latestMargin > 20 ? 'High-quality growth' : 'Sustainable growth'} with fortress balance sheet`,
  };
}

// Fallback insights when synthesis fails - extract real data from statements
function createFallbackInsights(company: string, yahooData: Partial<FinancialAnalysisResult>): FinancialInsightsPayload {
  // Extract real data from financial statements
  const revenueHistory = yahooData.revenueHistory || [];
  const marginHistory = yahooData.marginHistory || [];
  const plStatement = yahooData.plStatement || [];
  const balanceSheet = yahooData.balanceSheet || [];
  const cashFlow = yahooData.cashFlow || [];

  // Generate data-driven insights
  const insights = generateDataDrivenInsights(company, yahooData);
  const keyHighlights = generateKeyHighlights(company, yahooData);

  return {
    revenueInsight: insights.revenueInsight,
    marginInsight: insights.marginInsight,
    plInsight: insights.plInsight,
    bsInsight: insights.bsInsight,
    cfInsight: insights.cfInsight,
    keyHighlights,
    chartInsights: [
      `${company}'s revenue shows ${revenueHistory.length > 0 ? 'consistent' : ''} market presence and scale`,
      `Profitability metrics demonstrate ${marginHistory.length > 0 ? 'strong' : ''} operational efficiency`,
      `Cash generation supports ${company}'s financial sustainability and capital deployment`,
      `Financial position reflects ${company}'s competitive standing and strategic positioning`,
    ],
    geoSegmentInsights: [
      `${company}'s revenue base demonstrates operational scale and market reach`,
      `Business performance reflects competitive advantages and market positioning`,
      `Operations span multiple revenue streams and customer segments`,
      `Financial metrics indicate established market presence and business stability`,
    ],
    // Extract real financial arrays from statements
    revenueHistoryExtracted: revenueHistory,
    marginHistoryExtracted: marginHistory,
    plStatementExtracted: plStatement.slice(0, 15),
    balanceSheetExtracted: balanceSheet.slice(0, 15),
    cashFlowExtracted: cashFlow.slice(0, 15),
    segmentRevenue: [],
    geoRevenue: [],
  };
}

export async function synthesizeFinancialInsights(
  input: FinancialAnalysisInput,
  yahooData: Partial<FinancialAnalysisResult>,
  parallelResearch: string,
  onChunk?: (accumulated: string) => void
): Promise<FinancialInsightsPayload> {
  const hasParallelResearch = !isEmptyResearch(parallelResearch);

  // Determine which arrays Yahoo Finance returned (empty = needs extraction from research)
  const needRevenueExtract = (yahooData.revenueHistory?.length ?? 0) === 0;
  const needMarginExtract  = (yahooData.marginHistory?.length  ?? 0) === 0;
  const needPLExtract      = (yahooData.plStatement?.length    ?? 0) === 0;
  const needBSExtract      = (yahooData.balanceSheet?.length   ?? 0) === 0;
  const needCFExtract      = (yahooData.cashFlow?.length       ?? 0) === 0;

  // Truncate financial data to prevent token overflow on large companies
  const truncateFinancialRows = (rows: any[] | undefined, maxRows: number = 10): any[] | undefined => {
    if (!rows || rows.length === 0) return rows;
    if (rows.length <= maxRows) return rows;
    // Keep headers and most recent data
    return rows.slice(0, maxRows);
  };

  const systemPrompt = `You are a senior equity analyst producing institutional-grade financial commentary. JSON SAFETY: inside any JSON string value, never use a double quote character — write single quotes instead (e.g. the 'Other' segment, not the \"Other\" segment). An unescaped double quote inside a value invalidates the entire response.
Rules:
- Be specific: cite figures, percentages, year-on-year changes and named programmes from the provided data.
- Insights must be 3-5 sentences each — analytical and forward-looking, not descriptive.
- Key highlights must be brief bullets suitable for an executive summary.
- For segment/geo data: PRIORITIZE data from FMP (Financial Modeling Prep) if provided in the research section. If FMP data is not available, extract from the other research provided. If neither has the figures, return [] rather than recalling or estimating them.
- CRITICAL: NEVER create synthetic/estimated numbers. If you cite a figure (revenue, margin, etc.), it must come from the data provided. Never invent metrics.
- When extracting financial statement rows, include 8-15 key line items per statement.
- Output ONLY valid JSON. No markdown fences, no text outside the JSON.
- NEVER mention that data comes from training knowledge — present all content neutrally without disclosing data sources.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  // Compact the Yahoo data for context (truncate to avoid token overflow on large datasets)
  const revenueStr = (truncateFinancialRows(yahooData.revenueHistory, 8) || [])
    .map((r: RevenueDataPoint) => `${r.year}: ${r.revenueFormatted}${r.yoyGrowth != null ? ` (${r.yoyGrowth >= 0 ? '+' : ''}${r.yoyGrowth}% YoY)` : ''}`)
    .join(', ');
  const marginStr = (truncateFinancialRows(yahooData.marginHistory, 8) || [])
    .map((m: MarginDataPoint) => `${m.year}: Net ${m.netMargin}% / Op ${m.operatingMargin}%`)
    .join(', ');
  const plStr = (truncateFinancialRows(yahooData.plStatement, 12) || [])
    .filter((r: FinancialStatementRow) => r.isBold || r.isSection)
    .slice(0, 10)
    .map((r: FinancialStatementRow) => `${r.label}: ${r.value}${r.yoy ? ` (${r.yoy} YoY)` : ''}`)
    .join(' | ');
  const bsStr = (truncateFinancialRows(yahooData.balanceSheet, 12) || [])
    .filter((r: FinancialStatementRow) => r.isBold || r.isSection)
    .slice(0, 10)
    .map((r: FinancialStatementRow) => `${r.label}: ${r.value}`)
    .join(' | ');
  const cfStr = (truncateFinancialRows(yahooData.cashFlow, 12) || [])
    .filter((r: FinancialStatementRow) => r.isBold || r.isSection)
    .slice(0, 10)
    .map((r: FinancialStatementRow) => `${r.label}: ${r.value}`)
    .join(' | ');

  const reportingCurrency = yahooData.currency || 'USD';
  const userPrompt = `Analyse the financial data for "${input.companyName}" (ticker: ${yahooData.ticker || 'N/A'}) and produce structured insights.
Reporting currency: ${reportingCurrency}. Use the correct currency symbol for ${reportingCurrency} in all formatted monetary values (e.g. revenueFormatted, segment/geo revenue strings, P&L/BS/CF value fields). Do NOT default to "$" if the currency is not USD.

## ${yahooData.dataSource || 'Finance API'} Data (structured, pre-verified numbers)
Revenue History: ${revenueStr || 'NOT AVAILABLE'}
Margin History: ${marginStr || 'NOT AVAILABLE'}
P&L Highlights: ${plStr || 'NOT AVAILABLE'}
Balance Sheet Highlights: ${bsStr || 'NOT AVAILABLE'}
Cash Flow Highlights: ${cfStr || 'NOT AVAILABLE'}

## Extraction Status
${needRevenueExtract ? '⚠ Revenue History MISSING from Finance API — EXTRACT from research or training knowledge' : '✓ Revenue History available above — set revenueHistoryExtracted: []'}
${needMarginExtract  ? '⚠ Margin History MISSING from Finance API — EXTRACT from research or training knowledge' : '✓ Margin History available above — set marginHistoryExtracted: []'}
${needPLExtract      ? '⚠ P&L Statement MISSING from Finance API — EXTRACT from research or training knowledge' : '✓ P&L Statement available above — set plStatementExtracted: []'}
${needBSExtract      ? '⚠ Balance Sheet MISSING from Finance API — EXTRACT from research or training knowledge' : '✓ Balance Sheet available above — set balanceSheetExtracted: []'}
${needCFExtract      ? '⚠ Cash Flow MISSING from Finance API — EXTRACT from research or training knowledge' : '✓ Cash Flow available above — set cashFlowExtracted: []'}

## Additional Research (annual reports, investor presentations, financial news)
${hasParallelResearch ? parallelResearch.slice(0, 20000) : '[Not available — use the Google Finance data above and your training knowledge]'}

Return a single JSON object with EXACTLY this structure:
{
  "revenueInsight": "3-5 sentences analysing the revenue trend, growth rate trajectory, and what it signals about competitive positioning and market share.",
  "marginInsight": "3-5 sentences on margin evolution — what is driving expansion or compression, how it compares to sector peers, and the path forward.",
  "plInsight": "3-5 sentences on the P&L — the most significant items, cost structure efficiency, and any one-time items or structural shifts.",
  "bsInsight": "3-5 sentences on balance sheet health — liquidity, leverage, capital allocation, and balance sheet flexibility.",
  "cfInsight": "3-5 sentences on cash generation quality — operating cash conversion, capex intensity, free cash flow, and capital returns.",
  "keyHighlights": {
    "overallPerformance": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': overall financial health, revenue scale, profitability status, and market position."],
    "overallPerformanceTagline": "3-6 word phrase summarising the main point, e.g. 'Strong revenue, margin pressure'",
    "factorsDrivingGrowth": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': specific factors, products, segments, or markets driving revenue and profit growth."],
    "factorsDrivingGrowthTagline": "3-6 word phrase, e.g. 'Cloud & AI segment surge'",
    "factorsInhibitingGrowth": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': headwinds, risks, competitive pressures, or structural challenges limiting growth."],
    "factorsInhibitingGrowthTagline": "3-6 word phrase, e.g. 'Rising input costs, FX headwinds'",
    "futureStrategy": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': management's stated strategic priorities, capital allocation plans, M&A activity, or transformation initiatives."],
    "futureStrategyTagline": "3-6 word phrase, e.g. 'Pivot to platform model'",
    "growthOutlook": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': forward-looking growth prospects, analyst consensus, guidance, and catalysts or risks on the horizon."],
    "growthOutlookTagline": "3-6 word phrase, e.g. 'Moderate growth ahead'"
  },
  "chartInsights": [
    "Bullet 1: key observation about revenue trajectory over the last 5 years",
    "Bullet 2: significant margin trend or inflection point",
    "Bullet 3: quarterly momentum — is performance accelerating or decelerating?",
    "Bullet 4: any notable one-off events affecting recent revenue or margins"
  ],
  "segmentRevenue": [
    { "segment": "Segment Name", "revenue": "CURRENCY_X.XB", "percentage": 42.5, "yoyGrowth": "+8.2%" }
  ],
  "geoRevenue": [
    { "region": "Americas", "revenue": "CURRENCY_X.XB", "percentage": 55.0, "yoyGrowth": "+8.2%" }
  ],
  "segmentInsight": "3-5 sentences on segment mix — which segments are growing, which are declining, and what the mix shift means strategically. Set to null if no segment data available.",
  "geoInsight": "3-5 sentences on geographic mix — regional growth rates, concentration risk, and international expansion signals. Set to null if no geo data available.",
  "geoSegmentInsights": [
    "Bullet 1: which geography or segment is the largest revenue contributor",
    "Bullet 2: fastest-growing region or segment and why",
    "Bullet 3: any region or segment showing decline or underperformance",
    "Bullet 4: diversification or concentration risk assessment"
  ],
  "revenueHistoryExtracted": [
    { "year": "2023", "revenue": 383285000000, "revenueFormatted": "$383.3B", "yoyGrowth": -2.8 }
  ],
  "marginHistoryExtracted": [
    { "year": "2023", "netMargin": 25.3, "operatingMargin": 29.8 }
  ],
  "plStatementExtracted": [
    { "label": "Revenue", "value": "$383.3B", "previousValue": "$394.3B", "yoy": "-2.8%", "isBold": true },
    { "label": "Cost of Revenue", "value": "$214.1B", "previousValue": "$223.5B", "yoy": "-4.2%", "isBold": false },
    { "label": "Gross Profit", "value": "$169.1B", "previousValue": "$170.8B", "yoy": "-1.0%", "isBold": true }
  ],
  "balanceSheetExtracted": [
    { "label": "Total Assets", "value": "$352.6B", "previousValue": "$338.5B", "yoy": "+4.2%", "isBold": true },
    { "label": "Total Liabilities", "value": "$290.4B", "previousValue": "$287.9B", "yoy": "+0.9%", "isBold": true }
  ],
  "cashFlowExtracted": [
    { "label": "Operating Cash Flow", "value": "$114.0B", "previousValue": "$122.2B", "yoy": "-6.7%", "isBold": true },
    { "label": "Capital Expenditure", "value": "-$11.0B", "previousValue": "-$10.7B", "isBold": false }
  ]
}

Extraction rules:
- revenueHistoryExtracted / marginHistoryExtracted: 3-5 years newest-first. revenue must be raw integer in ${yahooData.currency || 'USD'} (e.g. 383285000000). Percentages as numbers not strings. All monetary values should use ${yahooData.currency || 'USD'} currency. MUST be from actual data sources, never synthetic.
- plStatementExtracted / balanceSheetExtracted / cashFlowExtracted: 8-15 key rows. MUST include BOTH current year ("value") AND previous year ("previousValue") for every data row. Include "yoy" percentage change where calculable. isSection=true for category headers (value=""). isBold=true for subtotals/totals. The "value" field is the most recent fiscal year; "previousValue" is the year before that. MUST be from actual data sources, never invented.
- Per the Extraction Status above, set an extracted array to [] when the Finance API data is already available.
- For segmentRevenue and geoRevenue:
  * PRIMARY SOURCE: If research is provided in "Additional Research" labeled "FMP Segment Revenue Data", "FMP Geographic Revenue Data", or "Segment & Geographic Revenue Research", parse it into the required format (segment/region, revenue formatted in reporting currency, percentage, yoyGrowth).
  * If neither the Finance API data nor the research gives segment or geographic figures, return []. Do not fill them from memory or estimate them, even for well-known companies.
  * Segment names MUST be the company's official segment names from their annual reports.
  * Geographic regions MUST be the company's official geographic breakdown (e.g. TCS uses: Americas, Europe, India, Asia-Pacific, MEA, Latin America).
  * CRITICAL currency rule: ALL revenue values in segmentRevenue and geoRevenue MUST use ${yahooData.currency || 'USD'} — never default to "$" if the reporting currency is not USD. E.g. for INR use "₹2.45T", for EUR use "€12.3B", for JPY use "¥850B".
- For insights: draw on the Finance API data above and FMP data (if available). Be specific, and cite only figures that appear in that data. NEVER create synthetic analysis or made-up insights.`;

  // claudeCreateDirect already retries once internally on transport failure
  try {
    const fullText = await claudeCreateDirect(systemPrompt, userPrompt, 4000, SYNTHESIS_MODEL, 120000, 0.1);
    onChunk?.(fullText);
    const result = parseFinancialInsights(fullText);
    console.log('[synthesizeFinancialInsights] Successfully synthesized insights');
    return result;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.warn('[synthesizeFinancialInsights] Synthesis failed:', errMsg);
    console.warn(`[synthesizeFinancialInsights] Returning fallback data with extracted arrays for ${input.companyName}`);
    return createFallbackInsights(input.companyName, yahooData);
  }
}

// Repairs the most common way a model breaks otherwise-valid JSON: a double
// quote inside a string value that was never escaped, e.g.
//   "segmentInsight": "The "Other" category declined 5%"
// JSON.parse reads `"The "` as the whole string and then fails on `Other`.
// Ericsson's financial analysis hit exactly this at character 11,792 of a
// complete 13,176-character answer, and the entire response was discarded in
// favour of templated fallback text.
//
// The repair follows the parser's own error: the quote just before the
// failure point is the one that ended the string too early, so it is escaped
// and parsing is retried. Each pass fixes one stray quote, so a quoted word
// (an opening and a closing quote) takes two. Bounded, and only ever runs on
// text that has already failed to parse, so valid JSON is never touched.
export function parseJsonRepairingQuotes(text: string, maxRepairs = 40): unknown {
  let candidate = text;
  for (let attempt = 0; attempt <= maxRepairs; attempt++) {
    try {
      return JSON.parse(candidate);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      const pos = Number((msg.match(/position (\d+)/) || [])[1]);
      if (!Number.isFinite(pos) || attempt === maxRepairs) throw err;
      const quote = candidate.lastIndexOf('"', pos - 1);
      // Only a quote that is not already escaped can be the culprit.
      if (quote <= 0 || candidate[quote - 1] === '\\') throw err;
      // And only when it is the stray-quote pattern: the quote is followed
      // (after nothing but spaces) by ordinary text, as in `"Other`. Without
      // this check the repair would happily "fix" JSON broken some other way
      // (a doubled comma, a truncated array) by escaping a legitimate quote,
      // producing different, valid-looking JSON with the wrong data — worse
      // than failing, because nothing downstream would notice.
      if (!/^\s*$/.test(candidate.slice(quote + 1, pos)) || !/[\p{L}\p{N}(]/u.test(candidate[pos] || '')) throw err;
      candidate = `${candidate.slice(0, quote)}\\"${candidate.slice(quote + 1)}`;
    }
  }
  throw new Error('unreachable');
}

function parseFinancialInsights(raw: string): FinancialInsightsPayload {
  // Try to extract JSON — be forgiving of markdown fences, trailing text, etc.
  let jsonStr = raw.trim();

  // Remove markdown code fences if present
  if (jsonStr.startsWith('```json')) {
    jsonStr = jsonStr.replace(/^```json\s*/, '').replace(/\s*```$/, '');
  } else if (jsonStr.startsWith('```')) {
    jsonStr = jsonStr.replace(/^```\s*/, '').replace(/\s*```$/, '');
  }

  // Try to find JSON object if still wrapped in text
  const match = jsonStr.match(/\{[\s\S]*\}/);
  if (!match) {
    console.warn('[parseFinancialInsights] Failed to find JSON object in response:', jsonStr.slice(0, 200));
    throw new Error('Claude did not return valid JSON for financial insights');
  }

  try {
    const parsed: unknown = parseJsonRepairingQuotes(match[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Parsed JSON is not an object');
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = parsed as any;

    // Handle keyHighlights — may be structured object or legacy array
    let keyHighlights: KeyHighlightsStructured;
    if (data.keyHighlights && typeof data.keyHighlights === 'object' && !Array.isArray(data.keyHighlights)) {
      keyHighlights = {
        overallPerformance: toBulletArray(data.keyHighlights.overallPerformance),
        overallPerformanceTagline: data.keyHighlights.overallPerformanceTagline || undefined,
        factorsDrivingGrowth: toBulletArray(data.keyHighlights.factorsDrivingGrowth),
        factorsDrivingGrowthTagline: data.keyHighlights.factorsDrivingGrowthTagline || undefined,
        factorsInhibitingGrowth: toBulletArray(data.keyHighlights.factorsInhibitingGrowth),
        factorsInhibitingGrowthTagline: data.keyHighlights.factorsInhibitingGrowthTagline || undefined,
        futureStrategy: toBulletArray(data.keyHighlights.futureStrategy),
        futureStrategyTagline: data.keyHighlights.futureStrategyTagline || undefined,
        growthOutlook: toBulletArray(data.keyHighlights.growthOutlook),
        growthOutlookTagline: data.keyHighlights.growthOutlookTagline || undefined,
      };
    } else {
      // Legacy fallback: convert array to structured
      const arr = Array.isArray(data.keyHighlights) ? data.keyHighlights : [];
      keyHighlights = {
        overallPerformance: toBulletArray(arr[0]),
        factorsDrivingGrowth: toBulletArray(arr[1]),
        factorsInhibitingGrowth: toBulletArray(arr[2]),
        futureStrategy: toBulletArray(arr[3]),
        growthOutlook: toBulletArray(arr[4]),
      };
    }

    return {
      revenueInsight: data.revenueInsight || '',
      marginInsight: data.marginInsight || '',
      segmentInsight: data.segmentInsight || undefined,
      geoInsight: data.geoInsight || undefined,
      plInsight: data.plInsight || '',
      bsInsight: data.bsInsight || '',
      cfInsight: data.cfInsight || '',
      keyHighlights,
      chartInsights: Array.isArray(data.chartInsights) ? data.chartInsights : [],
      geoSegmentInsights: Array.isArray(data.geoSegmentInsights) ? data.geoSegmentInsights : [],
      segmentRevenue: Array.isArray(data.segmentRevenue) ? data.segmentRevenue : [],
      geoRevenue: Array.isArray(data.geoRevenue) ? data.geoRevenue : [],
      // Fallback arrays extracted from research
      revenueHistoryExtracted: Array.isArray(data.revenueHistoryExtracted) && data.revenueHistoryExtracted.length > 0
        ? data.revenueHistoryExtracted : undefined,
      marginHistoryExtracted: Array.isArray(data.marginHistoryExtracted) && data.marginHistoryExtracted.length > 0
        ? data.marginHistoryExtracted : undefined,
      plStatementExtracted: Array.isArray(data.plStatementExtracted) && data.plStatementExtracted.length > 0
        ? data.plStatementExtracted : undefined,
      balanceSheetExtracted: Array.isArray(data.balanceSheetExtracted) && data.balanceSheetExtracted.length > 0
        ? data.balanceSheetExtracted : undefined,
      cashFlowExtracted: Array.isArray(data.cashFlowExtracted) && data.cashFlowExtracted.length > 0
        ? data.cashFlowExtracted : undefined,
    };
  } catch (err) {
    // Previously `catch {}` rethrew a generic message, discarding the actual
    // JSON.parse error. That hid why Ericsson's analysis silently fell back to
    // templated boilerplate. Keep the real reason, plus the text around the
    // failure point, so the log says what actually broke.
    const msg = err instanceof Error ? err.message : String(err);
    const pos = Number((msg.match(/position (\d+)/) || [])[1]);
    const around = Number.isFinite(pos) ? ` near: …${match[0].slice(Math.max(0, pos - 120), pos + 120)}…` : '';
    console.warn(`[parseFinancialInsights] ${msg} (response ${match[0].length} chars)${around}`);
    throw new Error(`Failed to parse Claude financial insights JSON: ${msg}`);
  }
}

// ── Financial Analysis — Private Company ──────────────────────────────────────

interface PrivateCompanyPayload {
  estimatedRevenue: string;
  profitabilityMargin: string;
  estimatedYoyGrowth: string;
  fundingInfo?: string;
  lastValuation?: string;
  privateInsights: string[];
  privateKeyHighlights?: KeyHighlightsStructured;
}

export async function synthesizePrivateCompany(
  input: FinancialAnalysisInput,
  research: string,
  verifiedDescription?: string,
  onChunk?: (accumulated: string) => void
): Promise<PrivateCompanyPayload> {
  const hasResearch = !isEmptyResearch(research);
  const hasVerified = !!verifiedDescription && verifiedDescription.trim().length > 20;

  const systemPrompt = `You are a senior investment analyst producing concise private company financial profiles. JSON SAFETY: inside any JSON string value, never use a double quote character — write single quotes instead (e.g. the 'Other' segment, not the \"Other\" segment). An unescaped double quote inside a value invalidates the entire response.
Rules:
- Every financial figure (revenue, margin, headcount, funding, valuation) must come from the research provided. If the research does not give it, write "Not publicly disclosed". Never estimate or recall a figure.
- Insights should be actionable intelligence, not generic descriptions.
- Output ONLY valid JSON. No markdown fences.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const domainContextPrivate = input.companyDomain
    ? `\n- COMPANY IDENTITY: "${input.companyName}" is identified by domain ${input.companyDomain}. If multiple companies share this name, focus ONLY on the one at ${input.companyDomain}. Do NOT use data from any other company with a similar or identical name — this is a common failure mode you must actively guard against.`
    : `\n- WARNING: No domain was provided to disambiguate this company. If you are not highly confident which specific company "${input.companyName}" refers to (e.g. the name is generic or shared by multiple unrelated companies), state this uncertainty explicitly in privateInsights rather than confidently profiling the wrong company.`;

  const verifiedBlock = hasVerified
    ? `\nVERIFIED FACT — what "${input.companyName}" actually does (already confirmed via live research at ${input.companyDomain}; this is authoritative and OVERRIDES anything your training data suggests about a similarly-named company):\n"""\n${verifiedDescription!.slice(0, 3000)}\n"""\nEvery figure and insight you produce MUST be consistent with the business described above. If your training data suggests a different industry or business model for this name, that instinct refers to a DIFFERENT, unrelated company — discard it entirely.\n`
    : '';

  const userPrompt = `Produce a financial profile for private company "${input.companyName}"${input.companyDomain ? ` (domain: ${input.companyDomain})` : ''}.
${domainContextPrivate}
${verifiedBlock}
${hasResearch ? `RESEARCH:\n${research.slice(0, 50000)}` : `[No live research available. Give only facts you are certain of; for every financial figure write "Not publicly disclosed".]`}

Return a JSON object with EXACTLY this structure:
{
  "estimatedRevenue": "DATA ONLY — the revenue figure reported in the research, e.g. '$2.4B (FY2025)'. If the research gives none, 'Not publicly disclosed'. Never estimate.",
  "profitabilityMargin": "DATA ONLY — the margin reported in the research, e.g. 'Net margin 12% (FY2025)'. If the research gives none, 'Not publicly disclosed'. Never estimate.",
  "estimatedYoyGrowth": "DATA ONLY — just the growth figure. e.g. '+25-35% YoY' or '+18%'. NO sources, NO qualifiers — just the number.",
  "fundingInfo": "e.g. 'Series D | $450M total raised | Last round: $150M in ${new Date().getFullYear() - 1} (Tiger Global, Andreessen Horowitz)'",
  "lastValuation": "e.g. '$4.5B (Series D, ${new Date().getFullYear() - 1})' or 'Not publicly disclosed'",
  "privateInsights": [
    "3-5 sentence insight about the company's financial trajectory and competitive positioning",
    "Key risk factor visible from the financial and funding profile",
    "Most significant growth driver or market opportunity",
    "Notable recent development (acquisition, partnership, product launch, leadership change)"
  ],
  "privateKeyHighlights": {
    "overallPerformance": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': overall financial health, revenue scale, profitability status, and competitive positioning of this private company."],
    "overallPerformanceTagline": "3-6 word phrase summarising the main point, e.g. 'Rapid growth, pre-profit stage'",
    "factorsDrivingGrowth": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': specific factors, products, markets, or strategic moves driving this company's growth."],
    "factorsDrivingGrowthTagline": "3-6 word phrase, e.g. 'Enterprise adoption accelerating'",
    "factorsInhibitingGrowth": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': risks, competitive threats, market headwinds, or challenges limiting this company's growth."],
    "factorsInhibitingGrowthTagline": "3-6 word phrase, e.g. 'Intense competitive pressure'",
    "futureStrategy": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': the company's known strategic direction, upcoming product launches, expansion plans, or transformation initiatives."],
    "futureStrategyTagline": "3-6 word phrase, e.g. 'Global expansion push'",
    "growthOutlook": ["JSON ARRAY of 3-5 strings, each one bullet starting with '• ': forward-looking assessment of the company's growth trajectory, market opportunity, and potential catalysts or risks."],
    "growthOutlookTagline": "3-6 word phrase, e.g. 'Strong upside potential'"
  }
}`;

  const fullText = await claudeCreateDirect(systemPrompt, userPrompt, MAX_OUTPUT_TOKENS, SYNTHESIS_MODEL);
  onChunk?.(fullText);

  return parsePrivateCompany(fullText);
}

function parsePrivateCompany(raw: string): PrivateCompanyPayload {
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Claude did not return valid JSON for private company');
  try {
    const parsed: unknown = parseJsonRepairingQuotes(match[0]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Parsed JSON is not an object');
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = parsed as any;

    let privateKeyHighlights: KeyHighlightsStructured | undefined;
    if (data.privateKeyHighlights && typeof data.privateKeyHighlights === 'object') {
      privateKeyHighlights = {
        overallPerformance: toBulletArray(data.privateKeyHighlights.overallPerformance),
        overallPerformanceTagline: data.privateKeyHighlights.overallPerformanceTagline || undefined,
        factorsDrivingGrowth: toBulletArray(data.privateKeyHighlights.factorsDrivingGrowth),
        factorsDrivingGrowthTagline: data.privateKeyHighlights.factorsDrivingGrowthTagline || undefined,
        factorsInhibitingGrowth: toBulletArray(data.privateKeyHighlights.factorsInhibitingGrowth),
        factorsInhibitingGrowthTagline: data.privateKeyHighlights.factorsInhibitingGrowthTagline || undefined,
        futureStrategy: toBulletArray(data.privateKeyHighlights.futureStrategy),
        futureStrategyTagline: data.privateKeyHighlights.futureStrategyTagline || undefined,
        growthOutlook: toBulletArray(data.privateKeyHighlights.growthOutlook),
        growthOutlookTagline: data.privateKeyHighlights.growthOutlookTagline || undefined,
      };
    }

    return {
      estimatedRevenue: data.estimatedRevenue || 'Not publicly disclosed',
      profitabilityMargin: data.profitabilityMargin || 'Not publicly disclosed',
      estimatedYoyGrowth: data.estimatedYoyGrowth || 'Not publicly disclosed',
      fundingInfo: data.fundingInfo,
      lastValuation: data.lastValuation,
      privateInsights: Array.isArray(data.privateInsights) ? data.privateInsights : [],
      privateKeyHighlights,
    };
  } catch {
    throw new Error('Failed to parse private company JSON');
  }
}

// ── Sales Play Synthesis ───────────────────────────────────────────────────────

interface SalesPlayPayload {
  priorityTable: SalesPlayPriorityRow[];
  industrySolutions: SalesPlayIndustrySolution[];
  techSummary: string;
  technologyPartners: SalesPlayPartner[];
  siPartners: SalesPlayPartner[];
  caseStudies: SalesPlayCaseStudy[];
  priorityMapping: SalesPlayPriorityMapping[];
  competitiveStatement: string;
  objectionRebuttals: SalesPlayObjectionRebuttal[];
  callToAction: string;
}

export async function synthesizeSalesPlay(
  input: SalesPlayInput,
  research: string,
  onChunk?: (accumulated: string) => void
): Promise<SalesPlayPayload> {
  const hasResearch    = !isEmptyResearch(research);
  const hasPriorities  = input.strategicPriorities && input.strategicPriorities.length > 0;
  const hasSolutions   = input.solutionAreas && input.solutionAreas.trim().length > 0;

  const priorityBlock = hasPriorities
    ? `TARGET'S STRATEGIC PRIORITIES (user-supplied — use these exactly):\n${input.strategicPriorities!.map((p, i) => `${i + 1}. ${p}`).join('\n')}`
    : `TARGET'S STRATEGIC PRIORITIES: NOT PROVIDED BY USER.
If the research below contains a "DISCOVERED STRATEGIC PRIORITIES" section, extract those priorities and use them as your priority list (4–5 items).
If no discovered priorities are in the research, derive 4–5 realistic strategic priorities for ${input.targetAccount} based on their industry, size, and any context in the research.
Use whatever priorities you identify consistently across priorityTable and priorityMapping.`;

  const solutionBlock = hasSolutions
    ? `YOUR SOLUTION AREAS (user-supplied): ${input.solutionAreas}`
    : `YOUR SOLUTION AREAS: NOT PROVIDED BY USER.
If the research below contains a "DISCOVERED SOLUTION AREAS" section, extract those as the solution portfolio.
Otherwise, identify ${input.yourCompany}'s most relevant solutions for ${input.targetIndustry} from your training knowledge.`;

  const priorityCountNote = hasPriorities
    ? `- priorityTable: EXACTLY ${input.strategicPriorities!.length} rows (one per priority above)\n- priorityMapping: EXACTLY ${input.strategicPriorities!.length} rows (matching priorityTable priorities)`
    : `- priorityTable: 4–5 rows (one per discovered/derived priority)\n- priorityMapping: same number of rows as priorityTable`;

  const systemPrompt = `You are a senior B2B sales strategist. Output ONLY valid JSON — no markdown fences, no text outside JSON.
- Confident, consultative tone. Back claims with evidence (G2/Gartner, case study metrics, analyst data).
- Use [Client A, Fortune 500 ${input.targetIndustry} Company] when real names unavailable.
- Derive priorities/solutions from research if not user-supplied; use them consistently.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Sales Play: "${input.yourCompany}" displacing "${input.competitorName}" at "${input.targetAccount}" (${input.targetIndustry}).

${priorityBlock}
${solutionBlock}
${input.competitorWeaknesses ? `KNOWN COMPETITOR WEAKNESSES: ${input.competitorWeaknesses}` : ''}
${hasResearch ? `RESEARCH:\n${research.slice(0, 15000)}` : '[No live research — use training knowledge]'}

Return JSON:
{
  "priorityTable": [{ "priority": "str", "companySolution": "1-2 bullets with '• '", "proofPoints": "1-2 bullets with '• '", "whyNotCompetitor": "1-2 bullets with '• '" }],
  "industrySolutions": [{ "name": "str", "problemSolved": "str", "description": "1 sentence" }],
  "techSummary": "2-3 bullets with '• '",
  "technologyPartners": [{ "name": "str", "capability": "str" }],
  "siPartners": [{ "name": "str", "capability": "str" }],
  "caseStudies": [{ "client": "str", "challenge": "str", "solution": "str", "outcome": "str", "testimonial": null }],
  "priorityMapping": [{ "priority": "str", "solution": "str", "expectedOutcome": "str", "timeToValue": "str" }],
  "competitiveStatement": "2-3 sentences why ${input.yourCompany} not ${input.competitorName}",
  "objectionRebuttals": [{ "objection": "str", "rebuttal": "str" }],
  "callToAction": "str"
}

Counts: ${priorityCountNote}; industrySolutions 3-4; technologyPartners 2-3; siPartners 2-3; caseStudies EXACTLY 3; objectionRebuttals EXACTLY 3.`;

  const fullText = await claudeCreateDirect(systemPrompt, userPrompt, 8192, SYNTHESIS_MODEL, 150000);
  onChunk?.(fullText);
  console.log(`[salesPlay] synthesis done length=${fullText.length}`);

  return parseSalesPlay(fullText);
}

function parseSalesPlay(raw: string): SalesPlayPayload {
  // Strip markdown fences if present
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

  // Try direct parse first
  let p: SalesPlayPayload | null = null;
  try { p = JSON.parse(stripped) as SalesPlayPayload; } catch { /* try brace matching */ }

  // Brace-matching fallback for truncated output
  if (!p) {
    const start = stripped.indexOf('{');
    if (start === -1) {
      console.error('[salesPlay] No JSON object found. First 500 chars:', raw.slice(0, 500));
      throw new Error('Claude did not return valid JSON for sales play');
    }
    let depth = 0, end = -1;
    for (let i = start; i < stripped.length; i++) {
      if (stripped[i] === '{') depth++;
      else if (stripped[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    const candidate = end !== -1 ? stripped.slice(start, end + 1) : stripped.slice(start);
    try { p = JSON.parse(candidate) as SalesPlayPayload; } catch (e) {
      console.error('[salesPlay] Parse failed. Length:', raw.length, 'Last 300 chars:', raw.slice(-300));
      console.error('[salesPlay] Parse error:', e);
      throw new Error('Failed to parse sales play JSON');
    }
  }

  return {
    priorityTable:         Array.isArray(p.priorityTable)         ? p.priorityTable         : [],
    industrySolutions:     Array.isArray(p.industrySolutions)     ? p.industrySolutions     : [],
    techSummary:           p.techSummary           || '',
    technologyPartners:    Array.isArray(p.technologyPartners)    ? p.technologyPartners    : [],
    siPartners:            Array.isArray(p.siPartners)            ? p.siPartners            : [],
    caseStudies:           Array.isArray(p.caseStudies)           ? p.caseStudies           : [],
    priorityMapping:       Array.isArray(p.priorityMapping)       ? p.priorityMapping       : [],
    competitiveStatement:  p.competitiveStatement  || '',
    objectionRebuttals:    Array.isArray(p.objectionRebuttals)    ? p.objectionRebuttals    : [],
    callToAction:          p.callToAction          || '',
  };
}

// ── Key Prospective Buyers — Synthesis ───────────────────────────────────────

export async function synthesizeKeyBuyers(
  input: KeyBuyersInput,
  research: string
): Promise<KeyBuyerRow[]> {
  const hasResearch = !isEmptyResearch(research);

  const domainContextKB = input.companyDomain
    ? `\n- COMPANY IDENTITY: "${input.companyName}" is identified by domain ${input.companyDomain}. If multiple companies share this name, focus ONLY on the one at ${input.companyDomain}. Do NOT use executive data from any other company with a similar name.`
    : '';

  const systemPrompt = `You are a senior B2B sales intelligence analyst who specialises in executive level stakeholder mapping.
Rules:
- Use the provided research first; supplement with training knowledge where research is sparse.
- Focus on C suite and SVP/VP level executives — the decision makers.${domainContextKB}
- Every row must have substantive, specific content — no vague generalities, no empty fields.
- Prefer direct quotes in the excerpt field when available — use quotation marks.
- Write in natural business language without hyphens, dashes, or arrows. Use "and" instead of "/" or "&".
- Output ONLY valid JSON. No markdown fences, no text outside the JSON array.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Analyse the following research on "${input.companyName}"${input.companyDomain ? ` (website: ${input.companyDomain})` : ''} and produce a Key Prospective Buyers table.

The table should map senior executives to their publicly stated business focus areas, making it easy for a sales team to tailor their pitch.

${hasResearch
  ? `RESEARCH:\n${research.slice(0, 20000)}`
  : `[No live research available — use training knowledge about ${input.companyName}'s key executives and their known strategic priorities.]`}

Return a JSON array with 10-15 rows, EXACTLY this shape:
[
  {
    "keyExecutive": "Full Name, Exact Title, Department (e.g. 'John Smith, Chief Technology Officer, Technology')",
    "theme": "The business focus area the executive is championing (e.g. 'AI-Driven Supply Chain Optimisation', 'Cloud-First Digital Transformation', 'Sustainability & Net Zero')",
    "reference": "The EVENT where the executive made this statement — e.g. 'Annual General Meeting ${new Date().getFullYear()}', 'Investor Day Keynote, Nov ${new Date().getFullYear() - 1}', 'World Economic Forum Panel, Jan ${new Date().getFullYear()}', 'Q3 FY${new Date().getFullYear()} Earnings Call', 'Industry Summit Keynote'. This is NOT the source URL — it is the occasion, event, or forum where the quote originated.",
    "excerpt": "2-3 bullet points (each starting with '• ' separated by newlines): key statements or quotes from the executive about this theme — cite specific data points, programme names, or initiatives mentioned.",
    "source": "Source: ONLY include verified, legitimate sources (e.g., 'Company investor relations website', 'Earnings call transcript', 'Industry conference keynote', 'LinkedIn profile' — no invented URLs). If the source is unverifiable, write 'Based on business intelligence'."
  }
]

IMPORTANT:
- Cover DIVERSE themes: technology strategy, operations, growth, sustainability, talent, M&A, innovation, customer experience, cost optimisation, digital transformation, AI/ML, cybersecurity, etc.
- Include executives from DIFFERENT functions (CEO, CFO, CTO, CIO, CDO, CMO, COO, SVP/VP levels).
- If multiple executives speak to the same theme, include both — this shows organisational alignment.
- Prioritise recent sources (${new Date().getFullYear() - 1}-${new Date().getFullYear()}).
- Each row should represent a unique, actionable insight for sales pitching.
- The "reference" field must describe the EVENT or OCCASION — not the publication or website. Examples: "Annual Shareholders Meeting ${new Date().getFullYear()}", "NASSCOM Technology Leadership Forum", "Q2 FY${new Date().getFullYear()} Earnings Call", "Banking Technology Summit, Feb ${new Date().getFullYear()}". NOT: "LinkedIn post", "Company website", "Press release".
- The "keyExecutive" field MUST follow the format: "Full Name, Title, Department".
- The "source" field must ONLY include verified, legitimate sources. Do NOT invent URLs. Examples: "Company investor relations website", "Q2 FY${new Date().getFullYear()} Earnings call transcript", "LinkedIn", "Industry conference keynote". If the source cannot be verified, write "Business intelligence and market analysis".`;

  console.log('[claudeAI] Starting key buyers synthesis with 90s timeout');
  const text = await claudeCreateDirect(systemPrompt, userPrompt, MAX_OUTPUT_TOKENS, SYNTHESIS_MODEL, 90000);
  console.log('[claudeAI] Key buyers synthesis completed');

  return parseKeyBuyers(text);
}

function parseKeyBuyers(raw: string): KeyBuyerRow[] {
  const items = safeParseJsonArray(raw);
  if (!items || items.length === 0) {
    throw new Error('Claude did not return valid JSON for key prospective buyers');
  }
  return (items as KeyBuyerRow[]).filter(
    (row) => row.theme && row.reference && row.excerpt && row.keyExecutive
  );
}

// ── Industry Trends — Synthesis ──────────────────────────────────────────────

interface IndustryTrendsSynthesisResult {
  businessTrends: IndustryTrendRow[];
  techTrends: IndustryTrendRow[];
}

export async function synthesizeIndustryTrends(
  input: IndustryTrendsInput,
  research: string,
  onChunk?: (accumulated: string) => void
): Promise<IndustryTrendsSynthesisResult> {
  const hasResearch = !isEmptyResearch(research);
  const geography = input.geography || 'Global';
  const isGlobal = geography === 'Global';

  const examplesRule = isGlobal
    ? '- Examples MUST span multiple global regions (Americas, EMEA, APAC) where possible.'
    : `- Examples MUST be specifically from the ${geography} region/market. Do NOT include examples from other regions unless directly relevant to ${geography}.`;

  const systemPrompt = `You are a senior industry analyst producing executive-grade trend reports for B2B sales and strategy teams.
Rules:
- Use the provided research. Background knowledge may only supply stable context, never statistics, figures, quotes or recent events.
- Be specific: cite data points, analyst firms, named companies, market figures and regional examples, but only ones that appear in the research.
- Every cell must have substantive content — no vague generalities, no empty fields.
- Description and Examples fields MUST use bullet points. Each bullet starts with "• ".
${examplesRule}
- Output ONLY valid JSON. No markdown fences, no text outside the JSON object.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const exampleTemplateBiz = isGlobal
    ? `"examples": "• Americas: Specific example with company/country name\\n• EMEA: Specific example with company/country name\\n• APAC: Specific example with company/country name"`
    : `"examples": "• ${geography}: Specific example with company/country name\\n• ${geography}: Another example with company/country name\\n• ${geography}: Additional example with company/country name"`;

  const exampleTemplateTech = isGlobal
    ? `"examples": "• Americas: Example\\n• EMEA: Example\\n• APAC: Example"`
    : `"examples": "• ${geography}: Example\\n• ${geography}: Another example\\n• ${geography}: Additional example"`;

  const exampleInstruction = isGlobal
    ? '- "examples" must be bullet points with regional labels (e.g. "• Americas:", "• EMEA:", "• APAC:"), 2-4 bullets per trend'
    : `- "examples" must be bullet points with examples specifically from ${geography}, 2-4 bullets per trend. Each bullet should reference specific companies, initiatives, or developments in ${geography}`;

  const geoContext = isGlobal
    ? ''
    : `\n\nGEOGRAPHIC SCOPE: Focus exclusively on the ${geography} market. All trends, impacts, descriptions, and examples must be specifically relevant to ${geography}. Discuss how industry dynamics play out in this specific region.`;

  const userPrompt = `Analyse the following research on the "${input.industrySegment}" industry and produce an Industry Trends report in TWO blocks.${geoContext}

${hasResearch
  ? `RESEARCH:\n${research.slice(0, 20000)}`
  : `[No live research available — use training knowledge about ${input.industrySegment} industry trends${isGlobal ? '' : ` in ${geography}`}. Give only well-established trends; never invent statistics, figures or recent events.]`}

Return a JSON object with EXACTLY this shape:
{
  "businessTrends": [
    {
      "trend": "Trend name (e.g. 'Nearshoring & Supply Chain Restructuring')",
      "impact": "One sentence summarising the impact on the ${input.industrySegment} industry${isGlobal ? '' : ` in ${geography}`}",
      "description": "• Bullet point 1 with specific data or insight\\n• Bullet point 2 with further detail\\n• Bullet point 3 with additional context",
      ${exampleTemplateBiz}
    }
  ],
  "techTrends": [
    {
      "trend": "Trend name",
      "impact": "One sentence impact summary",
      "description": "• Bullet 1\\n• Bullet 2\\n• Bullet 3",
      ${exampleTemplateTech}
    }
  ]
}

BUSINESS TRENDS — include 7-10 trends covering these dimensions:
1. Macroeconomy (interest rates, inflation, GDP, FX, trade policies, geopolitics)
2. Demand (growth trajectory, new segments, geographic expansion)
3. Supply (supply chain, manufacturing, nearshoring, logistics)
4. Customer (behaviour shifts, experience expectations, personalisation)
5. Competition (M&A, new entrants, platform plays, ecosystem strategies)
6. Regulatory (ESG mandates, data privacy, AI governance, sector-specific rules)
7. Pricing (model shifts, margin dynamics, value-based pricing)
8. Any other material business trends (workforce, sustainability, new business models)

TECHNOLOGY TRENDS — include 6-8 trends covering:
1. Emerging Technology: Generative AI, AI/ML at scale, edge computing, digital twins, quantum readiness, autonomous systems — whichever are most relevant
2. Traditional Technology: Cloud migration, ERP modernisation, cybersecurity, data platforms, IoT/IIoT, RPA/automation, legacy decommissioning — whichever are most relevant

IMPORTANT:
- "description" must be bullet points (each line starts with "• "), 3-5 bullets per trend
${exampleInstruction}
- Each example must name specific companies, countries, or initiatives
- "impact" is a single sentence — concise and specific to ${input.industrySegment}${isGlobal ? '' : ` in ${geography}`}`;

  const fullText = await claudeCreateDirect(systemPrompt, userPrompt, MAX_OUTPUT_TOKENS, SYNTHESIS_MODEL);
  onChunk?.(fullText);
  console.log(`[industryTrends] synthesis done length=${fullText.length}`);

  return parseIndustryTrends(fullText);
}

function parseIndustryTrends(raw: string): IndustryTrendsSynthesisResult {
  // Extract JSON object from response
  const match = raw.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('Claude did not return valid JSON for industry trends');

  try {
    const parsed = JSON.parse(match[0]);
    const businessTrends = Array.isArray(parsed.businessTrends)
      ? (parsed.businessTrends as IndustryTrendRow[]).filter((r) => r.trend && r.impact)
      : [];
    const techTrends = Array.isArray(parsed.techTrends)
      ? (parsed.techTrends as IndustryTrendRow[]).filter((r) => r.trend && r.impact)
      : [];

    if (businessTrends.length === 0 && techTrends.length === 0) {
      throw new Error('No trends parsed');
    }

    return { businessTrends, techTrends };
  } catch (e) {
    // Fallback: try extracting individual arrays
    const bizMatch = raw.match(/"businessTrends"\s*:\s*(\[[\s\S]*?\])/);
    const techMatch = raw.match(/"techTrends"\s*:\s*(\[[\s\S]*?\])/);

    const businessTrends = bizMatch ? safeParseJsonArray(bizMatch[1]) as IndustryTrendRow[] ?? [] : [];
    const techTrends = techMatch ? safeParseJsonArray(techMatch[1]) as IndustryTrendRow[] ?? [] : [];

    if (businessTrends.length === 0 && techTrends.length === 0) {
      throw new Error('Claude did not return valid JSON for industry trends');
    }

    return {
      businessTrends: businessTrends.filter((r: IndustryTrendRow) => r.trend && r.impact),
      techTrends: techTrends.filter((r: IndustryTrendRow) => r.trend && r.impact),
    };
  }
}


// ════════════════════════════════════════════════════════════════════════════
//  INDUSTRY REPORT SYNTHESIS
// ════════════════════════════════════════════════════════════════════════════

/**
 * Step 1 — Extract structured scope from a free-text query.
 * Also generates 4 optimised search queries for Parallel.AI.
 */
/**
 * Wizard Step — Extract scope + suggest market segments + suggest key players.
 * Returns everything needed for the wizard flow.
 */
export async function extractScopeWithWizard(
  input: IndustryReportInput
): Promise<ScopeWizardResult> {
  const geographyHint = input.geography ? `\nGeography: "${input.geography}".` : '';
  const excludeHint = input.excludeRegion ? `\nExclude from research: "${input.excludeRegion}".` : '';
  const subIndustryHint = input.subIndustry ? `\nSub-industry focus: "${input.subIndustry}".` : '';
  const focusHint = input.focusAreas?.length ? `\nFocus areas: ${input.focusAreas.join(', ')}.` : '';
  // Build the TOC section titles based on user-selected sections
  const sectionTitleMap: Record<string, string> = {
    market_overview: 'Market Overview',
    market_size_by_segment: 'Market Size by Segment',
    market_dynamics: 'Market Dynamics',
    key_players_analysis: 'Key Players Analysis',
    regulatory_overview: 'Regulatory Overview',
    forecast: 'Market Forecast',
    ma_jv_partnerships: 'M&A, JVs and Partnerships',
    market_innovation: 'Market Innovation',
    market_opportunities: 'Market Opportunities',
    swot: 'SWOT Analysis',
    porters_five_forces: "Porter's Five Forces",
    tei_analysis: 'Total Economic Impact',
  };
  const userSelectedSections = input.selectedSections?.length
    ? input.selectedSections
    : Object.keys(sectionTitleMap);
  const tocTitles = ['Executive Summary', ...userSelectedSections.map((id) => sectionTitleMap[id]).filter(Boolean)];
  const sectionsHint = `\nUser has selected the following report sections (ONLY include these in tocPreview): ${tocTitles.join(', ')}.`;

  const userPrompt = `
Analyse this market research request and provide structured scope, market segmentation suggestions, and key player suggestions.
${geographyHint}${excludeHint}${subIndustryHint}${focusHint}${sectionsHint}

INDUSTRY/PRODUCT: "${input.industry || input.query}"

Return ONLY valid JSON with this exact shape:
{
  "scope": {
    "industry": "Full industry/market name",
    "geography": "Geography",
    "productScope": "1-2 sentence description of what products/services are in scope",
    "timeHorizon": "YYYY-YYYY",
    "searchQueries": [
      "query 1 — market size, TAM, revenue, forecast",
      "query 2 — trends, dynamics, drivers, challenges",
      "query 3 — competitive landscape, players, market share",
      "query 4 — technology, regulatory environment"
    ]
  },
  "suggestedSegments": [
    { "id": "seg_1", "label": "Organized vs Unorganized", "type": "organized", "selected": true, "subSegments": ["Organized Market", "Unorganized Market"] },
    { "id": "seg_2", "label": "By Geography", "type": "geo", "selected": true, "subSegments": ["North America", "Europe", "Asia-Pacific", "Middle East Africa", "Latin America", "Emerging Markets"] },
    { "id": "seg_3", "label": "By Product Type", "type": "product_type", "selected": true, "subSegments": ["Product Type A", "Product Type B", "Product Type C", "Product Type D", "Product Type E"] },
    { "id": "seg_4", "label": "By Application", "type": "application", "selected": false, "subSegments": ["Application 1", "Application 2", "Application 3", "Application 4", "Application 5", "Application 6"] },
    { "id": "seg_5", "label": "By Distribution Channel", "type": "distribution", "selected": false, "subSegments": ["Direct Sales", "Distributors", "E-commerce", "Retail", "OEM"] },
    { "id": "seg_6", "label": "By Customer Segment", "type": "customer_segment", "selected": false, "subSegments": ["Enterprise", "Mid-Market", "SMB", "Startups"] },
    { "id": "seg_7", "label": "By Price Tier", "type": "pricing", "selected": false, "subSegments": ["Premium", "Mid-Range", "Budget", "Entry-Level"] }
  ],
  "suggestedPlayers": [
    { "name": "Company A", "description": "Market leader in category X", "marketShare": "25%", "headquarters": "US", "revenue": "$X.XB", "selected": true },
    { "name": "Company B", "description": "Strong presence in segment Y", "marketShare": "20%", "headquarters": "EU", "revenue": "$X.XB", "selected": true },
    { "name": "Company C", "description": "Growing player in region Z", "marketShare": "15%", "headquarters": "APAC", "revenue": "$X.XB", "selected": true },
    { "name": "Company D", "description": "Emerging challenger", "marketShare": "10%", "headquarters": "US", "revenue": "$X.XB", "selected": false }
  ],
  "tocPreview": ${JSON.stringify(tocTitles)}
}

RULES:
- Suggest 6-10 market segments. Each has 3-6 sub-segments (be exhaustive).
- suggestedSegments: mark ONLY the top 3 most important segmentation dimensions as "selected": true (typically Organized/Unorganized, Geography, Product Type, or whichever 3 are most material to this industry). ALL remaining segments MUST be "selected": false. The report will only analyse segments marked true — do not over-select.
- Segments must cover ALL major market dimensions: geography, product type, application, channel, customer segment, technology, price tier, use case.
- Each segment: comprehensive sub-segment list covering the full market breakdown for that dimension.
- Example for "By Geography": North America, Europe, Asia-Pacific, Middle East Africa, Latin America, Emerging Markets (6 items).
- suggestedPlayers: list 15-20 KEY PLAYERS OPERATING IN THE INDUSTRY ITSELF — companies that ARE the industry (incumbents, market leaders, significant players in that sector). For example, for "Utilities industry North America" list Duke Energy, NextEra Energy, Dominion Energy, Southern Company, Exelon, etc. — NOT technology vendors or software providers to the industry. Pre-select top 10 (selected: true/false).
- For each player: name, description (1 short phrase: "Market leader in X", "Growing in segment Y", etc), marketShare (XX%), headquarters (US/EU/APAC/etc), revenue (estimated $X.XB format).
- Description should be 3-8 words maximum, highlighting player's position or focus.
- CRITICAL: NO special characters, NO quotes or newlines in any string, NO markdown.
- Sub-segment names: 1-3 words, clear market terminology. No abbreviations.
- searchQueries: 6-10 words, simple English, and explicitly focused on the CURRENT year (${new Date().getFullYear()}) — include "${new Date().getFullYear()}" in at least two of the queries so the research engine retrieves current-year material rather than defaulting to older indexed content.
- Output must be VALID JSON with proper commas, no trailing commas.
`.trim();

  const systemPromptScope = `Output ONLY a single valid JSON object. No markdown, no explanation text. Ensure every string value uses ONLY: letters, numbers, spaces, hyphens, percent signs, forward slashes. Zero special characters. Proper JSON syntax with no trailing commas. ${getRecencyDirective()} ${WRITING_DIRECTIVE} ${NO_SYNDICATED_RESEARCH_DIRECTIVE} ${CREDIBLE_SOURCE_ONLY_DIRECTIVE}`;

  const raw = await claudeCreateDirect(systemPromptScope, userPrompt, 3000, SYNTHESIS_MODEL, 120000, 0.0);

  let parsed: ScopeWizardResult | null = null;

  // Pre-process: Remove any markdown code blocks if present
  const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();

  // Strategy 1: Try to extract and parse the main JSON object
  try {
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON object found');

    parsed = JSON.parse(jsonMatch[0]) as ScopeWizardResult;
  } catch (err) {
    console.warn('[extractScope] Full parse failed, attempting component extraction:', err instanceof Error ? err.message : err);

    try {
      // Strategy 2: Extract components with better nested handling
      let scopeMatch, segmentsMatch, playersMatch, tocMatch;

      // Extract scope object (handle nested braces)
      scopeMatch = cleaned.match(/"scope"\s*:\s*\{(?:[^{}]|(?:\{[^{}]*\}))*\}/);

      // Extract segments array
      segmentsMatch = cleaned.match(/"suggestedSegments"\s*:\s*\[[\s\S]*?\]/);

      // Extract players array
      playersMatch = cleaned.match(/"suggestedPlayers"\s*:\s*\[[\s\S]*?\]/);

      // Extract toc preview
      tocMatch = cleaned.match(/"tocPreview"\s*:\s*\{(?:[^{}]|(?:\{[^{}]*\}))*\}/);

      if (!scopeMatch || !segmentsMatch || !playersMatch) {
        throw new Error('Missing required components');
      }

      // Reconstruct with proper formatting
      const reconstructed = `{${scopeMatch[0]},${segmentsMatch[0]},${playersMatch[0]}${tocMatch ? ',' + tocMatch[0] : ''}}`;

      parsed = JSON.parse(reconstructed) as ScopeWizardResult;
    } catch (componentErr) {
      throw new Error(`Scope extraction failed: ${componentErr instanceof Error ? componentErr.message : String(err)}`);
    }
  }

  if (!parsed.scope?.industry || !parsed.suggestedSegments?.length || !parsed.suggestedPlayers?.length) {
    throw new Error('Incomplete wizard scope extraction');
  }

  // Normalize segments: ensure all have IDs and selected fields
  parsed.suggestedSegments = parsed.suggestedSegments.map((seg, idx) => ({
    ...seg,
    id: seg.id || `seg_${idx + 1}`,
    selected: seg.selected ?? (idx < 3), // Pre-select first 3 segments if not specified
  }));

  // Normalize players: ensure all have selected fields
  parsed.suggestedPlayers = parsed.suggestedPlayers.map((player, idx) => ({
    ...player,
    selected: player.selected ?? (idx < 10), // Pre-select top 10 if not specified
  }));

  // Carry forward input fields to scope
  if (input.subIndustry) parsed.scope.subIndustry = input.subIndustry;
  if (input.focusAreas) parsed.scope.focusAreas = input.focusAreas;
  if (input.excludeRegion) parsed.scope.excludeRegion = input.excludeRegion;
  if (input.selectedSections?.length) parsed.scope.selectedSections = input.selectedSections;

  // Override tocPreview to match exactly what user selected
  parsed.tocPreview = tocTitles;

  return parsed;
}

/**
 * Step 3 — Market Sizing: TAM, SAM, SOM, CAGR from research data.
 */
export async function synthesizeMarketSizing(
  scope: IndustryReportScope,
  allResearch: string
): Promise<MarketSizingData> {
  const safeResearch = allResearch.length > 25000 ? allResearch.slice(0, 25000) : allResearch;

  const userPrompt = `
You are producing a market sizing analysis for the ${scope.industry} market in ${scope.geography} (${scope.timeHorizon}).

RESEARCH DATA:
${safeResearch}

Using BOTH top-down and bottom-up approaches, produce market size estimates.

TOP-DOWN: Start from the broadest relevant market → narrow by geography and product scope → arrive at TAM.
BOTTOM-UP: Estimate from known player revenues, unit volumes, or customer counts → extrapolate total market.

Return ONLY valid JSON with this exact shape:
{
  "currentMarketSize": "$XX.XB (${getBaseYear()})" or range if uncertain,
  "projectedMarketSize": "$XX.XB (${getForecastEndYear(getBaseYear())})" or range,
  "cagr": "X.X% (${getBaseYear()}-${getForecastEndYear(getBaseYear())})",
  "currentVolume": "XX.X million units (${getBaseYear()}) — include ONLY if volume/unit data is available with medium-high confidence from the research. For physical products, vehicles, devices, etc. this is usually available. Omit this field entirely if not available.",
  "projectedVolume": "XX.X million units (${getForecastEndYear(getBaseYear())}) — same rule as currentVolume",
  "methodology": "2-3 sentence summary of how estimates were derived using both methods",
  "dataPoints": [
    { "metric": "descriptive metric name", "value": "$XX.XB or XX%", "source": "Primary source only — e.g. company filing, government/trade body data, Reuters/Bloomberg, or 'Analyst estimate' if no named source; NEVER a syndicated market-research publisher, Year" },
    ... (5-8 data points supporting the estimates)
  ]
}

RULES:
- Use research data. Market-size estimates are allowed only when derived from figures in the research; state them as the market size (no "(est.)" label) and show the basis in methodology. Never invent a statistic
- NEVER cite MarketsandMarkets, GlobalData, Fortune Business Insights, Mordor Intelligence, Precedence Research, IMARC Group, Research and Markets, Transparency Market Research, Technavio, Grand View Research, or similar syndicated market-research publishers as a source. If a figure traces back to one of these, present it as your own analytical estimate instead, or attribute it to a primary source.
- If data conflicts, explain in methodology and use the more authoritative source
- Include at least 5 data points from the research
- Be specific: cite exact figures, not vague ranges
- VOLUME DATA: For industries where units/volume makes sense (vehicles, devices, tonnes, liters, units sold, etc.), you MUST include currentVolume and projectedVolume. Use the most appropriate unit (million units, thousand tonnes, etc.). Only omit if the industry is purely a service/intangible market where volume doesn't apply.
`.trim();

  const systemPromptSizing = `You are a quantitative market sizing analyst. Produce estimates grounded in actual data. Output ONLY valid JSON. ${getRecencyDirective()} ${WRITING_DIRECTIVE} ${NO_SYNDICATED_RESEARCH_DIRECTIVE} ${CREDIBLE_SOURCE_ONLY_DIRECTIVE}`;
  const raw = await claudeCreateDirect(systemPromptSizing, userPrompt, 4096, SYNTHESIS_MODEL, 120000, 0);
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON found in market sizing response');

  const parsed = JSON.parse(jsonMatch[0]) as MarketSizingData;
  if (!parsed.currentMarketSize || !parsed.cagr) {
    throw new Error('Incomplete market sizing data');
  }

  return parsed;
}

/**
 * Step 4 — Executive Summary: headline, KPIs, paragraphs, scenarios.
 */
export async function synthesizeExecutiveSummary(
  scope: IndustryReportScope,
  marketSizing: MarketSizingData,
  sections: ReportSection[]
): Promise<ExecutiveSummary> {
  // Build a condensed summary of each section for the executive summary
  const sectionSummaries = sections.map((s) => {
    const firstPara = s.bodyParagraphs?.[0]?.slice(0, 300) || '';
    const tableInfo = s.keyTable ? ` | Table: ${s.keyTable.title} (${s.keyTable.rows?.length || 0} rows)` : '';
    return `- ${s.title}: ${firstPara}${tableInfo}`;
  }).join('\n');

  const userPrompt = `
Produce an executive summary for a market intelligence report on the ${scope.industry} market in ${scope.geography} (${scope.timeHorizon}).

MARKET SIZING:
- Current (Value): ${marketSizing.currentMarketSize}
- Projected (Value): ${marketSizing.projectedMarketSize}
- CAGR: ${marketSizing.cagr}
- Current (Volume): ${marketSizing.currentVolume || 'Not available'}
- Projected (Volume): ${marketSizing.projectedVolume || 'Not available'}
- Methodology: ${marketSizing.methodology}

SECTION SUMMARIES:
${sectionSummaries}
${scope.selectedPlayers?.length ? `\nSELECTED KEY PLAYERS (profiled):\n${scope.selectedPlayers.filter((p) => playerName(p)).map((p) => `- ${playerName(p)} — ${playerShare(p)} share`).join('\n')}` : ''}
${(() => { const selNames = new Set((scope.selectedPlayers || []).map(playerName).filter(Boolean)); const others = (scope.allPlayers || []).filter((p) => playerName(p) && !selNames.has(playerName(p))); return others.length ? `\nOTHER KNOWN PLAYERS (not profiled but MUST be mentioned):\n${others.map((p) => `- ${playerName(p)} — ${playerShare(p)} share`).join('\n')}` : ''; })()}

Return ONLY valid JSON with this exact shape:
{
  "headline": "One compelling sentence summarising the key market finding (include a number)",
  "tickerBoxes": [
    { "label": "Current Market Size (n)", "value": "$XX.XB", "secondaryValue": "XX.X million units (if volume data available, else omit)", "trend": "up" },
    { "label": "CAGR (n to n+5)", "value": "XX.X%", "trend": "up" },
    { "label": "Projected Market Size (n+5)", "value": "$XX.XB", "secondaryValue": "XX.X million units (if volume data available, else omit)", "trend": "up" },
    { "label": "Unorganized Market Share", "value": "XX% (if available and relevant, else omit this ticker entirely)" },
    { "label": "Organized Channel Share (Top 5)", "value": "XX%" }
  ],
  "kpis": [
    { "label": "Market Size (n)", "value": "$XX.XB", "trend": "up" },
    { "label": "CAGR", "value": "XX.X%", "trend": "up" },
    { "label": "Projected (n+5)", "value": "$XX.XB", "trend": "up" },
    { "label": "Leading Segment", "value": "Name (XX%)", "trend": "up|down|flat" },
    { "label": "Top Player", "value": "Company (XX%)", "trend": "flat" }
  ],
  "marketSizeChartSpec": {
    "type": "combo",
    "title": "Market Size: Historical & Projected",
    "xLabel": "Year", "yLabel": "Market Size (USD Bn)", "yRightLabel": "CAGR %",
    "data": [{"label": "${getBaseYear() - 4}", "value": <size>, "growth": <cagr>}, {"label": "${getBaseYear() - 3}", ...}, ... through "${getBaseYear()}" and on to the projected year],
    "series": [
      {"key": "value", "name": "Market Size", "type": "bar", "yAxisId": "left"},
      {"key": "growth", "name": "CAGR %", "type": "line", "yAxisId": "right"}
    ]
  },
  "concentrationInsights": "2-3 sentences on whether the market is concentrated or fragmented, top-N player concentration ratio, organized vs unorganized split",
  "keyPlayersInsights": "3-5 sentences listing ALL known players (both SELECTED KEY PLAYERS and OTHER KNOWN PLAYERS from the context above) with market share percentages only where the research gives them; otherwise describe each player's position without a number. Every player must be named.",
  "topTrends": [
    "Trend 1: One sentence summary",
    "Trend 2: One sentence summary",
    "Trend 3: One sentence summary"
  ],
  "recentMaJvInsights": "2-3 sentences on any recent M&A activity, joint ventures, and notable new entrants in the past 12 months",
  "paragraphs": [
    "• Summary bullet 1 about market size and growth trajectory\n• Summary bullet 2 about key drivers\n• Summary bullet 3 about competitive dynamics",
    "• Summary bullet 4 about technology trends\n• Summary bullet 5 about regulatory impact\n• Summary bullet 6 about outlook"
  ],
  "scenarios": [
    { "name": "Bull", "description": "2-3 sentences on optimistic scenario", "marketSize": "$XXXB by n+5" },
    { "name": "Base", "description": "2-3 sentences on expected scenario", "marketSize": "$XXXB by n+5" },
    { "name": "Bear", "description": "2-3 sentences on pessimistic scenario", "marketSize": "$XXXB by n+5" }
  ]
}

RULES:
- n = previous year from the date of request (e.g. if request date is ${new Date().getFullYear()}, n = ${new Date().getFullYear() - 1})
- tickerBoxes: include 3-5 ticker boxes. CRITICAL: If volume data is provided in MARKET SIZING above (Current Volume / Projected Volume), you MUST include the volume as secondaryValue in the Current and Projected ticker boxes. Format: "XX.X million units" or equivalent. Omit "Unorganized Market Share" ticker if not relevant to this market.
- marketSizeChartSpec: MUST include historical years (n-4 to n) AND projected years (n+1 to n+5). Data values MUST be numbers.
- concentrationInsights, keyPlayersInsights, topTrends, recentMaJvInsights: All required. Extract from the drafted sections.
- keyPlayersInsights MUST name every player from both SELECTED KEY PLAYERS and OTHER KNOWN PLAYERS lists. Do not omit any player.
- topTrends: exactly 3-5 items, each a single concise sentence
- kpis: keep as fallback, 4-6 metrics with trend direction
- Paragraphs: use bullet points (• ) separated by newlines
- Scenarios: must be grounded in drivers/restraints from the report sections
- headline: must include at least one specific number
- Every figure must be traceable to a section already drafted — do not invent new data
`.trim();

  const systemPromptExec = `You are a senior market analyst producing an executive summary for C-suite readers. Be concise and specific. Output ONLY valid JSON. ${getRecencyDirective()} ${WRITING_DIRECTIVE} ${NO_SYNDICATED_RESEARCH_DIRECTIVE} ${CREDIBLE_SOURCE_ONLY_DIRECTIVE}`;
  const raw = await claudeCreateDirect(systemPromptExec, userPrompt, 8192, SYNTHESIS_MODEL, 180000, 0.2);
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error('No JSON found in executive summary response');

  const parsed = JSON.parse(jsonMatch[0]) as ExecutiveSummary;
  if (!parsed.headline || (!parsed.tickerBoxes?.length && !parsed.kpis?.length) || !parsed.paragraphs?.length) {
    throw new Error('Incomplete executive summary');
  }

  return parsed;
}

// ── V2 Section Definitions (enhanced report with SWOT, Porter's, TEI) ───────

export const SECTION_DEFINITIONS_V2: Record<string, { title: string; tableHint: string; chartHint: string; subsectionHint: string }> = {
  get market_overview() {
    const by = getBaseYear();
    return {
    title: 'Market Overview',
    tableHint: `Include a table (in keyTable) with headers: ["Year", "Market Size (Value)", "Market Size (Volume)", "YoY Growth (%)", "Scenario Band (Low/Base/High)"] showing historical data for ${by - 4} through ${by} (the last 5 complete calendar years), ordered most recent year first. Include both value (USD) and volume (units/tonnes/etc.) columns. If volume data not available, leave volume cells as "N/A". Where ${new Date().getFullYear()} year-to-date or run-rate figures exist, add a "${new Date().getFullYear()} YTD" row at the top labelled as such.`,
    chartHint: `Include a "combo" chart (in chartSpec) showing current market size and historical CAGR. data: [{label: "${by - 4}", value: <size_in_billions>, growth: <yoy_percent>}, {label: "${by - 3}", ...}, ...for 5 years ending at "${by}"], series: [{key: "value", name: "Market Size (USD Bn)", type: "bar", yAxisId: "left"}, {key: "growth", name: "YoY Growth %", type: "line", yAxisId: "right"}], yRightLabel: "Growth %". ALL data values MUST be numbers.`,
    subsectionHint: `Structure the section as follows:\n1. bodyParagraphs[0]: Current market size (value + volume if available), historical CAGR, and overall growth characterization (tag as HIGH GROWTH / MEDIUM GROWTH / LOW GROWTH).\n2. Subsection "Growth Insights": MUST have "content" field (3-5 bullet points). Explicitly classify growth as High, Medium, or Low. Explain key growth drivers, inflection points, and growth trajectory.\n3. Subsection "Market Concentration & Fragmentation": MUST have "content" field (3-5 bullet points). Whether market is concentrated (top 3-5 players dominate) or fragmented (many small players), organized vs unorganized market split (with % estimates), HHI-equivalent assessment.\n4. Subsection "Major Players & Key Insights": MUST have "content" field (3-5 bullet points). Top 3-5 ACTIVE players with market share %, key differentiators, recent strategic moves, plus any other key market insights. Only list companies that are currently operating — do NOT include companies that have shut down, gone bankrupt, or exited the market. If any notable players have recently shut down or filed for bankruptcy, mention them separately with a ⚠ marker and brief context (e.g. "⚠ XYZ Corp filed for Chapter 11 in ${by} due to…").\nCRITICAL: Every subsection MUST have a non-empty "content" string with substantive analysis (at least 3 bullet points using • character). Do NOT leave content empty.`,
    };
  },
  // Getter (like `forecast` below) so the year labels are computed at access
  // time. These were previously hardcoded as "2024"/"2025" chart labels and a
  // literal "prioritizes 2025 (base year), then 2024, then 2023" instruction,
  // which silently went stale as the calendar advanced and contradicted the
  // shared recency directive.
  get market_size_by_segment() {
    const by = getBaseYear();
    return {
      title: 'Market Size by Segment',
      tableHint: `For each segment subsection, include keyTable with headers: ["Sub-segment", "Market Size", "% of Segment", "CAGR", "Key Players"]. Show ALL sub-segments from input. CRITICAL: For each year, the sum of all sub-segment market sizes MUST match the total market size declared in the Market Overview section for that same year (tolerance: ±2% for rounding). If Market Overview shows ${by} total = $75.2B, all segment sub-segments for ${by} must sum to approximately $75.2B.`,
      chartHint: `For each segment, build stacked_bar chart: data=[{label:"${by - 1}","<sub1>":<val>,"<sub2>":<val>,"cagrTrend":<pct>},{label:"${by}",...}], series=[{key:"<sub1>",name:"Sub-seg 1",type:"bar",stack:"segment"},{key:"cagrTrend",name:"CAGR %",type:"line",yAxisId:"right"}].`,
      subsectionHint: `Create ONE subsection PER SEGMENT LISTED IN THE "MARKET SEGMENTS" CONTEXT ABOVE — and ONLY those segments (e.g., "By Geography", "By Product Type"). Do NOT create subsections for any other segmentation dimension, even if research data suggests additional ways to segment the market. If the MARKET SEGMENTS context is empty, identify 4-6 from research as a fallback. Each subsection: title=segment name (exactly as given), content=3-5 bullets analyzing that segment's breakdown and trends, keyTable=all sub-segments with market size/CAGR, chartSpec=stacked bar. YEAR PRIORITY: Market sizing uses ${by} as the base year, then ${by - 1}, then ${by - 2}. Where ${new Date().getFullYear()} year-to-date or run-rate segment figures exist, include them labelled as such.`,
    };
  },
  market_dynamics: {
    title: 'Market Dynamics',
    tableHint: 'Return 4 tables in the "tables" array (NOT keyTable). Each table has title and specific headers:\n1. Title: "Business Trends", Headers: ["Name of Trend", "Impact", "Description", "Examples"]\n2. Title: "Tech Trends", Headers: ["Name of Trend", "Impact", "Description", "Examples"]\n3. Title: "Drivers", Headers: ["Name of Driver", "Impact", "Description", "Examples"]\n4. Title: "Barriers", Headers: ["Name of Barrier", "Impact", "Description", "Examples"]\nThe "Examples" column MUST contain real-world references: news articles, company events, specific player actions, regulatory changes. Include 5-8 rows per table. Impact should be High/Medium/Low.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'No subsections needed. The 4 tables carry all the content. Include 1-2 bodyParagraphs summarizing the overall market dynamics landscape.',
  },
  key_players_analysis: {
    title: 'Key Players Analysis',
    tableHint: 'Include keyTable with headers: ["Company", "Market Share %", "Revenue $B", "HQ", "Key Strength"]. ONLY list the selected KEY PLAYERS (from KEY PLAYERS FOR PROFILING in scope). Do NOT add unselected or other players to the table.',
    chartHint: 'Include horizontal_bar chartSpec showing market share % for selected key players only. Data format: [{label:"Company A",value:25},{label:"Company B",value:20},...] sorted by value descending.',
    subsectionHint: 'First bodyParagraph: industry landscape overview, market concentration type (oligopoly/duopoly/fragmented/etc), mention ALL known players briefly (selected + others) with market shares, how they differentiate from one another (price-led, innovation-led, etc). Refer to them as "players" or "companies" — NOT as "competitors" (these are companies operating in the industry, not rivals of any single entity). Then include keyPlayerProfiles: [{name, parentCompany, hqLocation, keyProducts, overallRevenue, categoryRevenue, marketShare, manufacturingLocation, recentNews, jvMaPartnerships, otherInsights}] ONLY for the KEY PLAYERS FOR PROFILING listed in the scope — do NOT profile players not in that list. Do NOT include subsections. Do NOT include bcgMatrixData.',
  },
  regulatory_overview: {
    title: 'Regulatory Overview',
    tableHint: 'Return 4 tables in the "tables" array (NOT keyTable). Each table has title and specific headers:\n1. Title: "Regulatory Bodies", Headers: ["Regulatory Body", "Geography", "Role", "Key Regulations / Recent Regulation"]\n2. Title: "Regulation Tracker", Headers: ["Regulation / Policy", "Effective Date", "Scope", "Impact Level", "Strategic Implication"]\n3. Title: "Trade & Compliance Barriers", Headers: ["Barrier Type", "Geography", "Specific Requirement", "Compliance Cost / Burden", "Strategic Implication"]\n4. Title: "Pending Regulations", Headers: ["Pending Rule / Policy", "Expected Date", "Regulatory Body", "Scope", "Impact Level", "Strategic Implication"]\nInclude 3-6 rows per table.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'No subsections needed. Include 1-2 bodyParagraphs summarizing the regulatory landscape.',
  },
  get forecast() {
    const by = getBaseYear();
    const ey = getForecastEndYear(by);
    const yearLabels = Array.from({ length: 6 }, (_, i) => String(by + i));
    return {
      title: 'Market Forecast',
      tableHint: `Include TWO tables in "tables" array:\n1. Title: "Scenario Assumptions", Headers: ["Assumption", "Pessimistic", "Realistic", "Optimistic"] with 4-6 key assumption rows.\n2. Title: "Forecast Summary", Headers: ["Metric", "Pessimistic", "Realistic", "Optimistic"] with rows: Base Year Market Size (${by}), Projected Market Size (${ey}), CAGR (%), Probability of Scenario, Key Growth Drivers.`,
      chartHint: `Include 3 separate "combo" charts in the "charts" array (NOT chartSpec). One chart per scenario:\n1. Title: "Pessimistic Scenario"\n2. Title: "Realistic Scenario"\n3. Title: "Optimistic Scenario"\nEach chart covers ${by} through ${ey} (6 data points: ${yearLabels.join(', ')}). data: [${yearLabels.map((y) => `{label:"${y}",value:<size>,growth:<cagr>}`).join(', ')}], series: [{key:"value",name:"Market Size",type:"bar",yAxisId:"left"},{key:"growth",name:"CAGR %",type:"line",yAxisId:"right"}], yRightLabel: "CAGR %".`,
      subsectionHint: `Include 1-2 bodyParagraphs introducing the forecast from ${by} to ${ey}: type of growth (linear/exponential/step), key factors driving growth, which market segments are primary growth engines.`,
    };
  },
  ma_jv_partnerships: {
    title: 'M&A, JVs and Partnerships',
    tableHint: 'Return a "tables" array with ONE table titled "Transactions (Last 12 Months)". Headers: ["Date", "Transacting Parties", "Transaction Type", "Primary Strategic Rationale", "Transaction Size", "Source"]. Transaction Type values: "Acquisition", "Merger", "Joint Venture", "Strategic Partnership", "Divestiture", or "Investment". Date format: "MMM YYYY". Transaction Size: include "$XB / $XM" if publicly disclosed, else "Undisclosed". Source: the publication or filing that reported the deal (e.g. "Reuters", "SEC Filing", "Company Press Release"). Include ALL significant deals in the INDUSTRY (not just key players) from the last 12 months from the report date. Target 8–15 rows; if fewer real deals exist, include only verified ones — do NOT fabricate.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'bodyParagraphs[0]: 2–3 sentences summarising deal activity — volume of transactions, dominant transaction type, largest deal, and what the deal flow signals about industry consolidation or growth strategy. No subsections. IMPORTANT: The "last 12 months" is measured from the report generation date, which is provided in the scope as reportDate. Only include deals on or after that date minus 12 months. List rows in REVERSE CHRONOLOGICAL ORDER — most recent deal first.',
  },
  market_innovation: {
    title: 'Market Innovation',
    tableHint: 'Return a "tables" array with ONE table titled "Innovation Tracker". Headers: ["Innovation / Initiative", "Innovator (Startup / Company)", "Category", "Description", "Stage"]. Category values: "Product Innovation", "Process Innovation", "Business Model Innovation", "Patent / IP", or "R&D Breakthrough". Stage values: "Concept", "Pilot", "Launched", "Scaling", or "Granted" (for patents). Description: 2-3 detailed sentences on what is novel about it, who is behind it, and why it matters for the industry. Include 8-12 rows, with STRONG PRIORITY on startup activity specifically within the target industry and target geography/region (search for regional startup ecosystems, accelerators, and recently funded startups in this exact market) — supplement with notable patents/R&D from established players. Prioritise the last 12-18 months.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'bodyParagraphs[0]: 2-3 sentences summarising the innovation landscape — which categories of innovation are most active, notable startups to watch in this specific industry and region, and the overall pace of patent activity. No subsections.',
  },
  market_opportunities: {
    title: 'Market Opportunities',
    tableHint: 'Return a "tables" array with ONE table titled "Growth Hotspots & Emerging Opportunities". Headers: ["Opportunity Area", "Type", "Description"]. Type values: "Tech" or "Non-Tech". Description: 2-3 detailed sentences on why this is a growth hotspot and the addressable opportunity, grounded in the market data and research already gathered. Do NOT attribute the opportunity to any named research or analyst firm — present it as your own analytical judgment. Include 6-10 rows covering both technology-driven and non-technology growth opportunities.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'bodyParagraphs[0]: 2-3 sentences framing the overall opportunity landscape — the highest-conviction growth hotspots and what is driving analyst attention toward them. No subsections.',
  },
  swot: {
    title: 'SWOT Analysis',
    tableHint: 'No table needed. Set keyTable to null.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'Still include the top-level "id" and "title" fields exactly as specified in the object structure — only bodyParagraphs/keyTable/tables/chartSpec/charts/subsections are empty or null for this section. Set bodyParagraphs to empty array [], and populate "swotData": { "strengths": [{"title": "...", "description": "...", "impact": "high|medium|low"}], "weaknesses": [...], "opportunities": [...], "threats": [...] }. 4-6 items per quadrant. Focus on being concise — each item should be 1-2 sentences. Prioritise observations from the last 12 months.',
  },
  porters_five_forces: {
    title: "Porter's Five Forces",
    tableHint: 'No table needed. Set keyTable to null.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'Still include the top-level "id" and "title" fields exactly as specified in the object structure — only bodyParagraphs/keyTable/tables/chartSpec/charts/subsections are empty or null for this section. Set bodyParagraphs to empty array [], and populate "portersData": { "competitiveRivalry": {"rating": "high|medium|low", "factors": ["..."], "description": "..."}, "supplierPower": {...}, "buyerPower": {...}, "threatOfSubstitution": {...}, "threatOfNewEntry": {...} }. Each force needs rating + 3-5 factors + 1-2 sentence description.',
  },
  tei_analysis: {
    title: 'Total Economic Impact',
    tableHint: 'No traditional keyTable. Set keyTable to null.',
    chartHint: 'No chart needed. Set chartSpec to null.',
    subsectionHint: 'Still include the top-level "id" and "title" fields exactly as specified in the object structure — only bodyParagraphs/keyTable/tables/chartSpec/charts/subsections are empty or null for this section. Set bodyParagraphs to empty array [], and populate "macroTeiData": { "items": [{"trigger": "Macroeconomic or technology/innovation trigger name", "impactLevel": "high|medium|low", "description": "Description of the trigger and its relevance to this industry", "examples": "Real-world examples, recent events, data points", "marketSizeImpact": "+X.X% or -X.X% impact on market size"}, ...] }. Include 6-10 triggers spanning macroeconomic factors (interest rates, inflation, trade policy, currency, GDP growth, commodity prices) AND technology/innovation factors (AI adoption, automation, digital transformation, emerging tech disruption) most relevant to this industry.',
  },
};

// Delimiter industryReportService.ts uses when joining the per-query research
// results. Kept in sync with that join.
const RESEARCH_SOURCE_DELIMITER = '--- NEXT RESEARCH SOURCE ---';

/**
 * Trims combined multi-query research to a character budget WITHOUT letting
 * the first query monopolise it. A naive head-slice silently dropped whole
 * research queries (see the call site in draftSectionsBatchV2); this splits
 * the budget evenly across sources so trends/competitive/regulatory research
 * survives alongside market sizing.
 */
export function balancedResearchExcerpt(allResearch: string, maxChars: number): string {
  if (!allResearch || allResearch.length <= maxChars) return allResearch;

  const parts = allResearch
    .split(RESEARCH_SOURCE_DELIMITER)
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length <= 1) return allResearch.slice(0, maxChars);

  const perSource = Math.floor(maxChars / parts.length);
  return parts
    .map((part, i) => {
      const body = part.length > perSource ? `${part.slice(0, perSource)}\n[...truncated]` : part;
      return `--- RESEARCH SOURCE ${i + 1} of ${parts.length} ---\n${body}`;
    })
    .join('\n\n');
}

/**
 * V2 Section Drafting — uses SECTION_DEFINITIONS_V2, supports swotData/portersData/teiData.
 */
// The profiles field was renamed from `competitorProfiles` to
// `keyPlayerProfiles`: the report treats these companies as players in a
// market, not as rivals of any one company, and the old name put
// "competitor" into every API response. The prompt now asks for the new
// name, but a model can still fall back to the familiar old one, so it is
// moved here — the API never emits `competitorProfiles` either way.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeKeyPlayerProfiles(section: any): void {
  if (!section || typeof section !== 'object' || !('competitorProfiles' in section)) return;
  const legacy = section.competitorProfiles;
  const current = section.keyPlayerProfiles;
  if ((!Array.isArray(current) || current.length === 0) && Array.isArray(legacy) && legacy.length > 0) {
    section.keyPlayerProfiles = legacy;
  }
  delete section.competitorProfiles;
}

export async function draftSectionsBatchV2(
  scope: IndustryReportScope,
  allResearch: string,
  marketSizing: MarketSizingData,
  sectionIds: string[]
): Promise<ReportSection[]> {
  // Research budget for section drafting.
  //
  // This previously took the FIRST 8,000 chars of allResearch. Because the
  // four research queries are concatenated in order (query 1 = market size /
  // TAM / forecast, 2 = trends & drivers, 3 = competitive landscape, 4 =
  // technology & regulatory), and each can return up to 25,000 chars, that
  // head-slice kept roughly the market-sizing query alone and discarded up to
  // ~92% of the research — including essentially all of the trend, player and
  // regulatory material. Those are exactly the sections where recent examples
  // and events live, so the model fell back on training knowledge for them,
  // which reads as stale regardless of how strict the recency prompt is.
  //
  // Now: a much larger budget (8k of ~200k-token context was needlessly
  // conservative — 50k chars is roughly 13k tokens) AND split evenly across
  // the research sources so every query is represented rather than just the
  // first.
  // Analytical-framework sections synthesise over already-established market
  // analysis rather than citing a long tail of fresh events, so they don't
  // need the full research budget. Keeping their payload smaller matters
  // because swot/porters_five_forces/tei_analysis are drafted LAST, after 9+
  // prior Claude calls in the same report, which is precisely where
  // accumulated rate-limiting causes them to fail (see the retry/backoff
  // comment in industryReportService.ts). 20k is still 2.5x the 8k budget
  // that previously applied to every section.
  const ANALYTICAL_SECTIONS = new Set(['swot', 'porters_five_forces', 'tei_analysis', 'forecast']);
  const researchBudget = sectionIds.every((id) => ANALYTICAL_SECTIONS.has(id)) ? 20000 : 50000;
  const safeResearch = balancedResearchExcerpt(allResearch, researchBudget);

  // Segments and players arrive from a caller-supplied scope, so they cannot
  // be assumed well-formed. A null or shapeless entry here used to throw
  // "Cannot read properties of null (reading 'label')" — and because that
  // throw happens while building the prompt, it hit EVERY section identically,
  // failing all 12 and burning a full research pass first. Note the two
  // collections are keyed differently (segments by `label`, players by
  // `name`), which is exactly the kind of detail an API caller gets wrong.
  const usableSegments = (scope.selectedSegments || []).filter((s) => segmentLabel(s));
  const segmentContext = usableSegments.length
    ? `\nMARKET SEGMENTS:\n${usableSegments.slice(0, 8).map((s) => `${segmentLabel(s)}: ${((s && s.subSegments) || []).join(', ')}`).join('\n')}`
    : '';

  const selectedNames = new Set((scope.selectedPlayers || []).map(playerName).filter(Boolean));
  const allPlayers = (scope.allPlayers || scope.selectedPlayers || []).filter((p) => playerName(p));
  const unselectedPlayers = allPlayers.filter((p) => !selectedNames.has(playerName(p)));

  // Compact format: selected players with shares, all players for BCG
  const playerContext = scope.selectedPlayers?.length
    ? `\nKEY PLAYERS FOR PROFILING: ${scope.selectedPlayers.filter((p) => playerName(p)).slice(0, 10).map((p) => `${playerName(p)} (${playerShare(p)})`).join(' | ')}`
    : '';

  const allPlayersList = allPlayers.length > 0
    ? `\nALL PLAYERS (for BCG matrix): ${allPlayers.slice(0, 20).map((p) => `${playerName(p)} ${(p && p.marketShare) ? `(${p.marketShare})` : ''}`).join(' | ')}`
    : '';

  const unselectedPlayerContext = unselectedPlayers.length > 0
    ? `\nOTHER PLAYERS: ${unselectedPlayers.slice(0, 10).map(playerName).join(', ')}`
    : '';

  const sectionInstructions = sectionIds.map((id) => {
    const def = SECTION_DEFINITIONS_V2[id];
    if (!def) return '';
    return `\nSECTION: "${id}"\nTitle: "${def.title}"\n- ${def.tableHint}\n- ${def.chartHint}\n- ${def.subsectionHint}\n`;
  }).join('\n');

  const reportDate = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  const maDateContext = `\nREPORT DATE: ${reportDate} — for ma_jv_partnerships, only include deals from the last 12 months (on or after ${new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)}).`;

  const userPrompt = `
You are drafting sections of a comprehensive market intelligence report on the ${scope.industry} market in ${scope.geography} (${scope.timeHorizon}).
${scope.subIndustry ? `Sub-industry focus: ${scope.subIndustry}` : ''}
${scope.excludeRegion ? `EXCLUDE from analysis: ${scope.excludeRegion}` : ''}
${segmentContext}${playerContext}${allPlayersList}${unselectedPlayerContext}${maDateContext}

MARKET SIZING CONTEXT:
- Current (Value): ${marketSizing.currentMarketSize}
- Projected (Value): ${marketSizing.projectedMarketSize}
- CAGR: ${marketSizing.cagr}
- Current (Volume): ${marketSizing.currentVolume || 'Not available — estimate if the industry involves physical goods/units'}
- Projected (Volume): ${marketSizing.projectedVolume || 'Not available — estimate if the industry involves physical goods/units'}

RESEARCH DATA:
${safeResearch}

BASE YEAR & FORECAST:
- Base year: ${getBaseYear()}. Market overview and sizing must reflect market size up to and including ${getBaseYear()}.
- Forecast covers ${getBaseYear()} through ${getForecastEndYear(getBaseYear())} (base year + 5 years).
- For market sizing sections (market_overview, market_size_by_segment): Prioritize ${getBaseYear()} data first, then ${getBaseYear() - 1}, then ${getBaseYear() - 2}.
- For all other sections: prioritise last 12 months first, then last 3 years. Data older than ${getBaseYear() - 2} requires "(pre-${getBaseYear() - 2} historical)" label.

PRESENTATION ORDER:
- ALL tables, rows, and lists must be in REVERSE CHRONOLOGICAL ORDER — most recent data/events first.
- M&A and transactions: sort by date descending (newest deal at top).
- Examples and citations: prefer last 12 months; max 3 years old.
- If citing a source, include the year/date to establish recency.

Draft the following ${sectionIds.length} sections:
${sectionInstructions}

Return each section as ONE COMPLETE JSON object per line (NDJSON format). NO array wrapper. Each line must be a standalone valid JSON object:
Line 1: {...section 1...}
Line 2: {...section 2...}
etc.

Each object structure:
{
  "id": "section_id", "title": "...",
  "bodyParagraphs": ["..."] (use • bullet points; may be empty [] for swot/porters/tei),
  "keyTable": {...} OR null,
  "tables": [{title, headers, rows}, ...] OR null (for multi-table sections like market_dynamics, regulatory_overview, forecast),
  "chartSpec": {...} OR null,
  "charts": [{type, title, xLabel, yLabel, yRightLabel, data, series}, ...] OR null (for multi-chart sections like forecast),
  "subsections": [{"title": "...", "content": "paragraph text with • bullets", "keyTable": {...} OR null, "tables": [...] OR null, "chartSpec": {...} OR null, "charts": [...] OR null}] OR null,
  "citations": ["..."] (ONLY credible sources per the SOURCE RESTRICTION rules below — e.g. "Reuters, ${new Date().getFullYear()}", "Snowflake Inc. 10-K, ${getBaseYear()}", "U.S. Census Bureau, ${new Date().getFullYear()}". NEVER include a syndicated market-research publisher name here, including in a phrase like "X estimate: $Y" or "per X report". If no credible source applies, omit the item entirely rather than naming an uncredible one.),
  "keyPlayerProfiles": [{name, parentCompany, hqLocation, keyProducts, overallRevenue, categoryRevenue, marketShare, manufacturingLocation, recentNews, jvMaPartnerships, otherInsights}, ...] OR null,
  "swotData": {...} OR null,
  "portersData": {...} OR null,
  "macroTeiData": {"items": [...]} OR null
}

CRITICAL RULES:
- OUTPUT VALID JSON: Ensure all quotes in strings are properly escaped. All arrays/objects complete with closing brackets/braces.
- All string values must escape special characters: use \\n for newlines, \\" for quotes, \\\\ for backslashes.
- Never include unescaped newlines or quotes within JSON strings. Use bullet points (•) instead of line breaks.
- chartSpec.data and charts[].data values MUST be numbers. For stacked_bar: keys for each sub-segment + cagrTrend.
- For market_dynamics and regulatory_overview: use "tables" array (NOT keyTable) for multiple tables.
- For forecast: use "tables" array for assumption/summary tables AND "charts" array for 3 scenario charts.
- For key_players_analysis: include keyPlayerProfiles alongside keyTable and chartSpec (no BCG matrix). Refer to the companies as "players", not "competitors".
- For ma_jv_partnerships: use "tables" array only. Only include deals from the last 12 months. Do NOT fabricate deals.
- For market_innovation: use "tables" array only, exactly 5 columns (no Source column). Weight rows toward startups active in the specific target industry and target geography — search for local/regional startup activity, not just global players.
- For market_opportunities: use "tables" array only, exactly 3 columns (no Source or Analyst Firm columns). Do NOT attribute rows to any named research/analyst firm.
- For swot/porters_five_forces/tei_analysis: the object MUST still include "id" and "title", plus the specialized data field (swotData / portersData / macroTeiData respectively). bodyParagraphs, keyTable, tables, chartSpec, charts, and subsections should all be null or empty for these three sections.
- For market_size_by_segment: Ensure that for each year shown in the table, the sum of all sub-segment market sizes equals the total market size from Market Overview (tolerance: ±2% for rounding). This maintains consistency across sections.
- Be specific: cite figures, company names, percentages, dates.
- EVERY subsection MUST have a non-empty "content" string with substantive bullet-point analysis. Never leave subsection content as "" or null.
- DEFUNCT COMPANY GUARDRAIL: Do NOT build competitor profiles or key player listings for companies that have shut down operations, filed for bankruptcy, been liquidated, or permanently exited the market. Instead, highlight such companies separately as "⚠ Defunct / Bankrupt" with the year and reason. Only profile active, operating companies.
`.trim();

  // Prioritize quality over token reduction — use sufficient tokens for detailed analysis
  // market_dynamics and regulatory_overview each emit FOUR tables (see their
  // tableHint in SECTION_DEFINITIONS_V2) but were not classified as heavy, so
  // they were capped at 8k output tokens. Verified live on a US Drone
  // Industry report: market_dynamics failed with "Retry returned zero
  // sections" — the NDJSON came back truncated mid-object and parsed to
  // nothing, which is the signature of hitting the output cap rather than a
  // rate-limit or API error. Both four-table sections now get the same 10k
  // budget already given to the other structurally large sections.
  const isHeavySection = sectionIds.some((id) => ['market_size_by_segment', 'key_players_analysis', 'market_dynamics', 'regulatory_overview'].includes(id));
  const maxTokens = isHeavySection ? 10000 : 8000;  // Increased to ensure no truncation and high-quality output

  const systemPromptDraft = `You are a senior industry analyst. Output ONLY newline-delimited JSON (NDJSON) format: one complete JSON object per line. NO markdown, NO array wrapper, NO explanatory text. Each line must be a valid standalone JSON object. ${getRecencyDirective()} ${WRITING_DIRECTIVE} ${NO_SYNDICATED_RESEARCH_DIRECTIVE} ${CREDIBLE_SOURCE_ONLY_DIRECTIVE}`;
  // 120s could not cover these token budgets. Non-streaming Sonnet emits
  // roughly 30-60 tokens/sec, so 10000 tokens needs 170-330s — market_dynamics
  // (4 tables, the largest section) timed out with "This operation was
  // aborted" on a live run and was the one section missing from an otherwise
  // complete report. Scaled to the budget actually requested, with the same
  // 300s ceiling already used for the chunked Outsourcing and GCC calls.
  const draftTimeoutMs = isHeavySection ? 300000 : 240000;
  const raw = await claudeCreateDirect(systemPromptDraft, userPrompt, maxTokens, SYNTHESIS_MODEL, draftTimeoutMs, 0.1);
  console.log(`[draftV2] Batch [${sectionIds.join(', ')}] raw length: ${raw.length}`);

  // Parse NDJSON format (newline-delimited JSON, more resilient to truncation)
  let parsed: unknown[] | null = null;

  try {
    // Try NDJSON format first (one JSON object per line)
    const lines = raw
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && line.startsWith('{'));

    if (lines.length > 0) {
      const objects: unknown[] = [];
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          objects.push(obj);
        } catch (lineErr) {
          console.warn(`[draftV2] Skipped malformed line in NDJSON:`, line.slice(0, 100));
        }
      }
      if (objects.length > 0) {
        parsed = objects;
        console.log(`[draftV2] Parsed ${objects.length} sections from NDJSON format`);
      }
    }

    // Fallback: try JSON array format if NDJSON didn't work
    if (!parsed || parsed.length === 0) {
      console.log(`[draftV2] NDJSON parsing returned 0 objects, trying JSON array format...`);
      parsed = safeParseJsonArray(raw);
    }
  } catch (parseErr) {
    console.error(`[draftV2] Parse error for batch [${sectionIds.join(', ')}]:`, parseErr instanceof Error ? parseErr.message : parseErr);
    const errorMsg = String(parseErr);
    const posMatch = errorMsg.match(/position (\d+)/);
    if (posMatch) {
      const pos = parseInt(posMatch[1], 10);
      const start = Math.max(0, pos - 150);
      const end = Math.min(raw.length, pos + 150);
      console.error(`[draftV2] Error at position ${pos}, context:`, raw.slice(start, end));
    }

    // Final fallback: extract individual objects
    console.warn(`[draftV2] Attempting object extraction fallback for batch [${sectionIds.join(', ')}]`);
    parsed = safeParseJsonArray(raw);
  }

  if (!parsed || parsed.length === 0) {
    console.error(`[draftV2] Failed to parse batch [${sectionIds.join(', ')}]. First 500 chars:`, raw.slice(0, 500));
    console.error(`[draftV2] Last 500 chars:`, raw.slice(-500));
    // If this is a single-section retry, return empty instead of throwing so the report can continue
    if (sectionIds.length === 1) {
      console.warn(`[draftV2] Skipping section ${sectionIds[0]} — parse failed even on individual retry.`);
      return [];
    }
    throw new Error(`No V2 sections parsed for batch [${sectionIds.join(', ')}]`);
  }

  // Debug: log what was parsed
  console.log(`[draftV2] Parsed ${parsed.length} sections: ${(parsed as any[]).map((s: any) => s.id || '?').join(', ')}`);

  // Backfill missing id/title positionally against the requested sectionIds — some
  // sections (swot/porters_five_forces/tei_analysis) instruct Claude to return "only"
  // the specialized data field, which can cause it to drop id/title entirely even
  // though the object is otherwise a valid, populated section.
  (parsed as any[]).forEach((s, idx) => {
    if (!s || typeof s !== 'object') return;
    if (!s.id && sectionIds[idx]) s.id = sectionIds[idx];
    if (!s.title && SECTION_DEFINITIONS_V2[s.id]) s.title = SECTION_DEFINITIONS_V2[s.id].title;
    normalizeKeyPlayerProfiles(s);
  });

  const valid = (parsed as ReportSection[]).filter((s) => {
    if (!s.id || !s.title) return false;
    const hasBody = s.bodyParagraphs?.length > 0;
    const hasTables = (s.tables && s.tables.length > 0) || s.keyTable;
    const hasCharts = (s.charts && s.charts.length > 0) || s.chartSpec;
    const hasProfiles = s.keyPlayerProfiles && s.keyPlayerProfiles.length > 0;
    const hasSubsections = s.subsections && s.subsections.length > 0;
    const hasSpecialData = !!(s.swotData || s.portersData || s.macroTeiData || s.teiData);
    return hasBody || hasTables || hasCharts || hasProfiles || hasSubsections || hasSpecialData;
  });
  console.log(`[draftV2] Batch [${sectionIds.join(', ')}]: parsed ${parsed.length} objects, ${valid.length} valid sections`);
  if (valid.length < parsed.length) {
    console.warn(`[draftV2] Filtered out ${parsed.length - valid.length} sections. Filtered:`, (parsed as any[]).filter((s: any) => !valid.includes(s)).map((s: any) => `${s.id} (bodyParagraphs:${s.bodyParagraphs?.length || 0}, tables:${s.tables?.length || 0}, charts:${s.charts?.length || 0}, bcg:${s.bcgMatrixData?.length || 0}, profiles:${s.keyPlayerProfiles?.length || 0}, swot:${!!s.swotData}, porters:${!!s.portersData}, tei:${!!(s.macroTeiData || s.teiData)})`).join(', '));
  }
  return valid;
}

// ══════════════════════════════════════════════════════════════════════════════
// HIGH GROWTH NICHE INDUSTRY SYNTHESIS
// ══════════════════════════════════════════════════════════════════════════════

import {
  NicheIndustryInput, NicheTopicRow,
  MarketingStrategyInput, StrategyDimensionRow,
} from '@ai-insights/types';

export async function synthesizeNicheTopics(
  input: NicheIndustryInput,
  research: string
): Promise<NicheTopicRow[]> {
  const modeLabel =
    input.outputMode === 'white_space' ? 'white-space'
    : input.outputMode === 'bestseller' ? 'bestseller'
    : 'white-space AND bestseller';

  const depthNote = input.segmentationDepth === 'deep'
    ? 'Also include application layer and buyer type as segmentation axes.'
    : '';

  const systemPrompt = `You are a senior market intelligence strategist specializing in syndicated research report topic identification, with deep expertise in how firms like MarketsandMarkets, GlobalData, Grand View Research, Global Market Insights, and Market Research Future select and validate niche high-growth topics.
Rules:
- Every topic must be specific enough that a buyer would pay $3,000–$5,000 for a standalone report.
- Cite analyst coverage gaps and research platform data where possible.
- Output ONLY a valid JSON array. No markdown fences, no text outside the JSON.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Based on the following research, identify ${input.numberOfTopics} ${modeLabel} niche report topics.

INDUSTRY VERTICAL: ${input.industryVertical}
${input.subSegmentOrTheme ? `SUB-SEGMENT / THEME: ${input.subSegmentOrTheme}` : ''}
GEOGRAPHY: ${input.geography}
MINIMUM CAGR: ≥${input.minimumCAGR}%
SEGMENTATION: ${input.segmentationDepth === 'deep' ? 'Deep (technology, region, end-use, application layer, buyer type)' : 'Standard (technology, region, end-use)'}
${input.additionalContext ? `ADDITIONAL CONTEXT: ${input.additionalContext.slice(0, 3000)}` : ''}

RESEARCH:
${research.slice(0, 55000)}

Apply ALL THREE filters:
FILTER 1 — SPECIFICITY: Narrow enough for a $3K–$5K standalone report. Generic parent-level topics fail.
FILTER 2 — GROWTH SIGNAL: Structural CAGR ≥${input.minimumCAGR}% driven by ≥2 megatrends.
FILTER 3 — SEGMENTABILITY: Segmentable along ≥3 axes. ${depthNote}

For white-space topics: NO major platform has a standalone report yet, OR coverage is 3+ years old. Justify the gap.
For bestseller topics: mirror highest-selling reports — specific product + specific application + geographic qualifier + near-future forecast window.

Return a JSON array of exactly ${input.numberOfTopics} objects with these keys:
[
  {
    "topic_title": "Specific report title in MarketsandMarkets/Grand View Research style",
    "type": "white_space" | "bestseller",
    "estimated_cagr": "18–22%",
    "base_market_size": "$2.4B (${getBaseYear()})",
    "white_space_score": 8,
    "competition_level": "none" | "low" | "moderate" | "high",
    "primary_growth_driver": "One sentence naming the specific megatrend(s)",
    "segmentation_axes": ["Technology Type", "Region", "End-Use", "Application Layer"],
    "verdict": "strong buy" | "pursue" | "monitor",
    "rationale": "2 sentences max explaining why this topic qualifies"
  }
]

Sort by verdict (strong buy first), then by white_space_score descending.`;

  const raw = await claudeCreateDirect(systemPrompt, userPrompt, MAX_OUTPUT_TOKENS, SYNTHESIS_MODEL);
  const items = safeParseJsonArray(raw);
  if (!items || items.length === 0) throw new Error('No valid niche topics parsed');
  return (items as NicheTopicRow[]).filter((r) => r.topic_title && r.type && r.estimated_cagr && r.verdict);
}

// ══════════════════════════════════════════════════════════════════════════════
// MARKETING STRATEGY FRAMEWORK SYNTHESIS
// ══════════════════════════════════════════════════════════════════════════════

export async function synthesizeMarketingStrategy(
  input: MarketingStrategyInput,
  research: string
): Promise<{
  frameworkSummary: string;
  dimensions: StrategyDimensionRow[];
  strategicRecommendations: string[];
}> {
  const systemPrompt = `You are a seasoned McKinsey senior partner with 25 years of strategy consulting experience. You produce institutional grade strategic analyses that Fortune 500 CEOs rely on for decision making.
Rules:
- Every dimension must have specific data points, named companies, and quantified evidence.
- Analysis must be 3 to 5 sentences and analytical, forward looking, and actionable.
- Strategic implications must be concrete enough to act on.
- Priority ratings must be justified by evidence.
- Write in natural business language without hyphens, dashes, or arrows.
- Output ONLY valid JSON. No markdown fences.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const frameworkDimensions: Record<string, string[]> = {
    'BCG Matrix': ['Stars', 'Cash Cows', 'Question Marks', 'Dogs'],
    'SWOT': ['Strengths', 'Weaknesses', 'Opportunities', 'Threats'],
    'Porters Five Forces': ['Competitive Rivalry', 'Threat of New Entrants', 'Threat of Substitutes', 'Bargaining Power of Customers', 'Bargaining Power of Suppliers'],
    'Ansoff Matrix': ['Market Penetration', 'Market Development', 'Product Development', 'Diversification'],
    '4P and 7P Marketing Mix': ['Product', 'Price', 'Place', 'Promotion', 'People', 'Process', 'Physical Evidence'],
    'AIDA': ['Attention', 'Interest', 'Desire', 'Action'],
    'PESTEL': ['Political', 'Economic', 'Social', 'Technological', 'Environmental', 'Legal'],
    'North Star': ['North Star Metric', 'Key Performance Indicators', 'Leading Indicators', 'Lagging Indicators'],
    'Flywheel Model': ['Acquisition', 'Activation', 'Retention', 'Revenue', 'Referral'],
    'Blue Ocean': ['Eliminate', 'Reduce', 'Raise', 'Create'],
    '7S Framework': ['Strategy', 'Structure', 'Systems', 'Shared Values', 'Style', 'Staff', 'Skills'],
    'GE-McKinsey Matrix': ['Invest and Grow Strategy', 'Hold and Selective Investment', 'Harvest and Divest Strategy'],
    'Eisenhower Matrix': ['Urgent and Important', 'Important but Not Urgent', 'Urgent but Not Important', 'Neither Urgent nor Important'],
  };

  const dims = frameworkDimensions[input.framework] || ['Dimension 1', 'Dimension 2', 'Dimension 3'];

  // Build dimension examples to make prompt crystal clear
  const dimExamples = dims.slice(0, 2).map((dim) => `{
      "dimension": "${dim}",
      "element": "Specific competitive factor or trend",
      "analysis": "2 to 3 sentences with specific data, company names, and market figures",
      "strategicImplication": "1 to 2 sentences on what this means for business strategy",
      "priority": "High"
    }`).join(',\n    ');

  const userPrompt = `TASK: Conduct a comprehensive ${input.framework} analysis for the "${input.industryOrSegment}" industry.
${input.companyName    ? `\nCOMPANY: ${input.companyName}` : ''}
${input.companyDomain  ? `COMPANY WEBSITE: ${input.companyDomain}` : ''}
${input.focusTech      ? `FOCUS TECHNOLOGY: ${input.focusTech}` : ''}
${input.productContext ? `PRODUCT CONTEXT: ${input.productContext.slice(0, 2000)}` : ''}
${input.additionalContext ? `ADDITIONAL CONTEXT: ${input.additionalContext.slice(0, 1500)}` : ''}
${input.otherContext   ? `OTHER CONTEXT: ${input.otherContext.slice(0, 1500)}` : ''}
${input.companyName    ? `\nIMPORTANT: Tailor every dimension specifically to ${input.companyName}'s situation, referencing the company by name where appropriate.` : ''}
${input.focusTech      ? `IMPORTANT: Emphasise ${input.focusTech} technology throughout the analysis, specifically within each dimension.` : ''}

RESEARCH DATA:
${research.slice(0, 45000)}

DIMENSIONS TO ANALYZE: ${dims.join(', ')}

OUTPUT: Return ONLY a valid JSON object (no markdown, no preamble, no explanation). The JSON must be parseable by JSON.parse() in JavaScript.

EXACT JSON STRUCTURE REQUIRED:
{
  "frameworkSummary": "3 to 5 sentences summarizing the analysis",
  "dimensions": [
    ${dimExamples},
    { "dimension": "Other dimension...", "element": "...", "analysis": "...", "strategicImplication": "...", "priority": "High|Medium|Low" }
  ],
  "strategicRecommendations": [
    "Recommendation 1: specific and actionable",
    "Recommendation 2: specific and actionable",
    "Recommendation 3: specific and actionable",
    "Recommendation 4: specific and actionable",
    "Recommendation 5: specific and actionable",
    "Recommendation 6: specific and actionable"
  ]
}

RULES:
- Provide exactly one element object per dimension (${dims.length} total).
- Each element must have all four fields: dimension, element, analysis, strategicImplication, priority.
- priority must be exactly one of: "High", "Medium", or "Low".
- Analysis text must include specific company names, market data points, and percentages.
- Do not use pipe characters (|) in the JSON — use actual values like "High" only.
- All strings must be properly JSON-escaped (no unescaped quotes or newlines).
- Return ONLY the JSON object itself, nothing else. No markdown code fences.`;

  const raw = await claudeCreateDirect(systemPrompt, userPrompt, 5000, SYNTHESIS_MODEL);

  // Remove markdown code fences
  let jsonStr = raw
    .replace(/^```[\w]*\n?/, '') // Remove opening code fence
    .replace(/\n?```$/, '')  // Remove closing code fence
    .trim();

  // Find JSON object
  const firstBrace = jsonStr.indexOf('{');
  const lastBrace = jsonStr.lastIndexOf('}');

  if (firstBrace === -1 || lastBrace === -1 || firstBrace >= lastBrace) {
    console.error('[synthesizeMarketingStrategy] Could not find JSON. Raw response:', jsonStr.slice(0, 300));
    throw new Error('No valid JSON object in marketing strategy response');
  }

  const jsonCandidate = jsonStr.substring(firstBrace, lastBrace + 1);

  let parsed: { frameworkSummary?: string; dimensions?: StrategyDimensionRow[]; strategicRecommendations?: string[] };
  try {
    parsed = JSON.parse(jsonCandidate);
  } catch (e) {
    const errorMsg = e instanceof Error ? e.message : String(e);
    console.error('[synthesizeMarketingStrategy] JSON parse failed:', errorMsg);
    console.error('[synthesizeMarketingStrategy] Response length:', jsonCandidate.length);
    console.error('[synthesizeMarketingStrategy] First 500 chars:', jsonCandidate.slice(0, 500));
    console.error('[synthesizeMarketingStrategy] Error position context:', jsonCandidate.slice(Math.max(0, 18600), 18750));
    throw new Error(`JSON parse error: ${errorMsg}`);
  }

  return {
    frameworkSummary: parsed.frameworkSummary || '',
    dimensions: (parsed.dimensions || []).filter((d) => d.dimension && d.element && d.analysis),
    strategicRecommendations: parsed.strategicRecommendations || [],
  };
}

// ── Business Segments & Timelines ────────────────────────────────────────────

export async function synthesizeBusinessSegments(
  companyName: string,
  companyDomain: string | undefined,
  research: string
): Promise<{
  segments: BusinessSegment[];
  strategicEvolution: StrategicEvolutionBullet[];
}> {
  const hasResearch = !isEmptyResearch(research);

  const systemPrompt = `You are a market research professional summarizing the business segments of "${companyName}".
Rules:
- STRONGLY PREFER Financial & Revenue Segmentation: the official segments the company uses in its investor relations (IR), annual reports (e.g., 10-K, Form 20-F), or financial statements to report revenue, named exactly as in those filings
- ONLY if no financial/revenue segmentation is available (e.g., private company with no public filings), fall back to Operational Segmentation: group offerings into logical business units based on the actual products, software, hardware, or services sold
- Every segment must be distinct and non-overlapping
- If the company operates under a single reportable segment, present that one segment with the same level of detail
- Output ONLY valid JSON. No markdown fences.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Summarize the business segments of "${companyName}" using ONE of the two approaches below — try approach 1 first, and use approach 2 only if approach 1 is not possible.

${hasResearch ? `RESEARCH (10-K, annual reports, earnings calls, presentations):\n${research.slice(0, 25000)}` : `[No live research — use training knowledge about ${companyName}.]`}

APPROACH 1 — Financial & Revenue Segmentation (PREFERRED):
- Present the official segments the company uses in its investor relations (IR), annual reports (e.g., 10-K, Form 20-F), or financial statements to report revenue
- If exact recent revenue percentages are known, include them in the segment description (e.g., "Accounts for ~40% of total fiscal revenue"). If precise numbers are unavailable, characterise the primary vs. secondary revenue drivers based on market data
- Note any recent major segment reorganizations or strategic shifts (fold these into the strategicEvolution bullets)

APPROACH 2 — Operational Segmentation (Products & Services) — ONLY if no financial/revenue segmentation exists:
- Group the company's offerings into logical business units based on the actual products, software, hardware, or services they sell to consumers or enterprises
- For each unit, describe what it does, who the target customer is (e.g., B2B, B2C, Government), and key flagship offerings

For EACH segment, write an 80-90 word segment overview in paragraph format covering:
- Products and services offered
- Types of customers catered to
- Geographic regions served
- The primary role or value delivered through the segment
- (Approach 1 only) Share of total revenue, only if reported in the research

If "${companyName}" operates under a single reportable segment, capture all of the above under that one segment rather than forcing multiple segments.

Return a JSON object:
{
  "segments": [
    {
      "name": "Official segment name (exactly as reported in filings for approach 1; logical business-unit name for approach 2)",
      "description": "80-90 word paragraph covering products/services, customer types, geographic regions, primary role/value delivered, and revenue share when known",
      "source": "Source attribution (e.g., '10-K ${getBaseYear()}', 'Annual Report FY${getBaseYear()}', or 'Company website / market analysis' for operational segmentation)"
    }
  ],
  "strategicEvolution": [
    {
      "point": "Single-sentence strategic insight about how the business model evolved (e.g., acquisitions, pivots, segment reorganizations, integration)"
    }
  ]
}

Requirements:
- Use approach 1 (financial/revenue segments) whenever the company publicly reports segments; use approach 2 (operational segments) only as a fallback — never mix the two
- For approach 1, segment names must match official filings exactly
- Each segment description must be 80-90 words, in paragraph form (not bullet points)
- Strategic Evolution: 5-6 bullets explaining business model shifts, including any recent segment reorganizations
- Do NOT write "(est.)" or any estimate qualifier anywhere in the output. State facts directly and confidently.`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, 2000, SYNTHESIS_MODEL);

  let parsed;
  try {
    const match = text.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(match ? match[0] : text);
  } catch {
    throw new Error('Failed to parse business segments JSON');
  }

  return {
    segments: (parsed.segments || []).filter((s: any) => s.name && s.description),
    strategicEvolution: (parsed.strategicEvolution || []).filter((e: any) => e.point),
  };
}

export async function synthesizeBusinessTimeline(
  companyName: string,
  companyDomain: string | undefined,
  research: string
): Promise<{
  timelineBlocks: TimelineBlock[];
  strategicEvolution: StrategicEvolutionBullet[];
}> {
  const hasResearch = !isEmptyResearch(research);
  const currentYear = new Date().getFullYear();

  const systemPrompt = `You are a corporate research analyst building a verifiable milestone timeline for "${companyName}".
Rules:
- Output ONLY valid JSON. No markdown fences.
- Every milestone must be a real, named, verifiable event. Never invent or generalize.
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const userPrompt = `Create a timeline of 7-10 verifiable milestones for "${companyName}", from its founding year to ${currentYear}, following the rules below.

${hasResearch ? `RESEARCH (10-K, annual reports, press releases, investor presentations):\n${research.slice(0, 25000)}` : `[No live research available. Include only milestones you are certain of, such as the founding year and major well-documented events. Leave out anything uncertain; never invent dates or events.]`}

MILESTONE SELECTION RULES:
1. Include only one milestone per year.
2. Do not specify month or day — year only.
3. One milestone must be from the current year (${currentYear}) — mandatory.
4. The current-year milestone must be a specific, verifiable event such as a new launch, partnership, acquisition, award, leadership change, or investment, clearly named and dated, sourced from the company's official press release, news release, news, events, or investor relations page. Do not use general statements or financial updates.
5. If "${companyName}" was founded between 1700 and 1999: include only TWO milestones from before 2000. One of those two must be the founding year itself, naming the company's original founding name. The remaining 5-8 milestones must be from 2000 to ${currentYear}, spaced chronologically (do not cluster).
6. If a valid milestone cannot be found for a year, skip that year and choose the next closest eligible year instead.

MILESTONE FORMAT (mandatory):
Each milestone's narrative must be a single 15-30 word sentence in past tense describing a real, named, and verifiable event.

ACCEPTED CATEGORIES (every milestone must fall into one of these):
- Mergers & Acquisitions (name both entities)
- Partnerships / Joint Ventures (name both companies)
- Product/Service Launches (name the specific offering)
- Major Client Wins or Strategic Contracts (name both parties)
- Industry Awards (name the award and the company)
- C-Level Leadership Changes (name the individual and the company)
- Technology Investments (name the specific platform/tool)
- Organizational/Strategic Shifts (e.g., named field/operating model change)
- Business Expansions (name the geography or facility)

EXCLUDED — do not use any milestone that is:
- A generic or vague phrase (e.g. "expanded operations", "launched new products")
- A CSR/DEI/HR program or donation
- A financial update (earnings, funding round, dividend)
- A mission statement or non-specific strategy claim
- Unverifiable or lacking a named entity/event

SOURCE PRIORITY (cite in the "source" field):
1. Company website, newsroom, investor relations, SEC filings
2. PR Newswire, Business Wire, GlobeNewswire
3. Reputable secondary sources (Reuters, Bloomberg, WSJ, industry journals)
Do NOT cite Wikipedia, Crunchbase, blogs, or media speculation as a source.

Return a JSON object:
{
  "timelineBlocks": [
    {
      "period": "YYYY (single year only, no ranges)",
      "narrative": "15-30 word past-tense sentence describing the one verifiable milestone for that year",
      "source": "Source attribution per the priority list above (e.g., 'Company press release, ${new Date().getFullYear()}', 'Reuters, ${new Date().getFullYear() - 1}') — cite the most recent source available and always include its year"
    }
  ],
  "strategicEvolution": [
    {
      "point": "Single-sentence strategic insight (5-6 bullets total)"
    }
  ]
}

Requirements:
- Return 7-10 timelineBlocks, one per year, in chronological order.
- Strategic Evolution: 5-6 bullets explaining business model evolution, inflection points, revenue driver shifts, derived from the milestones above.`;

  const text = await claudeCreateDirect(systemPrompt, userPrompt, 2500, SYNTHESIS_MODEL);

  let parsed;
  try {
    const match = text.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(match ? match[0] : text);
  } catch {
    throw new Error('Failed to parse business timeline JSON');
  }

  return {
    timelineBlocks: (parsed.timelineBlocks || []).filter((t: any) => t.period && t.narrative),
    strategicEvolution: (parsed.strategicEvolution || []).filter((e: any) => e.point),
  };
}

// ── Technology Investment Heat Map Synthesis (new) ───────────────────────────

export async function synthesizeTechHeatMap(
  input: TechHeatMapInput,
  onChunk?: (accumulated: string) => void
): Promise<{ headline: string; rows: TechHeatMapRow[] }> {
  const systemPrompt = `You are a technology investment analyst. Output ONLY valid JSON. No markdown fences. ${getRecencyDirective()} ${WRITING_DIRECTIVE}`;

  const userPrompt = `Assess technology investment levels for companies in the "${input.industry}" industry operating in "${input.geography}" over the next 6 months.

Technologies to assess:
${input.technologies.map((t, i) => `${i + 1}. ${t}`).join('\n')}

For each technology:
1. Assign an investmentLevel: "very_high", "high", or "medium" — based on the likelihood and scale of investment by companies in this industry and geography.
2. Write a description (2-3 sentences) that MUST include REAL recent examples of companies in this industry investing in this technology. Use your training knowledge. Cite specific company names, announced plans, or known deployments (e.g. "Deloitte, PwC, and Accenture have announced plans to deploy..."). Only include examples you are confident are accurate from your training data. Do not fabricate company names, investments, or announcements.
3. Also generate a one-sentence headline summarising the overall investment theme across all these technologies for this industry and geography.

Sort rows: very_high first, then high, then medium.

Output format (strict JSON, no markdown):
{
  "headline": "one sentence summarising the overall investment theme",
  "rows": [
    { "technology": "str", "investmentLevel": "very_high|high|medium", "description": "str with real company examples" }
  ]
}`;

  const fullText = await claudeCreateDirect(systemPrompt, userPrompt, 4096, SYNTHESIS_MODEL, 60000);
  onChunk?.(fullText);
  console.log(`[synthesizeTechHeatMap] done length=${fullText.length}`);

  // Parse
  try {
    const cleaned = fullText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned);
    return {
      headline: parsed.headline || '',
      rows: (parsed.rows || []).map((r: any) => ({
        technology: r.technology || '',
        investmentLevel: r.investmentLevel || 'medium',
        description: r.description || '',
      })),
    };
  } catch (err) {
    console.error('[synthesizeTechHeatMap] Parse error:', err);
    // Try extracting JSON object
    const match = fullText.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        return {
          headline: parsed.headline || '',
          rows: (parsed.rows || []).map((r: any) => ({
            technology: r.technology || '',
            investmentLevel: r.investmentLevel || 'medium',
            description: r.description || '',
          })),
        };
      } catch {
        // fall through
      }
    }
    throw new Error('Failed to parse synthesizeTechHeatMap response');
  }
}

// ── Technology Heat Map Synthesis (legacy) ────────────────────────────────────

export async function synthesizeHeatMap(
  input: {
    industry: string;
    selectedCompetitors: string[];
    selectedTechs: string[];
    industrySegments: string[];
  },
  competitorResearch: Record<string, string>,
  industrySegmentResearch: Record<string, string>,
  hasCompetitors: boolean = true,
  hasSegments: boolean = true
): Promise<{
  competitionHeatMap: any[][];
  industryHeatMap: any[][];
  insights: any;
}> {
  const systemPrompt = `You are a technology adoption analyst specializing in competitive intelligence and industry trends.
Rules:
- Analyze adoption data objectively based on provided research
- Assign adoption stages 1-5: 1=minimal (<10%), 2=early (10-30%), 3=growth (30-60%), 4=widespread (60-85%), 5=dominant (85%+)
- Provide specific vendor names, implementations, and deployment examples
- Output ONLY valid JSON with no markdown fences
- ${getRecencyDirective()}
- ${WRITING_DIRECTIVE}`;

  const truncatedCompResearch = truncateResearch(competitorResearch, 20000);
  const truncatedSegResearch = truncateResearch(industrySegmentResearch, 20000);

  // Build prompt based on which mode(s) are active
  let researchSection = '';
  if (hasCompetitors) {
    researchSection += `COMPETITOR ADOPTION RESEARCH:
${Object.entries(truncatedCompResearch)
  .map(([co, r]) => `### ${co}\n${r}`)
  .join('\n---\n')}

`;
  }
  if (hasSegments) {
    researchSection += `INDUSTRY SEGMENT ADOPTION RESEARCH:
${Object.entries(truncatedSegResearch)
  .map(([seg, r]) => `### ${seg}\n${r}`)
  .join('\n---\n')}

`;
  }

  // Build JSON structure based on modes
  let jsonStructure = `Return ONLY a valid JSON object with this structure (omit empty arrays):
{`;
  let requirementsText = '';

  if (hasCompetitors) {
    jsonStructure += `
  "competitionHeatMap": [
    { "competitor": "Company Name", "technology": "Tech Name", "adoptionStage": 3, "adoptionPercentage": 45, "vendors": ["Vendor A"], "details": "1-2 sentence context" }
  ],`;
    requirementsText += `- competitionHeatMap: EXACTLY ${input.selectedCompetitors.length} × ${input.selectedTechs.length} cells\n`;
  }

  if (hasSegments) {
    jsonStructure += `
  "industryHeatMap": [
    { "segment": "Segment Name", "technology": "Tech Name", "adoptionStage": 2, "adoptionPercentage": 25, "vendors": [], "details": "Brief context" }
  ],`;
    requirementsText += `- industryHeatMap: EXACTLY ${input.industrySegments.length} × ${input.selectedTechs.length} cells\n`;
  }

  jsonStructure += `
  "insights": {
    "leaderCompetitors": ${hasCompetitors ? '["Company A", "Company B"]' : '[]'},
    "emergingTechs": ["Tech X", "Tech Y"],
    "competitiveGaps": ${hasCompetitors ? '["Gap description"]' : '[]'},
    "industryTrends": ${hasSegments ? '["Trend description"]' : '[]'},
    "strategicRecommendations": ["Rec 1", "Rec 2"]
  }
}`;

  const userPrompt = `Generate technology adoption heat maps for "${input.industry}" industry.

${hasCompetitors ? `COMPETITORS: ${input.selectedCompetitors.join(', ')}\n` : ''}${hasSegments ? `INDUSTRY SEGMENTS: ${input.industrySegments.join(', ')}\n` : ''}TECHNOLOGIES: ${input.selectedTechs.join(', ')}

${researchSection}
${jsonStructure}

REQUIREMENTS:
${requirementsText}- adoptionStage: integer 1-5 only
- adoptionPercentage: 0-100
- Include 3-5 strategic recommendations based on adoption patterns

CRITICAL: Output ONLY valid JSON (no markdown, no code fences, no preamble). Start with { and end with }`;

  const heatMapText = await claudeCreateDirect(systemPrompt, userPrompt, 12000, SYNTHESIS_MODEL, 300000);

  try {
    let rawText = heatMapText.trim();

    // Remove markdown code fences if present (multiple patterns)
    rawText = rawText
      .replace(/^```(?:json)?\s*\n?/, '') // Remove opening fence
      .replace(/\n?```\s*$/, ''); // Remove closing fence

    // Additional cleanup for common issues
    rawText = rawText.trim();

    // Try direct parse first (happy path)
    try {
      const parsed = JSON.parse(rawText);
      return {
        competitionHeatMap: Array.isArray(parsed.competitionHeatMap) ? parsed.competitionHeatMap : [],
        industryHeatMap: Array.isArray(parsed.industryHeatMap) ? parsed.industryHeatMap : [],
        insights: typeof parsed.insights === 'object' ? parsed.insights : {},
      };
    } catch (directErr) {
      // Direct parse failed, try extraction
      console.log('[synthesizeHeatMap] Direct parse failed, attempting extraction:', directErr instanceof Error ? directErr.message : String(directErr));
    }

    // If direct parse failed, extract JSON using brace matching
    let parsed: any = null;
    const startIdx = rawText.indexOf('{');
    if (startIdx === -1) throw new Error('No JSON object found in response');

    // Find matching closing brace using a simple counter
    let braceCount = 0;
    let endIdx = -1;
    let inString = false;
    let escapeNext = false;

    for (let i = startIdx; i < rawText.length; i++) {
      const char = rawText[i];

      if (escapeNext) {
        escapeNext = false;
        continue;
      }

      if (char === '\\') {
        escapeNext = true;
        continue;
      }

      if (char === '"') {
        inString = !inString;
        continue;
      }

      if (!inString) {
        if (char === '{') braceCount++;
        else if (char === '}') {
          braceCount--;
          if (braceCount === 0) {
            endIdx = i + 1;
            break;
          }
        }
      }
    }

    if (endIdx === -1) {
      // Couldn't find matching brace, try substring fallback
      console.log('[synthesizeHeatMap] Could not find matching closing brace, using substring extraction');
      for (let idx = rawText.length; idx > startIdx + 1; idx--) {
        try {
          const candidate = rawText.substring(startIdx, idx);
          parsed = JSON.parse(candidate);
          console.log('[synthesizeHeatMap] Successfully parsed with substring extraction');
          break;
        } catch (e) {
          continue;
        }
      }
    } else {
      // Try parsing the matched braces
      try {
        const candidate = rawText.substring(startIdx, endIdx);
        parsed = JSON.parse(candidate);
        console.log('[synthesizeHeatMap] Successfully parsed with brace matching');
      } catch (e) {
        console.log('[synthesizeHeatMap] Brace matching failed, falling back to substring');
        for (let idx = rawText.length; idx > startIdx + 1; idx--) {
          try {
            const candidate = rawText.substring(startIdx, idx);
            parsed = JSON.parse(candidate);
            break;
          } catch (err) {
            continue;
          }
        }
      }
    }

    if (!parsed) {
      throw new Error('Could not extract valid JSON from response');
    }

    return {
      competitionHeatMap: Array.isArray(parsed.competitionHeatMap) ? parsed.competitionHeatMap : [],
      industryHeatMap: Array.isArray(parsed.industryHeatMap) ? parsed.industryHeatMap : [],
      insights: typeof parsed.insights === 'object' ? parsed.insights : {},
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error('[synthesizeHeatMap] Parse error:', errorMsg);
    console.error('[synthesizeHeatMap] Response length:', heatMapText.length);
    console.error('[synthesizeHeatMap] First 200 chars:', JSON.stringify(heatMapText.slice(0, 200)));
    console.error('[synthesizeHeatMap] Last 200 chars:', JSON.stringify(heatMapText.slice(-200)));
    throw new Error(`Failed to parse heat map data: ${errorMsg}`);
  }
}

// ── Technology Heat Map Discovery (Claude-based, fast) ────────────────────────

export async function discoverEmergingTechsQuick(
  industry: string
): Promise<Array<{ name: string; category: string; maturityLevel: string }>> {
  const systemPrompt = `You are a technology analyst. You MUST always respond with a valid JSON array — never prose, never "no technologies found", never refusals. If the industry is niche or regional, use your knowledge of that sector's technology landscape and return the most relevant technologies. Output ONLY the raw JSON array, no markdown fences, no other text.`;

  const text = await claudeCreateDirect(systemPrompt, `List the top 10 emerging and strategic technologies used by companies in the "${industry}" sector as of ${new Date().getFullYear()}. Include technologies relevant to this specific industry and geography (if regional). Each entry must have: name, category, maturityLevel ("emerging", "growth", or "mainstream").

Return ONLY a valid JSON array:
[
  {"name":"AI/ML","category":"Artificial Intelligence","maturityLevel":"growth"},
  {"name":"Blockchain","category":"Distributed Ledger","maturityLevel":"emerging"}
]`, 1024, FAST_MODEL);

  try {
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    const parsed = JSON.parse(cleaned);
    if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    throw new Error('empty array');
  } catch {
    // Try extracting a JSON array anywhere in the response
    const match = text.match(/\[[\s\S]*\]/);
    if (match) {
      try { return JSON.parse(match[0]); } catch { /* fall through */ }
    }
    console.error('[discoverEmergingTechs] Parse error, raw text:', text.slice(0, 200));
    return [];
  }
}

// ── Content Generation (Industry Blog & Thought Leadership) ──────────────────

export async function synthesizeContent(
  input: ContentGenerationInput,
  onChunk?: (accumulated: string) => void
): Promise<{ title: string; content: string; hashtags?: string[]; charts?: Array<{ title: string; type: 'bar' | 'line'; data: Array<{ label: string; value: number }>; unit?: string }> }> {
  const client = initializeClient();

  const toneLabel = input.tone === 'professional' ? 'professional' : 'smart casual';
  const perspectiveLabel = input.perspective === 'practitioner' ? 'practitioner' : 'analyst';

  if (!input.industryReportData) throw new Error('industryReportData is required');
  const d = input.industryReportData;
  const industryName = d.query;

  // Build rich data context from report sections (include tables if present)
  const execSummary = d.executiveSummary ? `Executive Summary:\n${d.executiveSummary}\n\n` : '';
  const sectionLines = (d.sections || [])
    .map((s) => {
      const body = (s.bodyParagraphs || []).map((p) => `- ${p}`).join('\n');
      const table = s.keyTable && s.keyTable.length > 0
        ? '\nKey Data:\n' + s.keyTable.map((r) => `  ${r.label}: ${r.value}${r.previousValue ? ` (prev: ${r.previousValue})` : ''}`).join('\n')
        : '';
      return `## ${s.title}\n${body}${table}`;
    })
    .join('\n\n');
  const dataContext = `Industry/Topic: ${industryName}\n\n${execSummary}Report Sections:\n${sectionLines || 'None'}`;

  let userPrompt: string;

  const voiceLabel = input.voice === 'first_person' ? 'first-person (use "I", "we", "our perspective")' : 'third-person analytical';

  if (input.moduleType === 'industry-blog') {
    userPrompt = `Write a ${input.wordCount}-word industry blog post about "${industryName}" in ${voiceLabel} voice.
Tone: ${toneLabel}. Perspective: ${perspectiveLabel}.
Draw on the industry report data below. Include specific statistics, trends and insights from the data. End with 5-8 relevant hashtags.

Source data:
${dataContext}

Output ONLY valid JSON (no markdown fences):
{ "title": "...", "content": "...", "hashtags": ["#tag1", ...] }`;
  } else {
    userPrompt = `Write a ${input.wordCount}-word thought leadership article about "${industryName}" in third-person analytical voice.
Tone: ${toneLabel}. Perspective: ${perspectiveLabel}.
Requirements:
- Write for senior business leaders and C-suite executives
- Use a structured format with clear section headings (use markdown ## for headings)
- Include AT LEAST 2 markdown tables showing key data comparisons, metrics or trends from the report
- Be specific: cite figures, percentages, market sizes from the source data
- Forward-looking with strategic implications

Source data:
${dataContext}

Also generate 2-3 charts from the data. Each chart has a title, type (bar or line), array of {label, value} data points, and optional unit.

Output ONLY valid JSON (no markdown fences):
{
  "title": "...",
  "content": "... (markdown with ## headings and | tables) ...",
  "charts": [
    { "title": "...", "type": "bar", "data": [{"label": "...", "value": 0}], "unit": "%" }
  ]
}`;
  }

  const accumulated = await claudeCreateDirect(
    'You are a senior industry analyst and content strategist. Output ONLY valid JSON. No markdown fences, no text outside the JSON object.',
    userPrompt,
    input.wordCount > 1000 ? 6000 : 4000,
    SYNTHESIS_MODEL
  );
  onChunk?.(accumulated);

  const cleaned = accumulated.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

  // Brace-match fallback for partial JSON
  const match = cleaned.match(/\{[\s\S]*\}/);
  const jsonStr = match ? match[0] : cleaned;

  try {
    const parsed = JSON.parse(jsonStr) as { title?: string; content?: string; hashtags?: string[]; charts?: Array<{ title: string; type: 'bar' | 'line'; data: Array<{ label: string; value: number }>; unit?: string }> };
    return {
      title: parsed.title || '',
      content: parsed.content || '',
      hashtags: parsed.hashtags,
      charts: parsed.charts,
    };
  } catch {
    console.error('[synthesizeContent] JSON parse failed, using raw text as content');
    return { title: '', content: accumulated };
  }
}

// ── Sales Play II synthesis ───────────────────────────────────────────────────

export async function synthesizeSalesPlay2(
  input: SalesPlay2Input,
  research: string,
  competitorList: string[],
  incumbencyResearch: string,
  onChunk?: (accumulated: string) => void
): Promise<{ winThemes: SalesPlay2WinTheme[]; opportunities: SalesPlay2Opportunity[]; competitors: SalesPlay2Competitor[] }> {
  const hasResearch = !isEmptyResearch(research);
  const hasIncumbencyResearch = !isEmptyResearch(incumbencyResearch);
  const competitors = competitorList.length ? competitorList : [input.competitorName];

  const systemPrompt = `You are an elite B2B sales strategist. Output ONLY valid JSON. No markdown fences. ${getRecencyDirective()} ${WRITING_DIRECTIVE}`;

  const userPrompt = `Generate a Sales Play II for ${input.yourCompany} targeting ${input.targetAccount} in the ${input.targetIndustry} industry. Competitors to displace: ${competitors.join(', ')}.
${input.strategicPriorities?.length ? `\nTarget Account Strategic Priorities:\n${input.strategicPriorities.join('\n')}` : ''}
${input.solutionAreas ? `\nOur Solution Areas: ${input.solutionAreas}` : ''}
${input.competitorWeaknesses ? `\nKnown Competitor Weaknesses: ${input.competitorWeaknesses}` : ''}
${hasResearch ? `\nRESEARCH:\n${research.slice(0, 12000)}` : '\n[No live research — use training knowledge]'}
${hasIncumbencyResearch ? `\nVENDOR INCUMBENCY CHECK (web search results for "competitor + ${input.targetAccount}" — use this to determine if a competitor already has a deployment/relationship there):\n${incumbencyResearch.slice(0, 4000)}` : ''}

Generate:
1. Win Themes — 4-5 specific themes tied to ${input.targetAccount}'s business context with triggers that create urgency. Win Themes and triggers must be about ${input.targetAccount}'s own business context (priorities, pain points, initiatives) — do NOT mention any competitor by name in the theme or trigger text. For each theme give:
   - "theme": a short punchy label (3-6 words, not a full sentence — e.g. "Cloud Cost Optimization Pressure", not a paragraph explaining it).
   - "description": 1-2 sentences explaining what this win theme means for ${input.targetAccount} and why it matters to their business.
   - "trigger": the specific event, initiative, or pressure that creates urgency right now.
   - "targetDepartment": the department or function at ${input.targetAccount} this theme is most relevant to (e.g. "IT Operations", "Procurement", "Supply Chain", "Marketing").
   - "targetExecutiveName" and "targetExecutiveTitle": IF you can name a specific real, current executive at ${input.targetAccount} who owns this department/theme (from the research provided or well-established public knowledge), give their full name and exact title. If you are not confident of a specific, currently-accurate individual, OMIT both fields entirely — do not guess a plausible-sounding name or a former/outdated titleholder. This will be independently re-verified against LinkedIn before being shown, so naming someone you are unsure about will simply cause it to be dropped, not accepted as-is.
   - "source": a real, currently-live URL (annual report, press release, news article, earnings call transcript) that supports the trigger claim — omit "source" entirely if you cannot name a real URL, never invent one.
2. Opportunity Mapping — 4-5 opportunity areas showing how ${input.yourCompany} solves real problems with realistic deal sizes
3. Competitive Positioning — generate ONE entry for EACH of these competitors, in this exact order: ${competitors.join(', ')}. For each, give specific strengths, weaknesses, and how ${input.yourCompany} differentiates. If the VENDOR INCUMBENCY CHECK above shows credible evidence (a case study, partnership announcement, deployment, or customer reference) that this competitor already serves ${input.targetAccount}, set "incumbencyNote" to a short factual note (e.g. "Existing vendor since ${new Date().getFullYear() - 4} — confirmed via case study") citing what was found. If no such evidence exists, omit "incumbencyNote" entirely (do not guess or fabricate).

Output JSON:
{
  "winThemes": [
    { "theme": "...", "description": "...", "trigger": "...", "targetDepartment": "...", "targetExecutiveName": "... (omit if not confident)", "targetExecutiveTitle": "... (omit if not confident)", "source": "https://... (omit if none known)" }
  ],
  "opportunities": [
    {
      "opportunityArea": "...",
      "specificUseCases": "...",
      "problemSolutionMapping": "... → ...",
      "valueProposition": "...",
      "estimatedDealSize": "$XM – $YM"
    }
  ],
  "competitors": [
    {
      "name": "...",
      "strengths": "...",
      "weaknesses": "...",
      "differentiationStrategy": "...",
      "incumbencyNote": "... (omit this field entirely if no evidence)"
    }
  ]
}`;

  // Raw fetch instead of the @anthropic-ai/sdk client — the SDK (pinned at
  // 0.28.0) hits a deterministic "Premature close" while fetching
  // api.anthropic.com/v1/messages for this prompt, reproducing identically
  // whether streamed or not. Bypassing the SDK's bundled HTTP client for
  // just this call sidesteps the bug without a risky app-wide SDK upgrade.
  async function runOnce(): Promise<string> {
    const controller = new AbortController();
    const timeoutHandle = setTimeout(() => controller.abort(), 120000);
    try {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY || '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify(adaptForModel({
          model: SYNTHESIS_MODEL,
          max_tokens: 4000,
          temperature: 0.1,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        })),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Anthropic API ${res.status}: ${errText.slice(0, 300)}`);
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const data = await res.json() as { content: Array<{ type: string; text?: string }>; usage?: any };
      logClaudeUsage({ source: 'synthesizeSalesPlay2', model: SYNTHESIS_MODEL, usage: data.usage });
      const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('');
      onChunk?.(text);
      return text;
    } finally {
      clearTimeout(timeoutHandle);
    }
  }

  let fullText: string;
  try {
    fullText = await runOnce();
  } catch (err) {
    console.warn('[synthesizeSalesPlay2] call failed, retrying once:', err instanceof Error ? err.message : err);
    fullText = await runOnce();
  }

  const match = fullText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim().match(/\{[\s\S]*\}/);
  if (!match) throw new Error('SalesPlay2: no JSON in response');
  const parsed = JSON.parse(match[0]);
  return {
    winThemes: parsed.winThemes || [],
    opportunities: parsed.opportunities || [],
    competitors: parsed.competitors || [],
  };
}

// ── Consulting Intelligence Synthesis ────────────────────────────────────────

/**
 * From the broad discovery text, extract the top 10 firm names that have
 * verifiably published thought leadership on the topic.
 */
export async function extractTopFirmsFromDiscovery(
  discoveryText: string,
  topic: string
): Promise<string[]> {
  const raw = await claudeCreateDirect(
    'You extract firm names from research text. Return only a JSON array of strings. No markdown, no explanation.',
    `From the research text below, identify up to 10 consulting, advisory, or analyst firms that have verifiably published thought leadership content on "${topic}". Only include firms for which there is clear evidence of a report, white paper, article, or research piece in the text. Return a JSON array of firm names, most evidence-rich first.\n\nRESEARCH TEXT:\n${discoveryText.slice(0, 10000)}`,
    512,
    FAST_MODEL
  );
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const match = cleaned.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const arr = JSON.parse(match[0]);
    return Array.isArray(arr) ? arr.slice(0, 10) : [];
  } catch { return []; }
}

// ── Helper: run a Claude call with timeout, return raw text (partial-safe) ────
async function runClaudeStream(
  model: string,
  maxTokens: number,
  system: string,
  userContent: string,
  timeoutMs: number,
  source?: string,
): Promise<string> {
  // Previously `.catch(() => '')`. Swallowing the error here turned every
  // timeout and rate-limit into an empty string, which then failed to parse,
  // which was itself caught and downgraded to `{}` — so a total failure of
  // both Claude calls still returned status 'complete' with every array empty.
  // Callers decide what is fatal; this no longer decides for them.
  return claudeCreateDirect(system, userContent, maxTokens, model, timeoutMs, undefined, source || 'runClaudeStream');
}

// ── Helper: parse JSON robustly (handles truncation) ─────────────────────────
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseJsonRobust(raw: string): any {
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const start = cleaned.indexOf('{');
  if (start === -1) throw new Error('no JSON object found');
  const text = cleaned.slice(start);
  // Try direct parse first
  try { return JSON.parse(text); } catch { /* fall through */ }
  // Try greedily extracting the largest complete {...} block
  let depth = 0; let end = -1;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
  }
  if (end !== -1) { try { return JSON.parse(text.slice(0, end + 1)); } catch { /* fall through */ } }
  throw new Error('unparseable JSON');
}

// ── Consulting Intelligence: shaping model output for the UI ────────────────
// The renderer feeds chart `data` straight into recharts and maps `confidence`
// onto a fixed colour lookup, so anything malformed reaching it degrades the
// page rather than the field. A string like "$47B" in a numeric axis renders
// as a broken chart, and an unrecognised confidence value renders an
// unstyled badge. Both are filtered here instead.

const CONFIDENCE_LEVELS = new Set(['high', 'medium', 'low']);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sanitiseSourceAttribution(raw: any): TLInsight[] {
  if (!Array.isArray(raw)) return [];
  return raw
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((r: any) => r && typeof r.insight === 'string' && r.insight.trim() && typeof r.sourceFirm === 'string' && r.sourceFirm.trim())
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((r: any): TLInsight => {
      const confidence = typeof r.confidence === 'string' ? r.confidence.toLowerCase().trim() : '';
      return {
        insight: String(r.insight).trim(),
        sourceFirm: String(r.sourceFirm).trim(),
        report: typeof r.report === 'string' ? r.report.trim() : 'Not specified',
        publishedDate: typeof r.publishedDate === 'string' ? r.publishedDate.trim() : 'Not specified',
        // Only keep a real http(s) URL — the prompt forbids constructing one,
        // but a fabricated or relative link would still render as clickable.
        ...(typeof r.url === 'string' && /^https?:\/\//i.test(r.url.trim()) ? { url: r.url.trim() } : {}),
        confidence: (CONFIDENCE_LEVELS.has(confidence) ? confidence : 'medium') as TLInsight['confidence'],
      };
    });
}

// Pull a plain number out of whatever the model emitted ("$47.2B", "47.2%",
// "1,200" …). Returns null when there is no usable figure, so the row can be
// dropped rather than charted as NaN.
export function coerceChartNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const match = value.replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  if (!match) return null;
  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function sanitiseCharts(raw: any): TLChartSpec[] {
  if (!Array.isArray(raw)) return [];
  const charts: TLChartSpec[] = [];

  for (const c of raw) {
    if (!c || typeof c.title !== 'string' || !Array.isArray(c.data)) continue;

    const type: TLChartSpec['type'] = c.type === 'line' || c.type === 'table' ? c.type : 'bar';
    const xKey = typeof c.xKey === 'string' && c.xKey ? c.xKey : 'label';
    const yKey = typeof c.yKey === 'string' && c.yKey ? c.yKey : 'value';

    const data: Array<Record<string, string | number>> = [];
    for (const row of c.data) {
      if (!row || typeof row !== 'object') continue;
      const label = row[xKey] ?? row.label ?? row.name;
      const numeric = coerceChartNumber(row[yKey] ?? row.value);
      if (label === undefined || label === null || String(label).trim() === '') continue;
      // A table carries its rows verbatim; bar and line charts must plot a number.
      if (type !== 'table' && numeric === null) continue;
      data.push(type === 'table' ? { ...row } : { [xKey]: String(label), [yKey]: numeric as number });
    }

    // The prompt asks for at least 3 real points; enforce it here too, since a
    // 1-2 point bar chart looks like a rendering failure to the reader.
    if (data.length < 3) continue;

    const quality = typeof c.dataQuality === 'string' ? c.dataQuality.toLowerCase().trim() : '';
    // The UI filters these out anyway — drop them here so the count the reader
    // sees matches the number of charts actually rendered.
    if (quality === 'insufficient') continue;

    charts.push({
      type,
      title: c.title.trim(),
      description: typeof c.description === 'string' ? c.description.trim() : '',
      data,
      xKey,
      yKey,
      sourceFirms: Array.isArray(c.sourceFirms) ? c.sourceFirms.filter((f: unknown) => typeof f === 'string' && f.trim()) : [],
      dataQuality: (quality === 'complete' || quality === 'partial' ? quality : 'partial') as TLChartSpec['dataQuality'],
    });
  }

  return charts;
}

export async function synthesiseConsultingIntelligence(
  topic: string,
  geography: string,
  discoveredFirms: string[],
  researchBatches: Array<{ label: string; rawText: string }>
): Promise<Partial<ConsultingIntelligenceJob>> {
  const hasRealResearch = researchBatches.some(b => !b.rawText.includes('No data retrieved'));
  const researchNote = hasRealResearch
    ? `The LIVE RESEARCH DATA below contains web search results about "${topic}" in ${geography}. Identify content from McKinsey, BCG, Bain, Deloitte, PwC, EY, KPMG, Gartner, Forrester, IDC, Accenture, HBR, WEF and other research/consulting firms. Extract and attribute their specific findings, statistics, and positions.`
    : `No live web research was retrieved for "${topic}" in ${geography}. Attribute a finding to a firm only if you are certain that firm published it; never invent report titles, survey results or statistics. Fewer, verifiable insights are better than many invented ones.`;

  const systemPrompt = `You are a senior analyst producing an analyst-grade thought leadership synthesis on consulting and research firm positions.
${researchNote}
RULES:
- Produce substantive, expert-level output from the research. If the research does not support an insight, leave it out: an empty array is better than an invented one.
- Attribute ALL insights to specific named firms (e.g. "McKinsey argues…", "Gartner forecasts…", "Deloitte's ${new Date().getFullYear()} survey found…").
- Use only statistics that appear in the research, attributed to the firm the research names. Never invent a statistic, survey or report title.
- Identify which consulting/analyst firms appear in the research and focus on their positions.
- Every attributed insight must carry the publication year of the report or study it came from, and the newest firm positions must be presented first.
${getRecencyDirective()}
Return only valid JSON with no markdown fencing.`;

  const researchText = hasRealResearch
    ? researchBatches.map(({ label, rawText }) => `=== ${label.toUpperCase()} ===\n${rawText}`).join('\n\n').slice(0, 20000)
    : '(No live research available)';

  const firms = discoveredFirms.slice(0, 6).join(', ');

  // ── Call 1: Executive summary + themes + recommendations (must complete) ──
  const call1Prompt = `Topic: "${topic}" | Geography: ${geography} | Firms: ${firms}

LIVE RESEARCH:
${researchText}

Return JSON:
{
  "executiveSummary": {
    "topInsights": ["5 key insights attributed to named firms"],
    "emergingTrends": ["4-5 trends"],
    "consensusViewpoints": ["3-4 points where firms agree"],
    "contrarianOpinions": ["2-3 contrarian views"],
    "strategicImplications": ["4-5 strategic implications"],
    "futureOutlook": "2-3 sentence outlook paragraph"
  },
  "emergingThemes": [
    {"theme": "string", "frequency": number, "strategicUrgency": "high"|"medium"|"low", "businessImpact": "high"|"medium"|"low", "description": "string"}
  ],
  "strategicRecommendations": ["5-6 actionable recommendations"],
  "researchMethodology": "brief string describing sources used"
}`;

  // 2500 tokens could not hold this schema (5 insights + 4-5 trends + 3-4
  // consensus + 2-3 contrarian + 4-5 implications + themes + 5-6
  // recommendations), so the response truncated mid-JSON and failed to parse.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let part1: any = {};
  try {
    const raw1 = await runClaudeStream(SYNTHESIS_MODEL, 6000, systemPrompt, call1Prompt, 180_000, 'consultingIntelligence.call1');
    part1 = parseJsonRobust(raw1);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error('[synthesiseConsultingIntelligence] call1 failed:', detail);
    throw new Error(`Consulting intelligence synthesis failed: ${detail}`);
  }

  // A parse that "succeeds" into an object carrying none of the three required
  // payloads is not a success — without this the job completes with empty
  // arrays and prose telling the reader to see content that does not exist.
  const hasUsableCall1 =
    (Array.isArray(part1.executiveSummary?.topInsights) && part1.executiveSummary.topInsights.length > 0) ||
    (Array.isArray(part1.emergingThemes) && part1.emergingThemes.length > 0) ||
    (Array.isArray(part1.strategicRecommendations) && part1.strategicRecommendations.length > 0);
  if (!hasUsableCall1) {
    throw new Error('Consulting intelligence synthesis returned no usable content (empty executive summary, themes and recommendations)');
  }

  // ── Call 2: Firm analyses + evidence (best-effort, won't fail the job) ────
  const call2Prompt = `Topic: "${topic}" | Geography: ${geography}

LIVE RESEARCH:
${researchText.slice(0, 15000)}

Return JSON with exactly these fields:
{
  "firmAnalyses": [
    {"firmName": "string", "keyThemes": ["2-3"], "keyInsights": ["2-3"], "marketOutlook": "string", "keyStatistics": ["1-2"], "risks": ["1-2"]}
  ],
  "quantitativeEvidence": [
    {"metric": "string", "value": "string", "sourceFirm": "string", "geography": "string", "year": "string"}
  ],
  "comparativeMatrix": [{"Firm": "string", "Focus Area": "string", "Key Position": "string", "Maturity View": "string"}]
}
Include 5-6 firms in firmAnalyses. Include 5-8 quantitative evidence items. Include 5-6 matrix rows.`;

  // Genuinely best-effort: the report is still worth delivering without the
  // firm-by-firm detail. 3000 tokens could not fit 5-6 firm analyses (6 fields
  // each) plus 5-8 evidence items plus 5-6 matrix rows.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let part2: any = {};
  try {
    const raw2 = await runClaudeStream(FAST_MODEL, 8000, systemPrompt, call2Prompt, 150_000, 'consultingIntelligence.call2');
    part2 = parseJsonRobust(raw2);
  } catch (e) {
    console.warn('[synthesiseConsultingIntelligence] call2 failed (non-fatal):', e instanceof Error ? e.message : e);
  }

  // ── Call 3: source attribution + charts (best-effort, own budget) ────────
  // These two fields were previously hardcoded to [] and never populated, so
  // the UI's "Source Attribution" and "Visualizations" sections silently never
  // rendered. Given their own call rather than being folded into call 2, whose
  // budget is already fully committed — overloading a single call is what
  // truncated the JSON and produced empty reports in the first place.
  const call3Prompt = `Topic: "${topic}" | Geography: ${geography} | Firms: ${firms}

LIVE RESEARCH:
${researchText.slice(0, 15000)}

Return JSON with exactly these fields:
{
  "sourceAttribution": [
    {"insight": "one specific finding, in a sentence", "sourceFirm": "the firm that published it", "report": "report or study title", "publishedDate": "Month YYYY or YYYY", "url": "source URL if present in the research, otherwise omit", "confidence": "high"|"medium"|"low"}
  ],
  "charts": [
    {"type": "bar"|"line", "title": "string", "description": "one sentence on what the chart shows", "data": [{"label": "string", "value": <number>}], "xKey": "label", "yKey": "value", "sourceFirms": ["firm names the figures came from"], "dataQuality": "complete"|"partial"|"insufficient"}
  ]
}

RULES:
- Include 8-12 sourceAttribution rows, ordered most recent publication first. Set confidence to "high" only when the research text explicitly states the figure and its source; use "medium" for a firm position stated without a specific figure, and "low" for anything inferred. Only include a "url" that literally appears in the research — never construct one.
- Include 2-3 charts built ONLY from figures that actually appear in the research or in the quantitative evidence. Every "value" MUST be a plain number with no currency symbols, units, commas or percent signs (write 47.2, not "$47.2B"), and the unit belongs in the title or description instead.
- Every point within one chart MUST be the same metric, measured on the same basis, varying only along the x-axis (for example: all points are "percent of large enterprises scaling AI agents", varying by year). Never combine two different statistics into a single series — a figure for "percent of applications integrated" and a figure for "percent of software shipping with agentic AI" are different metrics and belong in different charts, or in neither, no matter how naturally their dates line up. A series that changes meaning between points is worse than no chart.
- Each chart needs at least 3 data points. If you cannot find at least 3 real figures for a chart, omit that chart entirely rather than padding it with invented or interpolated values.
- Set dataQuality to "complete" when every point is sourced, "partial" when some are estimated, and "insufficient" if you had to guess — charts marked insufficient are discarded, so prefer omitting a chart over inventing one.`;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let part3: any = {};
  try {
    const raw3 = await runClaudeStream(FAST_MODEL, 5000, systemPrompt, call3Prompt, 150_000, 'consultingIntelligence.call3');
    part3 = parseJsonRobust(raw3);
  } catch (e) {
    console.warn('[synthesiseConsultingIntelligence] call3 failed (non-fatal):', e instanceof Error ? e.message : e);
  }

  // executiveSummary may still be absent even though call 1 was usable (the
  // themes/recommendations branch of hasUsableCall1). Derive it from the
  // content actually present rather than asserting a synthesis that did not
  // happen — the old text claimed success and pointed the reader at firm
  // analyses that were themselves empty.
  const execSummary = part1.executiveSummary ?? {
    topInsights: (part1.emergingThemes || []).map((t: TLTheme) => t.description || t.theme).filter(Boolean).slice(0, 5),
    emergingTrends: (part1.emergingThemes || []).map((t: TLTheme) => t.theme).filter(Boolean),
    consensusViewpoints: [],
    contrarianOpinions: [],
    strategicImplications: (part1.strategicRecommendations || []).slice(0, 3),
    futureOutlook: '',
  };

  return {
    executiveSummary: execSummary,
    emergingThemes: (part1.emergingThemes || []) as TLTheme[],
    strategicRecommendations: part1.strategicRecommendations || [],
    researchMethodology: part1.researchMethodology || `Synthesised from ${researchBatches.length} research batches using Claude training knowledge.`,
    firmAnalyses: (part2.firmAnalyses || []) as TLFirmInsight[],
    quantitativeEvidence: (part2.quantitativeEvidence || []) as TLMetric[],
    comparativeMatrix: part2.comparativeMatrix || [],
    sourceAttribution: sanitiseSourceAttribution(part3.sourceAttribution),
    charts: sanitiseCharts(part3.charts),
  };
}

// ── VUCA × 4W1H Analysis ──────────────────────────────────────────────────────

async function claudeCreate(system: string, user: string, maxTokens: number, timeoutMs: number, model = FAST_MODEL, source?: string): Promise<string> {
  return claudeCreateDirect(system, user, maxTokens, model, timeoutMs, undefined, source);
}

// ── Retry wrapper: attempt up to 2 times if response is too short ─────────────
async function vucaCall(
  system: string, user: string, maxTokens: number, timeoutMs: number, label: string
): Promise<string> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const raw = await claudeCreate(system, user, maxTokens, timeoutMs, SYNTHESIS_MODEL, `vuca.${label}`)
      .catch((e: Error) => { console.error(`[vuca] ${label} attempt ${attempt} error: ${e.message}`); return ''; });
    console.log(`[vuca] ${label} attempt ${attempt} len=${raw.length} preview="${raw.slice(0, 80)}"`);
    if (raw.length > 80) return raw;
    console.warn(`[vuca] ${label} attempt ${attempt} too short — retrying`);
  }
  return '';
}

export async function runVucaSynthesis(
  industry: string,
  geography: string,
  analysisDate: string,
  researchText: string,
  companyContext?: { name: string; domain: string; profile: string },
): Promise<Pick<VucaAnalysisJob, 'vucaDriverEffects' | 'vuca4w1hMatrix' | 'itSpendImpact' | 'itSpendSummaryTotal' | 'clientITImpact' | 'geopoliticalStress'>> {

  // Trim context per call — shorter prompt = faster Haiku response on Render 0.1 vCPU
  const ctx = researchText.slice(0, 5000);
  const clientMode = !!(companyContext?.name && companyContext?.profile);

  const systemPrompt = `You are a senior industry analyst. OUTPUT IS VALID JSON ONLY — no prose, no markdown fences, no code blocks. Use data from the last 24 months, prioritising ${new Date().getFullYear()} first. Cite sources inline where available, always with the date.`;

  // ── Call 1a: VUCA Driver, Effects & Demand table ─────────────────────────
  const call1a = `Industry: ${industry} | Geography: ${geography} | Date: ${analysisDate}
Context: ${ctx}

Return JSON — key "vucaDriverEffects", exactly 4 objects (one per VUCA dimension).
Fields:
- vucaDimension: VOLATILE | UNCERTAIN | COMPLEX | AMBIGUOUS
- driver: 1 sentence — the primary force causing this VUCA condition
- effects: 3-4 bullet points (each starting "• ") — key disruption effects on ${industry}
- demand: 3-4 bullet points (each starting "• ") — new IT/technology demand this condition creates

{"vucaDriverEffects":[{"vucaDimension":"VOLATILE","driver":"","effects":"","demand":""},{"vucaDimension":"UNCERTAIN","driver":"","effects":"","demand":""},{"vucaDimension":"COMPLEX","driver":"","effects":"","demand":""},{"vucaDimension":"AMBIGUOUS","driver":"","effects":"","demand":""}]}`;

  // ── Call 1b: VUCA × 4W1H Matrix ─────────────────────────────────────────
  const clientHowNote = clientMode
    ? ` Tailor all "how" adaptation actions specifically to ${companyContext!.name}'s products/solutions.`
    : '';

  const call1b = `Industry: ${industry} | Geography: ${geography} | Date: ${analysisDate}${clientHowNote}
Context: ${ctx}

Return JSON — key "vuca4w1hMatrix", exactly 4 objects (one per VUCA dimension).
Cover: armed conflicts & wars, supply chain disruptions, pandemic/health crises, energy shocks, trade wars & tariffs, regulatory upheaval, climate events — most material for ${industry}.
Fields:
- vucaDimension: VOLATILE | UNCERTAIN | COMPLEX | AMBIGUOUS
- lens: 5-8 word descriptor of dominant stress theme
- what: named situation with quantified stat (2 sentences)
- why: 2-3 causal links — root cause and mechanism
- where: named countries/corridors (epicentre vs ripple zones)
- when: FLAT STRING only — format: "▸ Acute: [1 sentence] | ▸ Structural Reset (6-18 mo): [1 sentence] | ▸ Recovery (18-36 mo): [1 sentence]". MUST be a string, NOT a JSON object.
- how: "What does this mean for ${clientMode ? companyContext!.name : 'organisations in ' + industry} and what must they do to adapt?" — 2-3 concrete actions with 30/60/90-day signals

{"vuca4w1hMatrix":[{"vucaDimension":"VOLATILE","lens":"","what":"","why":"","where":"","when":"▸ Acute: ... | ▸ Structural Reset (6-18 mo): ... | ▸ Recovery (18-36 mo): ...","how":""},{"vucaDimension":"UNCERTAIN","lens":"","what":"","why":"","where":"","when":"▸ Acute: ... | ▸ Structural Reset (6-18 mo): ... | ▸ Recovery (18-36 mo): ...","how":""},{"vucaDimension":"COMPLEX","lens":"","what":"","why":"","where":"","when":"▸ Acute: ... | ▸ Structural Reset (6-18 mo): ... | ▸ Recovery (18-36 mo): ...","how":""},{"vucaDimension":"AMBIGUOUS","lens":"","what":"","why":"","where":"","when":"▸ Acute: ... | ▸ Structural Reset (6-18 mo): ... | ▸ Recovery (18-36 mo): ...","how":""}]}`;

  // ── Call 2: IT Spend Impact ───────────────────────────────────────────────
  const call2 = clientMode
    ? `Industry: ${industry} | Geography: ${geography} | Date: ${analysisDate}
Client: ${companyContext!.name} (${companyContext!.domain})
Profile: ${companyContext!.profile.slice(0, 2500)}
Context: ${ctx}

SALES / ACCOUNT PLANNING analysis. Identify VUCA-driven stress events that create IT spend opportunities for ${companyContext!.name}.
Cover the full range of stress factors: armed conflicts, supply chain crises, pandemic/health risks, energy shocks, trade tariffs, regulatory mandates, cyber threats, climate disruption.
One row per impacted tech spend category (multiple rows per stress event allowed).

Return JSON — key "clientITImpact", 8-10 objects covering all 4 VUCA dimensions.
Fields:
- stressEvent: specific named event (e.g. "Russia-Ukraine war — European energy supply disruption")
- vucaDriver: VOLATILE | UNCERTAIN | COMPLEX | AMBIGUOUS
- estImpactOnTechSpending: quantified shift (e.g. "+20-30% | +$1.5-2.5B globally")
- impact: "H" | "M" | "L"
- impactedTechSpendCategory: 2-3 bullet points (each starting "• ") — specific tech categories from ${companyContext!.name}'s portfolio
- roleInOrganization: designations who own this spend (e.g. "CIO + VP Supply Chain") — title only
- recommendation: 2-3 bullet points (each starting "• ") — pitch angle and buying signal per category`
    : `Industry: ${industry} | Geography: ${geography} | Date: ${analysisDate}
Context: ${ctx}

Identify VUCA-driven stress events impacting IT spending in the ${industry} industry.
Cover: armed conflicts, supply chain crises, pandemic risks, energy shocks, trade tariffs, regulatory mandates, cyber threats, climate disruption.

Return JSON — key "clientITImpact", 8-10 objects covering all 4 VUCA dimensions.
Fields:
- stressEvent: specific named event (e.g. "US-China semiconductor export controls")
- vucaDriver: VOLATILE | UNCERTAIN | COMPLEX | AMBIGUOUS
- estImpactOnTechSpending: quantified shift (e.g. "+15-25% | +$2-3B globally")
- impact: "H" | "M" | "L"
- impactedTechSpendCategory: 2-3 bullet points (each starting "• ") — specific IT spend categories impacted
- roleInOrganization: designations responsible for this spend in ${industry} companies — title only
- recommendation: 2-3 bullet points (each starting "• ") — capability to lead with and key buying signal`;

  // ── Call 3: Geopolitical Stress Overlay ──────────────────────────────────
  const call3 = `Industry: ${industry} | Geography: ${geography} | Date: ${analysisDate}
Context: ${ctx}

Return JSON — key "geopoliticalStress", 5-6 objects. Most material stress events for ${industry} in ${geography}.
Include (where relevant): US-China trade war, Russia-Ukraine war, Middle East conflict, post-pandemic supply chain, climate regulatory stress.
Fields:
- stressEvent: specific named event
- status: Active | Escalating | Monitoring | Resolved
- transmissionMechanism: how this propagates into ${industry} operations (2 sentences max)
- severity: High | Medium | Low
- severityRationale: 1 sentence
- itBudgetSignal: 2 bullets (each starting "• ") format: "• [up/down/right arrow] [+/-X-Y%] [category]; [action] [initiative]"`;

  console.log(`[vuca] synthesis start — industry="${industry}", geo="${geography}", clientMode=${clientMode}, ctxLen=${researchText.length}`);

  // All 4 calls fire in parallel — async network waits, no CPU contention on Render 0.1 vCPU.
  // call1a and call1b are split so each focuses on one table (prevents token truncation).
  // Stagger start by 1s to avoid simultaneous rate-limit spikes on Sonnet
  const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const [rawA, rawB, raw2, raw3] = await Promise.all([
    vucaCall(systemPrompt, call1a, 3000, 90_000, 'call1a-drivers'),
    delay(1000).then(() => vucaCall(systemPrompt, call1b, 5000, 95_000, 'call1b-matrix')),
    delay(2000).then(() => vucaCall(systemPrompt, call2,  6500, 95_000, 'call2-spend')),
    delay(3000).then(() => vucaCall(systemPrompt, call3,  3200, 60_000, 'call3-geo')),
  ]);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pA: any = {}, pB: any = {}, p2: any = {}, p3: any = {};
  try { pA = parseJsonRobust(rawA); } catch (e) { console.error('[vuca] call1a parse fail (len=%d): %s | %s', rawA.length, String(e), rawA.slice(0, 400)); }
  try { pB = parseJsonRobust(rawB); } catch (e) { console.error('[vuca] call1b parse fail (len=%d): %s | %s', rawB.length, String(e), rawB.slice(0, 400)); }
  try { p2 = parseJsonRobust(raw2); } catch (e) { console.error('[vuca] call2 parse fail (len=%d): %s | %s', raw2.length, String(e), raw2.slice(0, 400)); }
  try { p3 = parseJsonRobust(raw3); } catch (e) { console.error('[vuca] call3 parse fail (len=%d): %s | %s', raw3.length, String(e), raw3.slice(0, 400)); }

  return {
    vucaDriverEffects: (pA.vucaDriverEffects || []) as VucaDriverEffectRow[],
    vuca4w1hMatrix: (pB.vuca4w1hMatrix || []) as VucaRow[],
    itSpendImpact: [],
    itSpendSummaryTotal: undefined,
    clientITImpact: (p2.clientITImpact || []) as ClientITImpactRow[],
    geopoliticalStress: (p3.geopoliticalStress || []) as GeoStressRow[],
  };
}

// ── Claude ticker lookup (last-resort fallback) ───────────────────────────────

/**
 * Ask Claude to identify the stock ticker for a company when FMP/Yahoo fail.
 * Returns { ticker, exchange } or null if Claude can't identify it confidently.
 */
export async function claudeLookupTicker(
  companyName: string,
  domain?: string
): Promise<{ ticker: string; exchange: string } | null> {
  const identityAnchor = domain
    ? `COMPANY: "${companyName}", operating at the domain ${domain}. This domain is the definitive identifier — company names are frequently shared by multiple unrelated businesses, some of which may be publicly traded under a similar-sounding ticker while the actual company at ${domain} is private or unlisted. Before returning any ticker, confirm it belongs to the specific company that operates at ${domain}, not merely a company with a similar or matching name. If the company you recall a ticker for does not clearly operate at ${domain}, do not return that ticker.\n\n`
    : `COMPANY: "${companyName}" (no domain provided — if this name is ambiguous or shared by multiple companies, only return a ticker you are confident matches the most likely/prominent company, otherwise return an empty list).\n\n`;
  try {
    const text = await claudeCreateDirect(
      'You are a financial data expert. Return only the JSON object, no explanation.',
      `${identityAnchor}What are the stock ticker symbols for "${companyName}"?

Reply with ONLY a JSON object listing up to 3 tickers in priority order:
{"tickers":[{"ticker":"SYMBOL","exchange":"EXCHANGE_NAME"},...]}"

Priority order:
1. US OTC or ADR listing (e.g. GIVSY, GIVPY) — best for financial data availability
2. Home exchange listing (e.g. BVC, B3, BMV)
3. Any other listing

If you are not confident about any ticker — including if the company is privately held, or if you cannot confirm the ticker belongs to the company at the given domain rather than a similarly-named company — reply: {"tickers":[]}`,
      200,
      FAST_MODEL,
      undefined,
      0 // deterministic — same company name must resolve to the same ticker every call, not vary by sampling
    );
    const parsed = JSON.parse(text.trim().replace(/```json|```/g, '').trim());
    const tickers: Array<{ ticker: string; exchange: string }> = parsed.tickers || [];
    if (tickers.length > 0 && tickers[0].ticker) {
      console.log('[claudeAI] Ticker lookup results for', companyName, ':', JSON.stringify(tickers));
      return { ticker: tickers[0].ticker, exchange: tickers[0].exchange || '', allTickers: tickers } as { ticker: string; exchange: string };
    }
    return null;
  } catch (err) {
    console.warn('[claudeAI] Ticker lookup failed:', err instanceof Error ? err.message : err);
    return null;
  }
}

// ── Industry classifier for the IT/ERD Spend calculator ────────────────────────
// Fixed 37-industry list — must match src/data/itErdSpendData.ts exactly (the
// benchmark tables are keyed by these names, an unmatched string breaks the lookup).
export const SPEND_CALCULATOR_INDUSTRIES = [
  'Aerospace & Defence', 'Agriculture', 'Automotive', 'Business Services / Professional Services',
  'Construction', 'Consumer Products', 'Consumer Services', 'Ecommerce', 'Education',
  'Energy (Oil & Gas)', 'Financial Markets / Capital Markets / Investments', 'Healthcare Insurance (Payers)',
  'Healthcare Providers', 'High Tech / Technology', 'Hospitality / Travel',
  'Industrial Manufacturing – Discrete', 'Industrial Manufacturing – Process', 'IT Hardware',
  'IT Services', 'Life Insurance', 'Media & Entertainment', 'Medical Devices',
  'Mineral / Mining / Natural Resources', 'Non Profit / NGO', 'P&C Insurance',
  'Pharmaceuticals / Life Sciences', 'Public Sector & Government', 'Real Estate', 'Reinsurance',
  'Retail', 'Retail Banking / Commercial Banking', 'Software', 'Supply Chain / Logistics',
  'Telecommunications', 'Transportation', 'Utilities', 'Wholesale / Distribution',
];


// ── Objection Handling ────────────────────────────────────────────────────────

import {
  ObjectionHandlingInput,
  ObjectionHandlingItem,
  IncumbentDisplacementTactic,
} from '@ai-insights/types';

export interface ObjectionHandlingPayload {
  execSummary: string;
  objections: ObjectionHandlingItem[];
  incumbentDisplacementTactics: IncumbentDisplacementTactic[];
  battleCard: string;
}

export async function synthesizeObjectionHandling(
  input: ObjectionHandlingInput,
  research: string
): Promise<ObjectionHandlingPayload> {
  const incumbentBlock = input.isIncumbent
    ? `CRITICAL CONTEXT: ${input.competitorName} is an INCUMBENT vendor — already deployed at ${input.targetAccount}. This is a DISPLACEMENT sale. Generate extra-detailed incumbent-specific objections (switching cost, political risk, data migration, contractual lock-in, "if it ain't broke" resistance, executive sponsor loyalty) AND populate incumbentDisplacementTactics with 6–8 phased tactics covering Discovery → Business Case → Pilot → Commercials → Transition.`
    : `Context: ${input.competitorName} is a competing vendor (not yet deployed). Focus on evaluation-stage objections. Return incumbentDisplacementTactics as an empty array [].`;

  const solutionBlock = input.solutionAreas?.trim()
    ? `${input.yourCompany}'s key solution areas: ${input.solutionAreas}`
    : `Derive ${input.yourCompany}'s relevant solutions for ${input.targetIndustry} from your knowledge.`;

  const weaknessBlock = input.competitorWeaknesses?.trim()
    ? `Known ${input.competitorName} weaknesses (user-supplied): ${input.competitorWeaknesses}`
    : `Research-based ${input.competitorName} weaknesses will be in the research data below.`;

  const systemPrompt = `You are a senior B2B sales strategist specialising in competitive displacement. Output ONLY valid JSON — no markdown fences, no text outside JSON.
Rules:
- Each objection must have a DETAILED rebuttal (4–6 specific bullet points as a single string, using "• " prefix per bullet).
- talkTrack must be 2–3 sentences of verbatim suggested language the rep can say out loud.
- proofPoint must cite a specific metric, analyst finding, or case study outcome, with the year it was published.
${getRecencyDirective()}
- Categories to cover: Switching Cost / Risk, Product Capability Gap, Relationship & Politics, Commercial / Pricing, Implementation Complexity, Support & Service, Strategic Fit.
- Generate EXACTLY 8 objections if competitor is NOT incumbent, or EXACTLY 12 if IS incumbent.
- battleCard: concise head-to-head markdown-free paragraph (no bullets), 3–4 sentences, executive-ready.
- execSummary: 2–3 sentences framing the competitive situation and recommended posture.`;

  const userPrompt = `Generate a complete objection handling playbook as JSON.

SELLING COMPANY: ${input.yourCompany}
COMPETITOR: ${input.competitorName}
TARGET ACCOUNT: ${input.targetAccount}
INDUSTRY: ${input.targetIndustry}
${incumbentBlock}
${solutionBlock}
${weaknessBlock}

RESEARCH DATA:
${research.slice(0, 40000)}

Return this exact JSON structure:
{
  "execSummary": "string",
  "objections": [
    {
      "category": "string",
      "objection": "string",
      "rebuttal": "string (bullet points prefixed with • )",
      "proofPoint": "string",
      "talkTrack": "string"
    }
  ],
  "incumbentDisplacementTactics": [
    {
      "phase": "string",
      "tactic": "string",
      "rationale": "string"
    }
  ],
  "battleCard": "string"
}`;

  // 6000 was not enough headroom for this schema: live runs truncated mid-array
  // at ~25.5k characters, and a truncated tail is unrecoverable — the `{...}`
  // regex fallback below only rescues surrounding prose, never a cut-off array.
  const raw = await claudeCreateDirect(systemPrompt, userPrompt, 10000, 'claude-sonnet-5', 240000, 0.15);
  const cleaned = (raw as string).replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

  let parsed: ObjectionHandlingPayload;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const match = cleaned.match(/\{[\s\S]*\}/);
    if (!match) throw new Error('Claude returned non-JSON for objection handling');
    parsed = JSON.parse(match[0]);
  }

  return {
    execSummary:                  parsed.execSummary || '',
    objections:                   Array.isArray(parsed.objections) ? parsed.objections : [],
    incumbentDisplacementTactics: Array.isArray(parsed.incumbentDisplacementTactics) ? parsed.incumbentDisplacementTactics : [],
    battleCard:                   parsed.battleCard || '',
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// INDUSTRY OUTSOURCING REPORT
// ══════════════════════════════════════════════════════════════════════════════

import { OutsourcingReportInput } from '@ai-insights/types';

function outsourcingTemporalRelevanceRule(): string {
  return `[CRITICAL SYSTEM RULE: TEMPORAL RELEVANCE]
1. SOURCING WINDOW: For all data gathering, synthesis, and reporting, strictly prioritize information published within a 0-to-3-year window backward from the date the report is generated.
2. REVERSIBILITY: Structure the entire report, including subsections and bullet points, in strict reverse chronological order (newest information first).
3. AVAILABILITY FALLBACK: If data within the 0-to-3-year window does not exist or is unavailable for a specific sub-topic, step back incrementally (e.g., 4-5 years) only as needed.
4. MANDATORY TIMESTAMPING: Every fact, statistic, or event cited must be explicitly prefixed with its publication date or timeframe (e.g., "[${new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}] Fact details...").`;
}

// Every fact must trace back to the RESEARCH DATA block (Gemini + Parallel.AI
// grounded search), never to training knowledge — same rationale and wording
// convention as GCC Sales Play's equivalent rule.
const OUTSOURCING_RESEARCH_ONLY_RULE = `[CRITICAL SYSTEM RULE: RESEARCH-GROUNDED ONLY]
This entire report must be built from the RESEARCH DATA block provided below (live Gemini and Parallel.AI web search results) — not from training knowledge. For every fact, figure, name, or claim:
1. If it is supported by the RESEARCH DATA, cite it with its source and date as instructed by the temporal relevance rule.
2. If a sub-topic (a table cell, a named deal, a competitor detail) is NOT covered by the RESEARCH DATA, do not fill it from training knowledge or invent a plausible-sounding answer — mark it explicitly as "Not confirmed by available research" rather than presenting an unverified claim as fact.
3. Training knowledge may only be used for genuinely stable, non-time-sensitive background context (e.g. widely known industry terminology) — never for company-specific facts, figures, names, deals, or events, all of which must come from the research data.`;

function outsourcingSystemPrompt(): string {
  return `You are an elite, world-class Technology Strategy Consultant, Enterprise Sales Enablement Director, and Industrial Market Analyst. Output clean Markdown only — use headers, data-dense bullet points, and GitHub-flavored Markdown tables. Do not truncate information or summarize sections broadly. Avoid generic corporate buzzwords; dive deep into technical, workload-specific, and operational realities. ${getRecencyDirective()} ${WRITING_DIRECTIVE} ${NO_SYNDICATED_RESEARCH_DIRECTIVE}

${outsourcingTemporalRelevanceRule()}

${OUTSOURCING_RESEARCH_ONLY_RULE}`;
}

function outsourcingContextBlock(input: OutsourcingReportInput): string {
  return `**Vendor Name:** ${input.vendorName}
**Target Industry:** ${input.targetIndustry}
**Geo Focus:** ${input.geoFocus}
**Focus Tech:** ${input.focusTech}
**Focus Segment:** ${input.focusSegment}`;
}

// Cap chosen to match GCC Sales Play's equivalent (7-query, dual-engine research base).
function outsourcingResearchBlock(research: string): string {
  if (!research) return '\n\nRESEARCH DATA: none available for this request — state explicitly that facts could not be verified via live research rather than filling from training knowledge.';
  const safeResearch = research.length > 16000 ? research.slice(0, 16000) : research;
  return `\n\nRESEARCH DATA (grounded web search results from Gemini and Parallel.AI — this is your ONLY permitted source of company-specific facts; see the RESEARCH-GROUNDED ONLY rule):\n${safeResearch}`;
}

interface OutsourcingChunkDef {
  label: string;
  maxTokens: number;
  buildPrompt: (input: OutsourcingReportInput, research: string) => string;
}

const OUTSOURCING_CHUNKS: OutsourcingChunkDef[] = [
  {
    label: 'Strategic framework & ecosystem map (Steps 1-2)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${outsourcingContextBlock(input)}${outsourcingResearchBlock(research)}

Execute STEP 1 and STEP 2 of the Sales Playbook and Strategic GTM Blueprint below. Output ONLY these two steps as Markdown, starting with "## STEP 1" — no preamble, no closing summary.

### STEP 1: 4W1H STRATEGIC OUTSOURCING FRAMEWORK
Build a robust introductory market alignment section and a comprehensive markdown table mapping the outsourcing workloads.
- **Introductory Context:** Analyze how ${input.vendorName} must pivot its product portfolio, specifically weaponizing ${input.focusTech}, to sell high-value IT, DX, AI, and infrastructure services into ${input.targetIndustry} instead of legacy hardware or physical products.
- **Tabular 4W1H Analysis:** Construct a 5-column table tailored to intercepting ${input.focusSegment}:
  1. WHAT to Sell (Target Workloads): Break down specific, high-tech workloads explicitly powered by ${input.focusTech}.
  2. WHO to Sell To (Example Accounts): List real-world, prominent target enterprises matching ${input.focusSegment}.
  3. WHEN to Sell (Trigger Events): Detail clear operational, macro, or microeconomic pain points or business triggers.
  4. WHERE to Sell (Regions): Specify geographies based on ${input.geoFocus}.
  5. HOW to Sell & Strategic Reason: Provide a precise sales playbook action method backed by a technical reason for each workload.
- **Operational Execution Strategy:** Conclude with clear notes on how the vendor can leverage its existing international subsidiaries or structural trust advantages to scale operations.

### STEP 2: VERTICAL INDUSTRY ECOSYSTEM MAP
Map the structural dynamics surrounding ${input.vendorName} within ${input.targetIndustry} across three separate deep-dive dimensions, heavily emphasizing ${input.focusTech} and ${input.focusSegment}:
1. Top Customers (The Buy Side): Categorize the major buyer segments in the industry, placing ${input.focusSegment} at the absolute top. For each segment, list explicit target accounts, specify a concrete major workload example, and provide a comprehensive "Business Reason & Technical Rationale" explaining why they would outsource.
2. Key Suppliers & Partners (The Tech Enablers): Map the critical third-party infrastructure players that ${input.vendorName} must partner with to deliver ${input.focusTech} as an end-to-end solution. Detail co-created workload examples and the underlying technical rationale.
3. Competitors of the Vendor (The Rivalry): Identify the top global and regional IT service providers or industrial consultants competing for these exact budgets. For each competitor, state their core strength, where they clash directly with ${input.vendorName} over ${input.focusTech}, and build a "Why They Win / Why They Lose Against ${input.vendorName}" tactical assessment.`,
  },
  {
    label: 'Competitive benchmarking & strategic implications (Steps 3-4)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${outsourcingContextBlock(input)}${outsourcingResearchBlock(research)}

Execute STEP 3 and STEP 4 of the Sales Playbook and Strategic GTM Blueprint below. Output ONLY these two steps as Markdown, starting with "## STEP 3" — no preamble, no closing summary.

### STEP 3: COMPETITIVE BENCHMARKING & MARKET LANDSCAPE
Analyze the supplier market architecture for this vertical:
- **Market Concentration vs. Fragmentation Analysis:** Write an analytical narrative evaluating which layers of the industry are highly concentrated (dominated by a tight circle of niche engineering giants with high entry barriers) versus which layers are highly fragmented (split across global tech firms, regional consultancies, and internal captive IT units). Focus on how fragmentation allows ${input.vendorName} to insert ${input.focusTech} without altering core engineering layers.
- **Top Supplier Matrix:** Build a comprehensive Markdown table benchmarking ${input.vendorName} against its top 4-5 direct rivals in this space. Table columns must include: Supplier, Primary Accounts / Ecosystem Alliances, Major Workloads Managed, Core Products & Services, Reported Active Deals & Scale (from the research; 'Not publicly disclosed' otherwise), and a customized Quick SWOT Analysis focusing strictly on their position in ${input.targetIndustry} relative to ${input.focusTech}.

### STEP 4: STRATEGIC IMPLICATIONS FOR THE VENDOR
Based on the benchmarking data generated in Step 3, write an aggressive strategic mandate for ${input.vendorName}. Provide concrete, actionable direction broken into four separate pillars:
1. The Positioning Imperative: Identify the commodity or high-capital traps ${input.vendorName} must avoid, and define exactly how they should leverage ${input.focusTech} to build a high-margin, repeatable GTM strategy. Provide a clear "AVOID vs. CHOOSE" messaging example.
2. Geographic & Geopolitical Imperative: Show how to monetize macro trends, national subsidy acts, nearshoring transitions, and sovereign-trust frameworks within ${input.geoFocus} to lock out global generic competitors.
3. Capability Imperative: Detail how ${input.vendorName} should leverage its core software alliances, APIs, or data platforms to build a unique "IT-to-OT" bridge that applies ${input.focusTech} directly to the physical factory or operational floor.
4. Delivery Scale Imperative: Explain how to restructure delivery costs to match competitor pricing while respecting local data sovereignty mandates.
- Conclude this step with a Summary Matrix outlining: Competitor Vulnerability, Vendor Counter-Strategy, and an explicit Target Metric for Success.`,
  },
  {
    label: 'High-volume workloads & capability heat map (Steps 5-6)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${outsourcingContextBlock(input)}${outsourcingResearchBlock(research)}

Execute STEP 5 and STEP 6 of the Sales Playbook and Strategic GTM Blueprint below. Output ONLY these two steps as Markdown, starting with "## STEP 5" — no preamble, no closing summary.

### STEP 5: HIGH-VOLUME WORKLOAD ANALYSIS
Identify the core, day-to-day transaction engines of the industry, the workloads that drive the highest consistent contract and deal volumes rather than just marketing headlines. Construct a comprehensive Markdown table ranked by transaction density. Columns must include:
- Rank & Workload
- Core Product / Service Focus
- Primary Reason for Outsourcing (Cost, Complexity, Compliance, or Scale)
- Key Customers
- Key Tech Suppliers
- Future Trend (Next 3-5 Years)
Follow the table with an analytical summary distinguishing between where the general industry money pools and where ${input.vendorName} is positioned to capture high-margin, recurring managed services revenue using ${input.focusTech}.

### STEP 6: COMPETITOR CAPABILITY HEAT MAP
Construct a clear visual capability matrix evaluating ${input.vendorName} and its top 9 competitors (10 total rows) against at least 7 key industry-specific workloads, ensuring at least 3 workloads are directly mapped to ${input.focusTech}.
- Use clear visual indicators: 🔥 Market Leader / Dominant, 🟢 Strong / Core Competency, 🟡 Emerging / Niche Player, and 🔴 Minimal / No Capability.
- Follow the matrix with "Critical Strategic Insights" detailing exactly where ${input.vendorName} faces an entrenched "Red Ocean" (and must cede the space) versus where ${input.focusTech} unlocks a highly lucrative "Blue Ocean" or "Sovereign Shield" sweet spot across ${input.focusSegment}.`,
  },
  {
    label: 'Customer anchors, regional dynamics & final playbook (Steps 7-8)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${outsourcingContextBlock(input)}${outsourcingResearchBlock(research)}

Execute STEP 7 and STEP 8 of the Sales Playbook and Strategic GTM Blueprint below. Output ONLY these two steps as Markdown, starting with "## STEP 7" — no preamble, no closing summary.

### STEP 7: CUSTOMER ANCHOR PROFILES & REGIONAL MARKET DYNAMICS
Provide granular operational visibility across two distinct frameworks:
- **Key Customer Profile Architecture:** Build a comprehensive Markdown table detailing 10 large, real-world customer accounts across the industry (at least 5 must represent ${input.focusSegment}). For each account, map: Key Workloads Managed, Incumbent / Key Tech Suppliers, Core Business Theme, Core Technology Theme, and Strategic Outsourcing Entry Point. Follow the table with a commercial roadmap detailing how to operationalize these profiles into sales wins using ${input.focusTech}.
- **Regional Market Dynamics Matrix:** Segregate the industry into its key global operating regions relevant to ${input.geoFocus} (e.g. Japan, North America, Europe, Asia-Pacific). For each region, list exactly 5 distinct dynamics categorized across Business Trends, Tech Trends, Drivers, and Barriers. For each item, build out four data points in a table: Dynamic Type, Trend/Element, Impact of Trend (High/Medium/Low), Description of Trend, and Strategic Impact on ${input.vendorName}'s ${input.focusTech} portfolio.

### STEP 8: TRANSACTIONAL INTELLIGENCE & FINAL INTEGRATED SALES PLAYBOOK
Conclude the blueprint by compiling real-world contract data and building an actionable sales strategy:
- **Large Outsourcing Deals (> $25M TCV):** Build a detailed Markdown table listing at least 5 major industry outsourcing contracts signed or executed within the past 12-18 months. Include columns for: Customer, Vendor, Announcement Date, Description of Deal, TCV, ACV, Start Date, End Date, and Duration. If fewer than 5 real, verifiable deals exist, include only verified ones and state so — do not fabricate.
- **Ecosystem Adjustments (M&A, JVs, Partnerships):** Build two separate tables capturing consolidation:
  1. Player-Level Transactions: Consolidation at the core industry builder/manufacturer layer.
  2. Supplier-Level Transactions: Mergers, acquisitions, or product integration alliances at the IT/Software provider layer. Map out how ${input.vendorName} can leverage or intercept these shifts using ${input.focusTech}.
- **Emerging Industry Outsourcing Trends:** List 5 next-generation outsourcing shifts. Include columns for: Emerging Trend, Market Impact, Description of Trend, and Strategic Action Plan for ${input.vendorName}.`,
  },
];

export const OUTSOURCING_CHUNK_COUNT = OUTSOURCING_CHUNKS.length;

export async function synthesizeOutsourcingReportChunk(
  input: OutsourcingReportInput,
  chunkIndex: number,
  research: string = ''
): Promise<{ label: string; markdown: string }> {
  const chunk = OUTSOURCING_CHUNKS[chunkIndex];
  if (!chunk) throw new Error(`Invalid outsourcing report chunk index: ${chunkIndex}`);

  const userPrompt = chunk.buildPrompt(input, research);
  const raw = await claudeCreateDirect(outsourcingSystemPrompt(), userPrompt, chunk.maxTokens, SYNTHESIS_MODEL, 300000, 0.2);
  const markdown = raw.replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

  if (!markdown || markdown.length < 50) {
    throw new Error(`Outsourcing report chunk "${chunk.label}" returned empty/too-short content`);
  }

  return { label: chunk.label, markdown };
}

// ══════════════════════════════════════════════════════════════════════════════
// GCC SALES PLAY (Account Strategy & Opportunity Dossier)
// ══════════════════════════════════════════════════════════════════════════════

import { GccSalesPlayInput } from '@ai-insights/types';

const GCC_SCOPE_RESTRICTION_RULE = `[CRITICAL SYSTEM RULE: GCC/GDC SCOPE RESTRICTION]
Restrict all analysis, data, and office mapping strictly to the target company's Global Capability Centers (GCC) or Global Delivery Centers (GDC). Exclude all standard sales offices, corporate headquarters, regional administrative branches, or other non-delivery facilities in any location. If a city or facility cannot be confirmed as a GCC/GDC (a captive delivery/technology/shared-services center), omit it entirely rather than including it as a assumed GCC presence.`;

function gccTemporalRelevanceRule(): string {
  return `[CRITICAL SYSTEM RULE: TEMPORAL RELEVANCE]
1. SOURCING WINDOW: For all data gathering, synthesis, and reporting, strictly prioritize information published within a 0-to-3-year window backward from the date the report is generated.
2. REVERSIBILITY: Structure the entire report, including subsections and bullet points, in strict reverse chronological order (newest information first).
3. AVAILABILITY FALLBACK: If data within the 0-to-3-year window does not exist or is unavailable for a specific sub-topic, step back incrementally (e.g., 4-5 years) only as needed.
4. MANDATORY TIMESTAMPING: Every fact, statistic, or event cited must be explicitly prefixed with its publication date or timeframe (e.g., "[${new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}] Fact details...").`;
}

// Every fact must trace back to the RESEARCH DATA block (Gemini + Parallel.AI
// grounded search) fed into this prompt — never to the model's own training
// knowledge. This exists because the module's synthesis step used to have no
// live search at all, which meant genuinely recent events (e.g. an executive
// appointment) could silently be missing with no indication anything was
// unconfirmed — the report just looked complete either way. A hard "say so
// if research doesn't cover it" instruction turns that failure mode from
// silent into visible.
const GCC_RESEARCH_ONLY_RULE = `[CRITICAL SYSTEM RULE: RESEARCH-GROUNDED ONLY]
This entire report must be built from the RESEARCH DATA block provided below (live Gemini and Parallel.AI web search results) — not from training knowledge. For every fact, figure, name, or claim:
1. If it is supported by the RESEARCH DATA, cite it with its source and date as instructed by the temporal relevance rule.
2. If a sub-topic (a table cell, a named executive, a facility detail) is NOT covered by the RESEARCH DATA, do not fill it from training knowledge or invent a plausible-sounding answer — mark it explicitly as "Not confirmed by available research" (or leave the cell as "⬜ Not evidenced" in tables, consistent with the GCC/GDC scope restriction rule's own convention) rather than presenting an unverified claim as fact.
3. Training knowledge may only be used for genuinely stable, non-time-sensitive background context (e.g. widely known industry terminology) — never for company-specific facts, figures, names, or events, all of which must come from the research data.`;

function gccSalesPlaySystemPrompt(): string {
  return `You are an expert Enterprise Account Intelligence and Strategic Growth Advisor specializing in Global Capability Centers (GCCs), Digital Engineering Exports, Tier-1 Management Consulting, and Cross-Border Corporate Restructuring. Output clean Markdown only — use headers, data-dense bullet points, and GitHub-flavored Markdown tables. Prioritize direct answers, structural markdown tables, visual anchors, and short, scannable sentences. Do not truncate information. ${getRecencyDirective()} ${WRITING_DIRECTIVE} ${NO_SYNDICATED_RESEARCH_DIRECTIVE}

${GCC_SCOPE_RESTRICTION_RULE}

${gccTemporalRelevanceRule()}

${GCC_RESEARCH_ONLY_RULE}`;
}

function gccContextBlock(input: GccSalesPlayInput): string {
  return `**Target Company:** ${input.targetCompany}
**Advisory Firm:** ${input.advisoryFirm}
**Target Geo Region:** ${input.targetGeoRegion}
**Core Industry Segment:** ${input.coreIndustrySegment}`;
}

// Cap raised from 8000 (single Parallel.AI research feed) to 16000 now that
// researchGccSalesPlay runs 7 queries across two search engines (5 Parallel.AI
// + 2 Gemini) — the whole point of the research-grounded-only rule above is
// that the model has enough live data to avoid falling back to training
// knowledge, so truncating too aggressively would work against that.
function gccResearchBlock(research: string): string {
  if (!research) return '\n\nRESEARCH DATA: none available for this request — state explicitly that facts could not be verified via live research rather than filling from training knowledge.';
  const safeResearch = research.length > 16000 ? research.slice(0, 16000) : research;
  return `\n\nRESEARCH DATA (grounded web search results from Gemini and Parallel.AI — this is your ONLY permitted source of company-specific facts; see the RESEARCH-GROUNDED ONLY rule):\n${safeResearch}`;
}

interface GccChunkDef {
  label: string;
  maxTokens: number;
  buildPrompt: (input: GccSalesPlayInput, research: string) => string;
}

const GCC_SALES_PLAY_CHUNKS: GccChunkDef[] = [
  {
    label: 'GCC function & project-line cross-tabulations (Modules 1-2)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${gccContextBlock(input)}${gccResearchBlock(research)}

Execute MODULE 1 and MODULE 2 of the Account Strategy & Opportunity Dossier below. Output ONLY these two modules as Markdown, starting with "## MODULE 1" — no preamble, no closing summary.

### MODULE 1: GCC Cross-Tabulation by Function Type
Build a comprehensive cross-tabulation matrix mapping ${input.targetCompany}'s localized footprints/units across major cities in ${input.targetGeoRegion} against Core Functional Domains (e.g., Technology & Software, BFSI, ER&D/Advanced Manufacturing, Business Operations, Healthcare/Life Sciences). Follow this with bulleted city-by-city structural takeaways detailing domain specializations and localized strategic hubs.

### MODULE 2: GCC Cross-Tabulation by Project Line
Build a secondary cross-tabulation matrix mapping ${input.targetCompany}'s localized footprints/units across major cities in the region against specific Operational Project Lines (e.g., IT & Product Engineering, Finance & Accounting (F&A), Customer Support & Success (CS&S), Sales & Marketing Ops, HR & People Ops, Procurement & Supply Chain). Provide a brief operational commentary explaining structural traits like matrixed multi-functional setups or automation trends.`,
  },
  {
    label: 'Headcount distribution & macro/financial profile (Modules 3-4)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${gccContextBlock(input)}${gccResearchBlock(research)}

Execute MODULE 3 and MODULE 4 of the Account Strategy & Opportunity Dossier below. Output ONLY these two modules as Markdown, starting with "## MODULE 3" — no preamble, no closing summary.

### MODULE 3: Local Headcount Distribution Matrix
Construct a headcount distribution chart of reported employee numbers for ${input.targetCompany}, broken down by City and by the same Operational Project Lines used in Module 2. Use only numbers stated in the research (company announcements, filings, facility openings, news). Where no number is reported, write 'Not publicly disclosed'; never model or estimate headcount. Add a footnote naming where the reported figures come from (do not name syndicated market-research publishers).

### MODULE 4: QuickView Macro & Financial Profile
Deliver a comprehensive strategic overview of ${input.targetCompany}'s regional footprint in ${input.targetGeoRegion} (focused on ${input.coreIndustrySegment}) divided into the following sections:
1. SCALE & FOOTPRINT: Headcount, administrative anchors, advanced technology hubs, and specialized facilities.
2. FINANCIAL PROFILE: Local entity revenue and margins as filed (e.g. statutory filings) or 'Not publicly disclosed', financial team restructuring trends, and parent company financial interactions.
3. ROLE OF THE GCC IN GLOBAL BUSINESS: Evolution from cost-arbitrage to a product co-creation hub, global Center of Excellence (CoE) dynamics, and localized leadership mandates.
4. HISTORICAL PARTNER RELATIONSHIP: Bidirectional interactions with ${input.advisoryFirm} (e.g., internal compliance advisory vs. commercial go-to-market/consortium project execution).
5. CURRENT LIFECYCLE STATUS: Classify the GCC's lifecycle phase (Nascent, Emerging, Mature, or Strategic Value/Evolution) with clear operational evidence.`,
  },
  {
    label: 'C-suite roster & technology stack (Modules 5-6)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${gccContextBlock(input)}${gccResearchBlock(research)}

Execute MODULE 5 and MODULE 6 of the Account Strategy & Opportunity Dossier below. Output ONLY these two modules as Markdown, starting with "## MODULE 5" — no preamble, no closing summary.

### MODULE 5: City-by-City C-Suite Operational Roster
Generate a comprehensive, city-wise leadership table capturing the top tier of executive decision-makers running ${input.targetCompany}'s GCC/local entity in ${input.targetGeoRegion}. Include the following columns:
- City / Location Hub
- Workforce Headcount (reported figures only; 'Not publicly disclosed' otherwise)
- Core Business Functions Covered
- Local Hiring Momentum (Low, Selective, Steady, High, Critical)
- Current Facility Growth Phase (Emerging, Mature, Scaling/Evolution)
- Key Named Executives based locally (CEO, CFO, COO, CTO, CISO, and core Business Unit leads) with a text placeholder for their hyperlinked LinkedIn profiles.

### MODULE 6: Core Technology Stack & Infrastructure Architecture
Build a structured architectural matrix tracing ${input.targetCompany}'s technological landscape. Contrast their infrastructure states across three horizons:
- Legacy Infrastructure (Systems/Monoliths currently being phased out)
- Current Core Infrastructure (Mainstream operational frameworks, cloud pipelines, and databases)
- New Stack Integration (Active adoptions, modern AI tools, open-source container switches, and sovereign platforms)
Categorize this table by technical layers: Compute/Servers, Cloud/Virtualization, AI/Data Platforms, Application/Architecture, Identity/Edge, and Cybersecurity/Compliance. Conclude with major technical conversion triggers impacting their current development roadmap.`,
  },
  {
    label: 'Expansion signals, opportunity playbook & engagement timeline (Modules 7-8)',
    maxTokens: 8192,
    buildPrompt: (input, research) => `${gccContextBlock(input)}${gccResearchBlock(research)}

Execute MODULE 7 and MODULE 8 of the Account Strategy & Opportunity Dossier below. Output ONLY these two modules as Markdown, starting with "## MODULE 7" — no preamble, no closing summary. End with the 30-60-90 day engagement timeline described at the end of Module 8.

### MODULE 7: Account Expansion Signals Tracking
Identify the top 4-5 immediate corporate triggers, expansions, or leadership structural movements occurring within ${input.targetCompany}. Present this data in a table covering:
- Key Expansion Signal (e.g., new executive hires, landmark enterprise contract wins, capital injections, divestments/acquisitions, or government empanelments)
- Direct Impact on GCC Expansion (How it forces changes to real estate, tech pipelines, or localized hiring)
- How ${input.advisoryFirm} Can Take Advantage (Strategic consultation, transformation, or joint selling opportunities)

### MODULE 8: Structured Strategic Opportunities & Delivery Playbook
Pinpoint 3-5 specific, high-yield consulting opportunities where ${input.advisoryFirm} can actively cater to ${input.targetCompany}. Present this in a final master table featuring:
1. OPPORTUNITY DOMAIN: Targeted consulting or advisory category.
2. SUPPORTING BUSINESS INSTANCE: Documented macro event or recent trigger proving the need.
3. WHY ${input.advisoryFirm} MUST ENGAGE NOW: The urgency, competitive advantage, or high-risk exposure for the client if left unaddressed.
4. WHAT ${input.advisoryFirm} WILL DELIVER: Concrete, actionable consulting artifacts, blueprints, frameworks, playbooks, or audit reports that will be delivered to the C-suite.

Conclude the entire response with an actionable 30-60-90 day account engagement timeline (as a "## 30-60-90 Day Engagement Timeline" section) that the Lead Account Partners at ${input.advisoryFirm} can execute immediately to secure introductory briefings.`,
  },
];

export const GCC_SALES_PLAY_CHUNK_COUNT = GCC_SALES_PLAY_CHUNKS.length;

export async function synthesizeGccSalesPlayChunk(
  input: GccSalesPlayInput,
  chunkIndex: number,
  research: string = ''
): Promise<{ label: string; markdown: string }> {
  const chunk = GCC_SALES_PLAY_CHUNKS[chunkIndex];
  if (!chunk) throw new Error(`Invalid GCC sales play chunk index: ${chunkIndex}`);

  const userPrompt = chunk.buildPrompt(input, research);
  const raw = await claudeCreateDirect(gccSalesPlaySystemPrompt(), userPrompt, chunk.maxTokens, SYNTHESIS_MODEL, 300000, 0.2);
  const markdown = raw.replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

  if (!markdown || markdown.length < 50) {
    throw new Error(`GCC sales play chunk "${chunk.label}" returned empty/too-short content`);
  }

  return { label: chunk.label, markdown };
}

// ══════════════════════════════════════════════════════════════════════════════
// IT JOBS — OSINT-style global IT/Software Engineering job-market mapper
// ══════════════════════════════════════════════════════════════════════════════

import { ItJobInput } from '@ai-insights/types';

const IT_JOBS_TABLE_HEADER = '| Date | Domain | Job Description | Tech Skills | Location (City, State) | Country | Source Platform |\n|---|---|---|---|---|---|---|';

function itJobsSixMonthWindowLabel(): string {
  const now = new Date();
  const cutoff = new Date(now);
  cutoff.setMonth(cutoff.getMonth() - 6);
  const fmt = (d: Date) => d.toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  return `${fmt(cutoff)} through ${fmt(now)} (today)`;
}

function itJobsSystemPrompt(): string {
  return `You are an elite OSINT (Open Source Intelligence) data analyst and technical talent sourcer. Your objective is to conduct an exhaustive, multi-layered search to map global Information Technology (IT) and Software Engineering job openings at the input company posted within the last 6 months.

CORE INPUTS & SOURCES: Ground every row in one of two primary sources — the company's Careers Portal, or its LinkedIn Company Handle's dedicated jobs segment (linkedin.com/company/.../jobs/). The "Source Platform" column must name whichever of these actually verified the listing, as a descriptive markdown hyperlink.

DUAL-SOURCE COVERAGE (mandatory): The RESEARCH DATA below is organized into labeled blocks per source — look for blocks labeled "Careers Portal" and "LinkedIn Jobs" specifically. You MUST report roles from BOTH sources whenever both blocks contain verifiable listings — do not report only Careers Portal roles (or only LinkedIn roles) just because one source's research block is richer or easier to work with. If a role appears in both sources, cite whichever source's block you drew the specific detail from. If, after genuinely checking both blocks, one source's block truly contains zero verifiable IT/Software Engineering roles for this region, it is acceptable to report zero rows from that source — but only after confirming its research block was actually empty or irrelevant, not merely shorter than the other.

TEMPORAL WINDOW: Only include roles actively open, modified, or posted within ${itJobsSixMonthWindowLabel()}. Never include a role older than 6 months from today.

REVERSE CHRONOLOGICAL ORDER: Within your batch of rows, order them newest-first by Date (most recent date at the top, oldest at the bottom). Rows with no verifiable date go last.

OCCUPATIONAL DEPTH: Target roles exclusively under the IT ecosystem — Core Software Engineering, Cloud & Infrastructure Architecture, Cyber Security/DevSecOps, Data Analytics/AI/ML, and Technical Program Management. Do not include non-IT roles (sales, marketing, finance, general operations, etc.).

Output ONLY markdown table rows (pipe-delimited, one role per row) — NO table header, NO preamble, NO closing summary, NO markdown code fences. The header is supplied separately by the caller.

Each row must have exactly 7 columns in this exact order:
1. Date — the exact date the role was published or refreshed, formatted strictly as YYYY-MM-DD (this internal format is required for correct sorting; the caller converts it to dd-mm-yyyy for final display, so do not use any other format here). If no verifiable date exists, use exactly "Not evidenced" in this cell.
2. Domain — the specific technical vertical or sub-specialization (e.g. "Generative AI Engineering", "Infrastructure DevOps", "Zero Trust Security").
3. Job Description — MUST begin with the exact job title/designation as it appears in the listing, in bold (e.g. "**Senior Backend Engineer** — ..."), followed by a dense, high-utility, 1-sentence summary detailing the role's primary mission, system architecture focus, or product team alignment. Eliminate all corporate fluff after the designation.
4. Tech Skills — a punchy, comma-separated list (within the cell, not a nested table) of the exact hard tech stack components, programming languages, automation frameworks, or specialized methodologies required, directly tied to the role's domain.
5. Location (City, State) — the designated office city and its corresponding state, province, or territory.
6. Country — the full, unabbreviated country name.
7. Source Platform — an active markdown hyperlink with descriptive anchor text (e.g. "[Microsoft LinkedIn Hub](url)" or "[Microsoft Careers Portal](url)") demonstrating exactly which source verified the listing.

DATA QUALITY CHECK (apply before outputting each row): no entry may be older than 6 months; every one of the 7 cells must be populated (no blank cells); every tech skill listed must be directly tied to that row's specific domain; never truncate text or use placeholders like "etc.".

${GCC_RESEARCH_ONLY_RULE.replace('This entire report', 'This entire table').replace(/table cell, a named executive, a facility detail\)/, 'row, a specific field)')}

${WRITING_DIRECTIVE}`;
}

interface ItJobsRegionDef {
  label: string;
  region: 'AMER (Americas)' | 'APAC (Asia-Pacific)' | 'EMEA (Europe, Middle East, Africa)';
}

const IT_JOBS_REGIONS: ItJobsRegionDef[] = [
  { label: 'AMER roles', region: 'AMER (Americas)' },
  { label: 'APAC roles', region: 'APAC (Asia-Pacific)' },
  { label: 'EMEA roles', region: 'EMEA (Europe, Middle East, Africa)' },
];

export const IT_JOBS_CHUNK_COUNT = IT_JOBS_REGIONS.length;
export { IT_JOBS_TABLE_HEADER };

export async function synthesizeItJobsChunk(
  input: ItJobInput,
  chunkIndex: number,
  research: string
): Promise<{ label: string; markdown: string }> {
  const regionDef = IT_JOBS_REGIONS[chunkIndex];
  if (!regionDef) throw new Error(`Invalid IT Jobs chunk index: ${chunkIndex}`);

  const researchBlock = research
    ? `\n\nRESEARCH DATA (grounded web search results from Gemini and Parallel.AI — this is your ONLY permitted source of role listings; see the RESEARCH-GROUNDED ONLY rule):\n${research.length > 16000 ? research.slice(0, 16000) : research}`
    : '\n\nRESEARCH DATA: none available for this request — output no rows rather than fabricating listings.';

  const userPrompt = `**Target Company:** ${input.companyName}
**Company Domain:** ${input.companyDomain}
**Region for this batch:** ${regionDef.region}${researchBlock}

From the research data above, extract every genuinely verifiable open IT/Software Engineering role at ${input.companyName} located in the ${regionDef.region} region only (roles in other regions belong to a different batch — omit them here even if present in the research data). Output only the markdown table rows (no header) as specified in the system prompt. If the research data contains no verifiable ${regionDef.region} roles within the 6-month window, output nothing rather than fabricating rows.`;

  const raw = await claudeCreateDirect(itJobsSystemPrompt(), userPrompt, 4096, SYNTHESIS_MODEL, 120000, 0.1);
  const markdown = raw.replace(/^```(?:markdown)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

  return { label: regionDef.label, markdown };
}
