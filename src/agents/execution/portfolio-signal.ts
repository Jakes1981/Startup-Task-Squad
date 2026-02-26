// ============================================================
// Portfolio Signal — Phase 4, Layer 4
//
// Two distinct outputs:
//
//   1. Weekly coach dashboard (for coaches and senior leadership)
//      Gate distribution, velocity, below-floor count, stalls,
//      total MRR, progressions this week.
//
//   2. Anonymised peer benchmarks (for individual founders)
//      Stage-gated: only shown once there are ≥3 companies at
//      the same gate (privacy floor). Shows median days at gate,
//      fastest progression, most common channels. Never names
//      other companies. Never ranks founders against each other.
//
// Access model:
//   - Coach dashboard: coaches (own teams only) + senior leadership (all)
//   - Founder benchmarks: any founder, auto-stage-gated to their gate
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { supabase } from '../../lib/supabase.js';
import { assertCompanyAccess } from '../../lib/access-control.js';
import { GATE_ORDER, GATE_LABELS } from '../../types/index.js';
import type { AgentUser, VoltaGate } from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// Minimum companies at a gate before we surface benchmarks (privacy floor)
const BENCHMARK_PRIVACY_MIN = 3;

// ------------------------------------------------------------
// Types
// ------------------------------------------------------------

interface GateStats {
  gate: VoltaGate;
  label: string;
  companyCount: number;
  avgMomGrowth?: number;        // only if ≥ BENCHMARK_PRIVACY_MIN
  medianDaysAtGate?: number;
  fastestProgressionDays?: number;
  topChannels?: string[];
}

interface PortfolioSnapshot {
  snapshotDate: string;
  totalCompanies: number;
  totalMrr: number;
  progressionsThisWeek: number;
  belowFloorCount: number;
  stalledCount: number;
  gateStats: GateStats[];
}

// ------------------------------------------------------------
// 1. Run the weekly portfolio snapshot (system trigger)
// ------------------------------------------------------------
export async function runWeeklyPortfolioSnapshot(): Promise<void> {
  const snapshot = await buildPortfolioSnapshot();
  await persistSnapshot(snapshot);
}

// ------------------------------------------------------------
// 2. Coach dashboard output
// Filtered to the coach's assigned companies only
// (or all companies for senior leadership)
// ------------------------------------------------------------
export async function getCoachPortfolioDashboard(
  requestingUser: AgentUser,
  companyIds?: string[]   // null/undefined = all accessible (senior leadership)
): Promise<string> {
  const snapshot = await buildPortfolioSnapshot(companyIds);
  return formatCoachDashboard(snapshot, requestingUser);
}

// ------------------------------------------------------------
// 3. Founder peer benchmarks (anonymised, stage-gated)
// ------------------------------------------------------------
export async function getFounderPeerBenchmarks(
  companyId: string,
  requestingUser: AgentUser
): Promise<string> {
  await assertCompanyAccess(requestingUser, companyId);

  // Find the company's current gate
  const { data: ctx } = await supabase
    .from('agent_team_context')
    .select('current_gate')
    .eq('company_id', companyId)
    .single();

  if (!ctx) return 'No team context found. Set up your context first.';

  const gate = ctx.current_gate as VoltaGate;
  const gateStats = await fetchGateStats(gate);

  if (gateStats.companyCount < BENCHMARK_PRIVACY_MIN) {
    return (
      `Not enough teams at ${GATE_LABELS[gate]} to generate reliable peer benchmarks yet ` +
      `(need ${BENCHMARK_PRIVACY_MIN}+). Check back next week.`
    );
  }

  return formatFounderBenchmarks(gate, gateStats);
}

// ------------------------------------------------------------
// Build the full portfolio snapshot
// ------------------------------------------------------------
async function buildPortfolioSnapshot(filterCompanyIds?: string[]): Promise<PortfolioSnapshot> {
  const snapshotDate = new Date().toISOString().slice(0, 10);
  const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();

  // Fetch all team contexts (optionally filtered)
  let query = supabase.from('agent_team_context').select('*');
  if (filterCompanyIds && filterCompanyIds.length > 0) {
    query = query.in('company_id', filterCompanyIds);
  }
  const { data: teams } = await query;
  const allTeams = teams ?? [];

  if (allTeams.length === 0) {
    return {
      snapshotDate,
      totalCompanies: 0,
      totalMrr: 0,
      progressionsThisWeek: 0,
      belowFloorCount: 0,
      stalledCount: 0,
      gateStats: [],
    };
  }

  const companyIds = allTeams.map((t: Record<string, unknown>) => t.company_id as string);

  // Aggregate: total MRR
  const totalMrr = allTeams.reduce(
    (sum: number, t: Record<string, unknown>) => sum + Number(t.current_mrr ?? 0),
    0
  );

  // Progressions this week
  const { count: progressionsThisWeek } = await supabase
    .from('agent_milestone_events')
    .select('*', { count: 'exact', head: true })
    .in('company_id', companyIds)
    .eq('event_type', 'gate_progression')
    .gte('created_at', weekAgo);

  // Below-floor count (only teams with floor active)
  const { count: belowFloorCount } = await supabase
    .from('agent_metrics_snapshots')
    .select('*', { count: 'exact', head: true })
    .in('company_id', companyIds)
    .eq('below_floor', true)
    .gte('snapshot_date', new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10));

  // Stalled count
  const { count: stalledCount } = await supabase
    .from('agent_milestone_events')
    .select('*', { count: 'exact', head: true })
    .in('company_id', companyIds)
    .eq('event_type', 'stall_alert')
    .gte('created_at', new Date(Date.now() - 14 * 86_400_000).toISOString());

  // Per-gate breakdown
  const gateCounts: Partial<Record<VoltaGate, string[]>> = {};
  for (const team of allTeams) {
    const gate = team.current_gate as VoltaGate;
    gateCounts[gate] ??= [];
    gateCounts[gate]!.push(team.company_id as string);
  }

  const gateStats: GateStats[] = await Promise.all(
    GATE_ORDER.filter((g) => (gateCounts[g]?.length ?? 0) > 0).map(async (gate) => {
      const ids = gateCounts[gate]!;
      const stats = await fetchGateStats(gate, ids);
      return stats;
    })
  );

  return {
    snapshotDate,
    totalCompanies: allTeams.length,
    totalMrr,
    progressionsThisWeek: progressionsThisWeek ?? 0,
    belowFloorCount: belowFloorCount ?? 0,
    stalledCount: stalledCount ?? 0,
    gateStats,
  };
}

// ------------------------------------------------------------
// Compute stats for a single gate
// ------------------------------------------------------------
async function fetchGateStats(
  gate: VoltaGate,
  companyIds?: string[]   // if not provided, uses all companies at this gate
): Promise<GateStats> {
  let ids = companyIds;
  if (!ids) {
    const { data } = await supabase
      .from('agent_team_context')
      .select('company_id')
      .eq('current_gate', gate);
    ids = (data ?? []).map((r: Record<string, unknown>) => r.company_id as string);
  }

  const count = ids.length;
  if (count < BENCHMARK_PRIVACY_MIN) {
    return { gate, label: GATE_LABELS[gate], companyCount: count };
  }

  // Average MoM growth (last 4 weeks, teams with floor active)
  const { data: growthData } = await supabase
    .from('agent_metrics_snapshots')
    .select('mom_growth_pct')
    .in('company_id', ids)
    .not('mom_growth_pct', 'is', null)
    .gte('snapshot_date', new Date(Date.now() - 28 * 86_400_000).toISOString().slice(0, 10));

  const growthValues = (growthData ?? [])
    .map((r: Record<string, unknown>) => Number(r.mom_growth_pct))
    .filter((v) => !isNaN(v));
  const avgMomGrowth =
    growthValues.length > 0
      ? growthValues.reduce((a, b) => a + b, 0) / growthValues.length
      : undefined;

  // Median and fastest days at gate (from milestone events)
  const { data: progressionEvents } = await supabase
    .from('agent_milestone_events')
    .select('days_at_prior_gate')
    .in('company_id', ids)
    .eq('event_type', 'gate_progression')
    .eq('gate_from', gate)
    .not('days_at_prior_gate', 'is', null);

  const dayValues = (progressionEvents ?? [])
    .map((r: Record<string, unknown>) => Number(r.days_at_prior_gate))
    .filter((v) => !isNaN(v) && v > 0)
    .sort((a, b) => a - b);

  const medianDaysAtGate =
    dayValues.length > 0 ? dayValues[Math.floor(dayValues.length / 2)] : undefined;
  const fastestProgressionDays = dayValues.length > 0 ? dayValues[0] : undefined;

  // Top distribution channels at this gate
  const { data: experiments } = await supabase
    .from('agent_distribution_experiments')
    .select('channel')
    .in('company_id', ids)
    .eq('signal_achieved', true);

  const channelCounts: Record<string, number> = {};
  for (const exp of experiments ?? []) {
    const ch = exp.channel as string;
    channelCounts[ch] = (channelCounts[ch] ?? 0) + 1;
  }
  const topChannels = Object.entries(channelCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([ch]) => ch);

  return {
    gate,
    label: GATE_LABELS[gate],
    companyCount: count,
    avgMomGrowth,
    medianDaysAtGate,
    fastestProgressionDays,
    topChannels: topChannels.length > 0 ? topChannels : undefined,
  };
}

// ------------------------------------------------------------
// Persist snapshot (upsert by date)
// ------------------------------------------------------------
async function persistSnapshot(snapshot: PortfolioSnapshot): Promise<void> {
  const gateDistribution: Record<string, number> = {};
  const avgMomByGate: Record<string, number> = {};
  const benchmarks: Record<string, unknown> = {};
  const topChannelsByGate: Record<string, string[]> = {};

  for (const gs of snapshot.gateStats) {
    gateDistribution[gs.gate] = gs.companyCount;
    if (gs.avgMomGrowth != null) avgMomByGate[gs.gate] = gs.avgMomGrowth;
    if (gs.medianDaysAtGate != null || gs.fastestProgressionDays != null) {
      benchmarks[gs.gate] = {
        medianDays: gs.medianDaysAtGate,
        fastestDays: gs.fastestProgressionDays,
        sampleSize: gs.companyCount,
      };
    }
    if (gs.topChannels) topChannelsByGate[gs.gate] = gs.topChannels;
  }

  await supabase.from('agent_portfolio_weekly_snapshots').upsert(
    {
      snapshot_date: snapshot.snapshotDate,
      gate_distribution: gateDistribution,
      avg_mom_growth_by_gate: avgMomByGate,
      below_floor_count: snapshot.belowFloorCount,
      progressions_this_week: snapshot.progressionsThisWeek,
      stalled_count: snapshot.stalledCount,
      total_portfolio_mrr: snapshot.totalMrr,
      gate_benchmarks: benchmarks,
      top_channels_by_gate: topChannelsByGate,
    },
    { onConflict: 'snapshot_date' }
  );
}

// ------------------------------------------------------------
// Format: coach dashboard
// ------------------------------------------------------------
function formatCoachDashboard(
  snapshot: PortfolioSnapshot,
  user: AgentUser
): string {
  const lines: string[] = [];
  const scope = user.role === 'senior_leadership' ? 'Full Portfolio' : 'Your Portfolio';
  lines.push(`## ${scope} — Week of ${snapshot.snapshotDate}`);
  lines.push('');

  // Summary row
  lines.push(`**${snapshot.totalCompanies} companies** | **$${snapshot.totalMrr.toLocaleString()} MRR** | **${snapshot.progressionsThisWeek} gate progressions this week**`);
  lines.push('');

  // Alert row
  const alerts: string[] = [];
  if (snapshot.belowFloorCount > 0)
    alerts.push(`${snapshot.belowFloorCount} below 20% MoM floor`);
  if (snapshot.stalledCount > 0)
    alerts.push(`${snapshot.stalledCount} stalled (>90 days at gate)`);
  if (alerts.length > 0) {
    lines.push(`> ⚠ ${alerts.join(' · ')}`);
    lines.push('');
  }

  // Gate distribution table
  lines.push('### Gate Distribution');
  lines.push('');
  lines.push('| Gate | Companies | Avg MoM Growth |');
  lines.push('|---|---|---|');
  for (const gs of snapshot.gateStats) {
    const growth = gs.avgMomGrowth != null ? `${(gs.avgMomGrowth * 100).toFixed(0)}%` : '—';
    lines.push(`| ${gs.label} | ${gs.companyCount} | ${growth} |`);
  }
  lines.push('');

  // Velocity note
  if (snapshot.progressionsThisWeek > 0) {
    lines.push(`${snapshot.progressionsThisWeek} team${snapshot.progressionsThisWeek === 1 ? '' : 's'} advanced a gate this week.`);
  } else {
    lines.push('No gate progressions this week.');
  }

  return lines.join('\n');
}

// ------------------------------------------------------------
// Format: founder peer benchmarks
// ------------------------------------------------------------
function formatFounderBenchmarks(gate: VoltaGate, stats: GateStats): string {
  const lines: string[] = [];
  lines.push(`## Peer Benchmarks — ${GATE_LABELS[gate]}`);
  lines.push('_Anonymous. All data is aggregated — no company is identified._');
  lines.push('');

  if (stats.medianDaysAtGate != null) {
    lines.push(`**Median time at this stage:** ${stats.medianDaysAtGate} days`);
  }
  if (stats.fastestProgressionDays != null) {
    lines.push(`**Fastest progression:** ${stats.fastestProgressionDays} days`);
  }
  if (stats.avgMomGrowth != null) {
    lines.push(
      `**Average MoM growth at this stage:** ${(stats.avgMomGrowth * 100).toFixed(0)}%`
    );
  }
  if (stats.topChannels && stats.topChannels.length > 0) {
    lines.push('');
    lines.push(`**Top distribution channels that worked at this stage:**`);
    lines.push(stats.topChannels.map((ch) => `- ${ch.replace(/_/g, ' ')}`).join('\n'));
  }

  lines.push('');
  lines.push(
    `_Based on ${stats.companyCount} companies at ${GATE_LABELS[gate]}. ` +
    `Benchmarks update weekly._`
  );

  return lines.join('\n');
}

// ------------------------------------------------------------
// Claude-narrated portfolio synthesis (for senior leadership)
// Uses Claude to surface patterns and anomalies across the cohort
// ------------------------------------------------------------
export async function generatePortfolioNarrative(
  requestingUser: AgentUser,
  companyIds?: string[]
): Promise<string> {
  if (requestingUser.role !== 'senior_leadership' && requestingUser.role !== 'coach') {
    return 'Portfolio narrative is available to coaches and senior leadership only.';
  }

  const snapshot = await buildPortfolioSnapshot(companyIds);

  const prompt = buildNarrativePrompt(snapshot);

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 600,
    system:
      `You are a portfolio intelligence analyst for Volta, a startup accelerator in Atlantic Canada. ` +
      `You write a concise, plain-language weekly narrative for coaches — not a data dump. ` +
      `Surface 2-3 meaningful patterns or anomalies. Flag what needs action. Be direct.`,
    messages: [{ role: 'user', content: prompt }],
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  return `## Portfolio Narrative — ${snapshot.snapshotDate}\n\n${text}`;
}

function buildNarrativePrompt(snapshot: PortfolioSnapshot): string {
  const gateBreakdown = snapshot.gateStats
    .map(
      (gs) =>
        `- ${gs.label}: ${gs.companyCount} companies` +
        (gs.avgMomGrowth != null ? `, avg ${(gs.avgMomGrowth * 100).toFixed(0)}% MoM` : '')
    )
    .join('\n');

  return `Portfolio snapshot for week of ${snapshot.snapshotDate}:

Total: ${snapshot.totalCompanies} companies, $${snapshot.totalMrr.toLocaleString()} MRR
Gate progressions this week: ${snapshot.progressionsThisWeek}
Below 20% MoM floor: ${snapshot.belowFloorCount}
Stalled teams (>90 days at gate): ${snapshot.stalledCount}

Gate breakdown:
${gateBreakdown}

Write a 3-4 sentence narrative for coaches. Identify what's working, what's concerning, and one area of focus for the week.`;
}
