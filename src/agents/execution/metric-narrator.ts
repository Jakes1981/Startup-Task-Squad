// ============================================================
// Metric Narrator
//
// Converts raw numbers into a plain-language story about what's
// working and why — framed against the 20% MoM floor and the
// team's own prior trajectory (never external benchmarks).
//
// Runs automatically every Monday AM (via scheduler).
// Also runs when a founder pastes metrics manually.
//
// Never cherry-picks data to tell a positive story.
// Flags below-floor weeks clearly, not buried.
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { supabase } from '../../lib/supabase.js';
import { getFounderMemory, buildContextSummary, updateCurrentMrr } from '../context/founder-memory.js';
import { enqueueEscalation } from '../routing/escalation-rules.js';
import type { AgentRequest, AgentResponse, MetricsSnapshot, FounderMemory } from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// Parsed metrics input — either from manual paste or form_submissions
// ------------------------------------------------------------
interface RawMetrics {
  mrr?: number;
  arr?: number;
  customerCount?: number;
  churnRatePct?: number;
  source: 'manual' | 'form_submission';
}

// ------------------------------------------------------------
// Zod schema for Claude's structured narrative output
// ------------------------------------------------------------
const NarrativeSchema = z.object({
  plain_language_interpretation: z.string().describe(
    'What the numbers actually mean for this team right now — 2-3 sentences, no jargon'
  ),
  primary_metric_to_move: z.string().describe(
    'The single most important metric to move this week, stated as a specific action ("Move X from Y to Z")'
  ),
  experiment_hypothesis: z.string().describe(
    'One specific experiment hypothesis: "If we fix/do X, we expect to see Y change in metric Z"'
  ),
  below_floor_flag: z.boolean().describe(
    'True if MoM growth is below the 20% floor AND the floor is active for this team'
  ),
  momentum_assessment: z.enum(['accelerating', 'steady', 'slowing', 'declining', 'insufficient_data']),
});

type Narrative = z.infer<typeof NarrativeSchema>;

// ------------------------------------------------------------
// Main entry point: called by scheduler (auto) or founder message
// ------------------------------------------------------------
export async function narrateMetrics(
  request: AgentRequest,
  rawMetrics?: RawMetrics
): Promise<AgentResponse> {
  const memory = await getFounderMemory(request.companyId);

  // Parse metrics: from manual input string if no rawMetrics provided
  const metrics = rawMetrics ?? parseMetricsFromText(request.input);

  if (!metrics.mrr && !metrics.customerCount) {
    return {
      output:
        "I need some numbers to work with. Share your MRR, customer count, or any revenue metrics and I'll interpret them.",
    };
  }

  // Calculate MoM growth vs prior snapshot
  const priorSnapshot = await getLastSnapshot(request.companyId);
  const momGrowthPct = calculateMomGrowth(metrics.mrr, priorSnapshot?.mrr);

  // Build and save the snapshot
  const snapshot = await saveSnapshot(request, memory, metrics, momGrowthPct);

  // Update the current MRR in team context
  if (metrics.mrr != null) {
    await updateCurrentMrr(request.companyId, metrics.mrr);
  }

  // Fetch prior 4 snapshots for trend context
  const history = await getSnapshotHistory(request.companyId, 4);

  // Generate the narrative via Claude
  const narrative = await generateNarrative(metrics, snapshot, history, memory);

  // Persist the narrative back to the snapshot
  await updateSnapshotNarrative(snapshot.id, narrative);

  // Check for 2 consecutive weeks of decline → queue for coach
  await checkForDeclineEscalation(request.companyId, history, narrative, memory);

  return { output: formatNarrativeOutput(narrative, snapshot, memory) };
}

// ------------------------------------------------------------
// Scheduler-triggered weekly run (called without founder input)
// ------------------------------------------------------------
export async function runWeeklyNarrator(companyId: string): Promise<void> {
  // Try to pull latest metrics from Volta's form_submissions (8-week updates)
  const latestFormMetrics = await pullFromFormSubmissions(companyId);

  if (!latestFormMetrics) return; // No recent submission — skip (founder will need to input manually)

  await narrateMetrics(
    {
      companyId,
      requestingUser: { email: 'system@voltaeffect.com', role: 'senior_leadership' },
      input: '',
      triggerType: 'system_auto',
    },
    latestFormMetrics
  );
}

// ------------------------------------------------------------
// Scheduler-triggered weekly run across ALL active companies
// ------------------------------------------------------------
export async function runWeeklyNarratorForAll(): Promise<void> {
  const { data, error } = await supabase
    .from('agent_team_context')
    .select('company_id');

  if (error) {
    console.error('[metric-narrator] Failed to fetch company IDs:', error.message);
    return;
  }

  const ids = (data ?? []).map((r: Record<string, unknown>) => r.company_id as string);
  await Promise.allSettled(
    ids.map((id) =>
      runWeeklyNarrator(id).catch((err: unknown) => {
        console.error(`[metric-narrator] Failed for ${id}:`, err);
      })
    )
  );
}

// ------------------------------------------------------------
// Pull latest metrics from Volta's existing form_submissions table
// (the 8-week company update forms). Client-side JSONB filtering
// needed due to Supabase JSONB operator reliability issues.
// ------------------------------------------------------------
async function pullFromFormSubmissions(companyId: string): Promise<RawMetrics | null> {
  // Get the company's name to match form submissions (field name varies by era)
  const { data: company } = await supabase
    .from('companies')
    .select('id, name')
    .eq('id', companyId)
    .single();

  if (!company) return null;

  // Fetch recent submissions — client-side filter for this company
  const { data: submissions } = await supabase
    .from('form_submissions')
    .select('submission_data, created_at')
    .order('created_at', { ascending: false })
    .limit(50); // Fetch recent batch, filter client-side

  if (!submissions) return null;

  // Find this company's most recent submission
  const companySubmission = submissions.find((s) => {
    const data = s.submission_data as Record<string, unknown>[] | undefined;
    if (!Array.isArray(data)) return false;
    return data.some(
      (field: Record<string, unknown>) =>
        (field.question === 'Company ID' || field.question === 'Startup') &&
        String(field.answer) === companyId
    );
  });

  if (!companySubmission) return null;

  // Extract metrics from submission_data JSONB array
  const fields = companySubmission.submission_data as Array<{
    question: string;
    answer: unknown;
  }>;

  const getField = (q: string) =>
    fields.find((f) => f.question.toLowerCase().includes(q.toLowerCase()))?.answer;

  const mrr = parseFloat(String(getField('mrr') ?? getField('monthly recurring') ?? ''));
  const arr = parseFloat(String(getField('arr') ?? getField('annual recurring') ?? ''));
  const customerCount = parseInt(String(getField('customer') ?? getField('clients') ?? ''));
  const churnRatePct = parseFloat(String(getField('churn') ?? ''));

  return {
    mrr: isNaN(mrr) ? undefined : mrr,
    arr: isNaN(arr) ? undefined : arr,
    customerCount: isNaN(customerCount) ? undefined : customerCount,
    churnRatePct: isNaN(churnRatePct) ? undefined : churnRatePct,
    source: 'form_submission',
  };
}

// ------------------------------------------------------------
// Parse metrics from a founder's free-text input
// e.g. "MRR is $12k, 47 customers, lost 2 last month"
// ------------------------------------------------------------
function parseMetricsFromText(text: string): RawMetrics {
  const mrrMatch = text.match(/mrr[:\s]+\$?([\d,]+(?:\.\d+)?)[k]?/i);
  const arrMatch = text.match(/arr[:\s]+\$?([\d,]+(?:\.\d+)?)[k]?/i);
  const customerMatch = text.match(/([\d,]+)\s+(?:paying\s+)?customers?/i);
  const churnMatch = text.match(/churn(?:\s+rate)?[:\s]+([\d.]+)%/i);

  const parseMoney = (match: RegExpMatchArray | null): number | undefined => {
    if (!match) return undefined;
    const raw = match[1].replace(/,/g, '');
    const val = parseFloat(raw);
    // Handle "12k" style
    return text.toLowerCase().includes(match[1] + 'k') ? val * 1000 : val;
  };

  return {
    mrr: parseMoney(mrrMatch),
    arr: parseMoney(arrMatch),
    customerCount: customerMatch ? parseInt(customerMatch[1].replace(/,/g, '')) : undefined,
    churnRatePct: churnMatch ? parseFloat(churnMatch[1]) : undefined,
    source: 'manual',
  };
}

// ------------------------------------------------------------
// MoM growth calculation
// ------------------------------------------------------------
function calculateMomGrowth(currentMrr?: number, priorMrr?: number): number | undefined {
  if (!currentMrr || !priorMrr || priorMrr === 0) return undefined;
  return ((currentMrr - priorMrr) / priorMrr) * 100;
}

// ------------------------------------------------------------
// Save snapshot to DB
// ------------------------------------------------------------
async function saveSnapshot(
  request: AgentRequest,
  memory: FounderMemory,
  metrics: RawMetrics,
  momGrowthPct: number | undefined
): Promise<MetricsSnapshot> {
  const today = new Date().toISOString().split('T')[0];
  const belowFloor =
    memory.teamContext.momFloorActive &&
    momGrowthPct != null &&
    momGrowthPct < memory.teamContext.momFloorPct;

  // Upsert by (company_id, snapshot_date) so re-runs don't duplicate
  const { data, error } = await supabase
    .from('agent_metrics_snapshots')
    .upsert(
      {
        company_id: request.companyId,
        snapshot_date: today,
        sprint_number: memory.teamContext.activeSprintNumber,
        mrr: metrics.mrr,
        arr: metrics.arr ?? (metrics.mrr ? metrics.mrr * 12 : null),
        customer_count: metrics.customerCount,
        churn_rate_pct: metrics.churnRatePct,
        mom_growth_pct: momGrowthPct,
        below_floor: belowFloor,
      },
      { onConflict: 'company_id,snapshot_date' }
    )
    .select()
    .single();

  if (error) throw new Error(`Failed to save metrics snapshot: ${error.message}`);

  return {
    id: data.id as string,
    companyId: data.company_id as string,
    snapshotDate: data.snapshot_date as string,
    sprintNumber: data.sprint_number as number,
    mrr: data.mrr != null ? Number(data.mrr) : undefined,
    arr: data.arr != null ? Number(data.arr) : undefined,
    customerCount: data.customer_count as number | undefined,
    churnRatePct: data.churn_rate_pct != null ? Number(data.churn_rate_pct) : undefined,
    momGrowthPct: data.mom_growth_pct != null ? Number(data.mom_growth_pct) : undefined,
    belowFloor: data.below_floor as boolean,
    createdAt: data.created_at as string,
  };
}

async function updateSnapshotNarrative(snapshotId: string, narrative: Narrative): Promise<void> {
  await supabase
    .from('agent_metrics_snapshots')
    .update({
      narrative: narrative.plain_language_interpretation,
      primary_metric_to_move: narrative.primary_metric_to_move,
      experiment_hypothesis: narrative.experiment_hypothesis,
    })
    .eq('id', snapshotId);
}

// ------------------------------------------------------------
// Generate narrative with Claude
// ------------------------------------------------------------
async function generateNarrative(
  metrics: RawMetrics,
  snapshot: MetricsSnapshot,
  history: MetricsSnapshot[],
  memory: FounderMemory
): Promise<Narrative> {
  const contextSummary = buildContextSummary(memory);

  const historyText =
    history.length > 0
      ? history
          .map(
            (s) =>
              `${s.snapshotDate}: MRR $${s.mrr?.toLocaleString() ?? '?'} | ` +
              `Customers ${s.customerCount ?? '?'} | ` +
              `MoM ${s.momGrowthPct != null ? s.momGrowthPct.toFixed(1) + '%' : 'n/a'}` +
              (s.belowFloor ? ' ⚠ below floor' : '')
          )
          .join('\n')
      : '(No prior snapshots)';

  const floorNote = memory.teamContext.momFloorActive
    ? `The 20% MoM growth floor IS active for this team (hit $10k ARR milestone). Flag clearly if below.`
    : `The 20% MoM floor is NOT yet active (team hasn't hit $10k ARR).`;

  const systemPrompt = `You are the Metric Narrator for a Volta portfolio startup.

Your job: Convert numbers into a plain-language story about what's working and why.

RULES:
- Frame ONLY against this team's own trajectory — never external benchmarks.
- If growth is negative or below the floor, say so clearly at the top. Don't bury bad news.
- primary_metric_to_move must be ONE specific metric stated as an action ("Grow MRR from $X to $Y by doing Z").
- experiment_hypothesis must follow: "If we [do X], we expect [metric Z] to [change by Y amount] within [timeframe]."
- momentum_assessment: accelerating = 2+ weeks of improving MoM; steady = consistent within ±5%; slowing = declining but positive; declining = negative MoM.
- ${floorNote}

Respond with valid JSON matching the schema exactly.

Team context:
${contextSummary}

Prior snapshots (most recent first):
${historyText}`;

  const metricsText =
    `Current metrics:\n` +
    `MRR: $${metrics.mrr?.toLocaleString() ?? 'not provided'}\n` +
    `ARR: $${metrics.arr?.toLocaleString() ?? (metrics.mrr ? (metrics.mrr * 12).toLocaleString() : 'not provided')}\n` +
    `Customers: ${metrics.customerCount ?? 'not provided'}\n` +
    `Churn: ${metrics.churnRatePct != null ? metrics.churnRatePct + '%' : 'not provided'}\n` +
    `MoM growth: ${snapshot.momGrowthPct != null ? snapshot.momGrowthPct.toFixed(1) + '%' : 'insufficient history'}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 800,
    messages: [{ role: 'user', content: metricsText }],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    return NarrativeSchema.parse(JSON.parse(jsonStr));
  } catch {
    return {
      plain_language_interpretation: text.substring(0, 300),
      primary_metric_to_move: 'Review metrics input and resubmit for analysis.',
      experiment_hypothesis: 'Insufficient data for experiment hypothesis.',
      below_floor_flag: snapshot.belowFloor,
      momentum_assessment: 'insufficient_data',
    };
  }
}

// ------------------------------------------------------------
// Check for 2 consecutive weeks of decline → queue for coach
// ------------------------------------------------------------
async function checkForDeclineEscalation(
  companyId: string,
  history: MetricsSnapshot[],
  narrative: Narrative,
  memory: FounderMemory
): Promise<void> {
  if (history.length < 2) return;

  const [latest, prior] = history;
  if (
    (latest.momGrowthPct ?? 0) < 0 &&
    (prior.momGrowthPct ?? 0) < 0
  ) {
    const { data: existing } = await supabase
      .from('agent_escalation_queue')
      .select('id')
      .eq('company_id', companyId)
      .eq('trigger_type', 'metric_decline')
      .gte('created_at', new Date(Date.now() - 21 * 86_400_000).toISOString())
      .limit(1);

    if (!existing || existing.length === 0) {
      await enqueueEscalation(
        companyId,
        'queue',
        'metric_decline',
        `${memory.company.name} has had 2 consecutive weeks of negative MoM growth ` +
          `(${prior.momGrowthPct?.toFixed(1)}% then ${latest.momGrowthPct?.toFixed(1)}%).`,
        {
          latestGrowth: latest.momGrowthPct,
          priorGrowth: prior.momGrowthPct,
          latestMrr: latest.mrr,
          narrative: narrative.plain_language_interpretation,
        }
      );
    }
  }
}

// ------------------------------------------------------------
// Format the output for the founder
// ------------------------------------------------------------
function formatNarrativeOutput(
  narrative: Narrative,
  snapshot: MetricsSnapshot,
  memory: FounderMemory
): string {
  const lines: string[] = [];

  // Floor warning at the top if applicable
  if (narrative.below_floor_flag) {
    lines.push(
      `⚠ **MoM growth is below the 20% floor** ` +
        `(${snapshot.momGrowthPct?.toFixed(1) ?? '?'}% this week vs ${memory.teamContext.momFloorPct}% floor)`
    );
    lines.push('');
  }

  // Momentum badge
  const momentumLabel: Record<Narrative['momentum_assessment'], string> = {
    accelerating: '📈 Accelerating',
    steady: '→ Steady',
    slowing: '↘ Slowing',
    declining: '↓ Declining',
    insufficient_data: '? Insufficient history',
  };
  lines.push(`**Momentum:** ${momentumLabel[narrative.momentum_assessment]}`);
  lines.push('');

  // Interpretation
  lines.push(narrative.plain_language_interpretation);
  lines.push('');

  // One metric to move
  lines.push(`**This week: move this metric**`);
  lines.push(narrative.primary_metric_to_move);
  lines.push('');

  // Experiment hypothesis
  lines.push(`**Experiment to run:**`);
  lines.push(narrative.experiment_hypothesis);

  return lines.join('\n');
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

async function getLastSnapshot(companyId: string): Promise<MetricsSnapshot | null> {
  const { data } = await supabase
    .from('agent_metrics_snapshots')
    .select('mrr, snapshot_date')
    .eq('company_id', companyId)
    .order('snapshot_date', { ascending: false })
    .limit(1)
    .single();

  if (!data) return null;
  return { mrr: Number(data.mrr) } as MetricsSnapshot;
}

async function getSnapshotHistory(
  companyId: string,
  limit: number
): Promise<MetricsSnapshot[]> {
  const { data } = await supabase
    .from('agent_metrics_snapshots')
    .select('*')
    .eq('company_id', companyId)
    .order('snapshot_date', { ascending: false })
    .limit(limit);

  return (data ?? []).map((row) => ({
    id: row.id as string,
    companyId: row.company_id as string,
    snapshotDate: row.snapshot_date as string,
    sprintNumber: row.sprint_number as number,
    mrr: row.mrr != null ? Number(row.mrr) : undefined,
    arr: row.arr != null ? Number(row.arr) : undefined,
    customerCount: row.customer_count as number | undefined,
    churnRatePct: row.churn_rate_pct != null ? Number(row.churn_rate_pct) : undefined,
    momGrowthPct: row.mom_growth_pct != null ? Number(row.mom_growth_pct) : undefined,
    belowFloor: row.below_floor as boolean,
    narrative: row.narrative as string | undefined,
    primaryMetricToMove: row.primary_metric_to_move as string | undefined,
    experimentHypothesis: row.experiment_hypothesis as string | undefined,
    createdAt: row.created_at as string,
  }));
}
