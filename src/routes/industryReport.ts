import { trackJobSources } from '../services/sourceVerification';
import { Router, Request, Response } from 'express';
import { aiLimiter } from '../middleware/rateLimiter';
import {
  createIndustryReportJob,
  getIndustryReportJob,
  runIndustryReportV2,
  scopeWithWizard,
  subscribeToJob,
  unsubscribeFromJob,
  abortJob,
  getJobManager as getIndustryJobManager,
} from '../services/industryReportService';
import { continueIndustryReport } from '../services/industryReportService';
import { handleJobError } from '../utils/jobErrorHandler';
import { registerJobStart, extractLabel } from '../services/reportRegistry';
import { dedupeJobStart } from '../services/jobDedupe';

const router = Router();

// POST /api/industry-report/scope — Wizard: extract scope + suggest segments & players
router.post('/scope', aiLimiter, async (req: Request, res: Response) => {
  const { industry, subIndustry, focusAreas, geography, excludeRegion, query, selectedSections } = req.body;

  const effectiveQuery = industry || query;
  if (!effectiveQuery || typeof effectiveQuery !== 'string' || effectiveQuery.trim().length < 3) {
    res.status(400).json({ error: 'industry or query is required (minimum 3 characters)' });
    return;
  }

  try {
    const result = await scopeWithWizard({
      query: effectiveQuery.trim(),
      industry: industry?.trim() || undefined,
      subIndustry: subIndustry?.trim() || undefined,
      focusAreas: focusAreas || undefined,
      geography: geography?.trim() || undefined,
      excludeRegion: excludeRegion?.trim() || undefined,
      selectedSections: selectedSections || undefined,
    });
    res.json(result);
  } catch (err: unknown) {
    console.error('[industryReport] Scope wizard error:', err);
    const message = err instanceof Error ? err.message : 'Scope extraction failed';
    res.status(500).json({ error: message });
  }
});

// POST /api/industry-report/generate — Wizard: generate full report with selected segments & players
router.post('/generate', aiLimiter, (req: Request, res: Response) => {
  const { scope, selectedSegments, selectedPlayers, allPlayers } = req.body;

  if (!scope || !scope.industry) {
    res.status(400).json({ error: 'scope with industry is required' });
    return;
  }

  // Reject a malformed selection up front. Previously these went straight
  // through: a null or shapeless entry then threw while building each
  // section's prompt, failing all 12 identically AFTER a full research pass
  // had already run — roughly 12 minutes and a report's worth of API credits
  // spent to produce nothing. Note segments are keyed by `label` and players
  // by `name`, an easy thing to get wrong when calling the API directly, so
  // the error says which field is expected rather than just "invalid".
  const badSelection = (items: unknown, kind: 'segment' | 'player'): string | null => {
    if (items === undefined || items === null) return null;
    if (!Array.isArray(items)) return `${kind}s must be an array`;
    const key = kind === 'segment' ? 'label' : 'name';
    const bad = items.findIndex((it) => {
      if (typeof it === 'string') return !it.trim();
      if (!it || typeof it !== 'object') return true;
      const rec = it as Record<string, unknown>;
      const value = rec[key] ?? rec[kind === 'segment' ? 'name' : 'label'];
      return typeof value !== 'string' || !value.trim();
    });
    if (bad === -1) return null;
    return `selected${kind === 'segment' ? 'Segments' : 'Players'}[${bad}] is not usable — each entry must be a non-empty string or an object with a non-empty "${key}"`;
  };

  for (const [items, kind] of [
    [selectedSegments, 'segment'],
    [selectedPlayers, 'player'],
    [allPlayers, 'player'],
  ] as const) {
    const problem = badSelection(items, kind);
    if (problem) {
      res.status(400).json({ error: problem });
      return;
    }
  }

  // Merge selections into scope
  const enrichedScope = {
    ...scope,
    selectedSegments: selectedSegments || [],
    selectedPlayers: selectedPlayers || [],
    allPlayers: allPlayers || selectedPlayers || [],
  };

  const input = { query: scope.industry, geography: scope.geography };

  const { jobId, isNew } = dedupeJobStart(
    'industry-report',
    enrichedScope,
    (id) => getIndustryReportJob(id)?.status,
    (status) => status === 'error',
    () => createIndustryReportJob(input)
  );
  if (isNew) {
    // extractLabel only inspects top-level fields, but this route nests the
    // industry inside `scope`, so every Industry Report was registered as
    // "Untitled" and showed that way in Report History.
    registerJobStart('industry-report', jobId, extractLabel({ ...req.body, industry: scope.industry }));
    const manager = getIndustryJobManager();
    runIndustryReportV2(jobId, enrichedScope).catch((err) =>
      handleJobError(jobId, err, manager)
    );
  }

  res.status(202).json({ jobId });
});

// POST /api/industry-report/:jobId/abort — Cancel a running report
router.post('/:jobId/abort', (req: Request, res: Response) => {
  const success = abortJob(req.params.jobId);
  if (!success) {
    res.status(404).json({ error: 'Job not found or already finished' });
    return;
  }
  res.json({ message: 'Job aborted' });
});

// GET /api/industry-report/:jobId — Snapshot

// POST /:jobId/continue — finish a report that stopped part-way (e.g. AI
// credits ran out). Keeps everything already written; writes only the rest.
router.post('/:jobId/continue', aiLimiter, (req: Request, res: Response) => {
  trackJobSources(req.params.jobId);
  const outcome = continueIndustryReport(req.params.jobId);
  if ('error' in outcome) { res.status(outcome.status).json({ error: outcome.error }); return; }
  res.status(outcome.started ? 202 : 200).json({ jobId: req.params.jobId, continued: outcome.started });
});

router.get('/:jobId', (req: Request, res: Response) => {
  const job = getIndustryReportJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  res.json(job);
});

// GET /api/industry-report/:jobId/stream — SSE stream
router.get('/:jobId/stream', (req: Request, res: Response) => {
  const job = getIndustryReportJob(req.params.jobId);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }

  // SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Send current state immediately
  res.write(`event: progress\ndata: ${JSON.stringify(job)}\n\n`);

  // If already complete, send result and close
  if (job.status === 'complete') {
    res.write(`event: result\ndata: ${JSON.stringify(job)}\n\n`);
    res.end();
    return;
  }
  if (job.status === 'error') {
    res.write(`event: error\ndata: ${JSON.stringify({ error: job.error })}\n\n`);
    res.end();
    return;
  }

  // Keepalive to prevent timeout on idle connections (Railway/Nginx)
  const keepAlive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch { clearInterval(keepAlive); }
  }, 20_000);

  // Subscribe to job updates
  const cb = (event: string, data: unknown) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch { /* connection closed */ }
    if (event === 'result' || event === 'error') {
      cleanup();
      res.end();
    }
  };
  subscribeToJob(req.params.jobId, cb);

  const cleanup = () => {
    clearInterval(keepAlive);
    unsubscribeFromJob(req.params.jobId, cb);
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
});

export default router;
