// ============================================================
// Milestone Tracker — Phase 4, Layer 4
//
// Monitors every active team's progress against Volta's 4 high-level
// milestones and 6 gates. Runs weekly (wired via scheduler).
//
// Responsibilities:
//   1. Detect gate progression candidates and queue coach notification
//   2. Detect stalling teams (>90 days at gate) and escalate
//   3. Activate the 20% MoM floor when a team hits x_paying_customers
//   4. Flag teams falling behind the milestone timeline
//   5. Log all events to agent_milestone_events
//
// Never auto-progresses a gate — flags to coach. Coach confirms.
// ============================================================

import { supabase } from '../../lib/supabase.js';
import { progressGate } from '../context/founder-memory.js';
import { enqueueEscalation } from '../routing/escalation-rules.js';
import { GATE_ORDER, GATE_LABELS } from '../../types/index.js';
import type { VoltaGate, TeamContext } from '../../types/index.js';

// ------------------------------------------------------------
// Timeline budget per gate (weeks from program start)
// Teams beyond these weeks should be flagged, not failed.
// ------------------------------------------------------------
const GATE_TIMELINE_FLAG_AT_WEEK: Partial<Record<VoltaGate, number>> = {
  value_baseline:         16,   // should have moved on by week 16
  first_paying_customer:  28,   // should have moved on by week 28
  x_paying_customers:     40,   // $10k ARR stage should resolve by week 40
  '10x_paying_customers': 60,   // 15 months in: should be approaching $1M ARR
};

// Stall threshold: >90 days at a gate without progression
const STALL_THRESHOLD_DAYS = 90;

// Gate progression thresholds (based on typical Volta portfolio evidence)
// These are signals, not automatic triggers — all queued for coach confirmation
const PROGRESSION_SIGNALS: Record<VoltaGate, (ctx: TeamContext, metrics: MetricsSummary) => boolean> = {
  value_baseline: (_ctx, m) =>
    (m.customerCount ?? 0) >= 1 && (m.mrr ?? 0) > 0,
  first_paying_customer: (_ctx, m) =>
    (m.customerCount ?? 0) >= 5 || (m.mrr ?? 0) >= 5_000,
  x_paying_customers: (_ctx, m) =>
    (m.customerCount ?? 0) >= 30 || (m.mrr ?? 0) >= 30_000,
  '10x_paying_customers': (_ctx, m) =>
    (m.mrr ?? 0) >= 83_000,   // ~$1M ARR
  '1m_arr': (_ctx, m) =>
    (m.mrr ?? 0) >= 833_000,  // ~$10M ARR
  '10m_arr': () => false,     // terminal gate
};

interface MetricsSummary {
  mrr?: number;
  arr?: number;
  customerCount?: number;
  momGrowthPct?: number;
  snapshotDate?: string;
}

// ------------------------------------------------------------
// Main entry: run weekly scan across all active companies
// ------------------------------------------------------------
export async function runMilestoneTracker(): Promise<void> {
  const teams = await fetchAllActiveTeams();
  await Promise.all(teams.map(checkTeam));
}

// ------------------------------------------------------------
// Per-company checks
// ------------------------------------------------------------
async function checkTeam(ctx: TeamContext): Promise<void> {
  const companyId = ctx.companyId;
  const metrics = await fetchLatestMetrics(companyId);
  const weekInProgram = await computeWeekInProgram(companyId);

  await Promise.all([
    checkProgressionSignal(ctx, metrics),
    checkStall(ctx, weekInProgram, companyId),
    checkFloorActivation(ctx, companyId),
    checkTimelineFlag(ctx, weekInProgram, companyId),
    checkFundraiseThreshold(ctx, metrics, companyId),
  ]);
}

// ------------------------------------------------------------
// 1. Gate progression signal
// Queues a coach notification — never auto-advances the gate
// ------------------------------------------------------------
async function checkProgressionSignal(ctx: TeamContext, metrics: MetricsSummary): Promise<void> {
  const gate = ctx.currentGate;
  const signalFn = PROGRESSION_SIGNALS[gate];
  if (!signalFn) return;
  if (!signalFn(ctx, metrics)) return;

  // Don't re-flag if already flagged this week
  const alreadyFlagged = await wasEventLoggedThisWeek(ctx.companyId, 'gate_progression');
  if (alreadyFlagged) return;

  const nextGate = GATE_ORDER[GATE_ORDER.indexOf(gate) + 1] as VoltaGate | undefined;
  if (!nextGate) return;

  await logMilestoneEvent({
    companyId: ctx.companyId,
    eventType: 'gate_progression',
    gateFrom: gate,
    gateTo: nextGate,
    mrrAtProgression: metrics.mrr,
    contextNote:
      `Progression signal met: MRR $${(metrics.mrr ?? 0).toLocaleString()}, ` +
      `customers ${metrics.customerCount ?? 0}. ` +
      `Awaiting coach confirmation to advance to ${GATE_LABELS[nextGate]}.`,
    coachNotified: true,
  });

  await enqueueEscalation(
    ctx.companyId,
    'queue',
    'other',
    `${ctx.companyId} shows signals for gate progression: ${GATE_LABELS[gate]} → ${GATE_LABELS[nextGate]}. ` +
    `MRR: $${(metrics.mrr ?? 0).toLocaleString()}, customers: ${metrics.customerCount ?? 0}. ` +
    `Confirm and advance the gate when ready.`,
    {
      event: 'gate_progression_candidate',
      gateFrom: gate,
      gateTo: nextGate,
      mrr: metrics.mrr,
      customerCount: metrics.customerCount,
    }
  );
}

// ------------------------------------------------------------
// 2. Stall detection (>90 days at current gate)
// ------------------------------------------------------------
async function checkStall(ctx: TeamContext, weekInProgram: number, companyId: string): Promise<void> {
  if (!ctx.gateEnteredAt) return;

  const daysSinceGateEntry = Math.floor(
    (Date.now() - new Date(ctx.gateEnteredAt).getTime()) / 86_400_000
  );
  if (daysSinceGateEntry < STALL_THRESHOLD_DAYS) return;

  // Don't re-flag if already logged in last 14 days
  const recentlyFlagged = await wasEventLoggedRecently(companyId, 'stall_alert', 14);
  if (recentlyFlagged) return;

  await logMilestoneEvent({
    companyId,
    eventType: 'stall_alert',
    gateFrom: ctx.currentGate,
    weekInProgram,
    contextNote:
      `Team has been at ${GATE_LABELS[ctx.currentGate]} for ${daysSinceGateEntry} days ` +
      `(stall threshold is ${STALL_THRESHOLD_DAYS} days). Coach review recommended.`,
    coachNotified: true,
  });

  await enqueueEscalation(
    companyId,
    'queue',
    'sprint_drift',
    `Team has stalled at ${GATE_LABELS[ctx.currentGate]} for ${daysSinceGateEntry} days. ` +
    `Review gate progression blockers in next session.`,
    { event: 'stall', gate: ctx.currentGate, daysSinceGateEntry }
  );
}

// ------------------------------------------------------------
// 3. 20% MoM floor activation
// Fires when team first reaches x_paying_customers gate
// (progressGate in founder-memory also handles this,
//  but this is the escalation/event log companion)
// ------------------------------------------------------------
async function checkFloorActivation(ctx: TeamContext, companyId: string): Promise<void> {
  // Floor already active — nothing to do
  if (ctx.momFloorActive) return;

  // Only activates at x_paying_customers or beyond
  const gateIndex = GATE_ORDER.indexOf(ctx.currentGate);
  const xIndex = GATE_ORDER.indexOf('x_paying_customers');
  if (gateIndex < xIndex) return;

  // If not already recorded, log and activate
  const alreadyLogged = await wasEventLoggedThisWeek(companyId, 'mom_floor_activated');
  if (alreadyLogged) return;

  await progressGate(companyId, ctx.currentGate);  // re-run to trigger floor activation

  await logMilestoneEvent({
    companyId,
    eventType: 'mom_floor_activated',
    gateFrom: ctx.currentGate,
    mrrAtProgression: ctx.currentMrr,
    contextNote:
      `20% MoM growth floor activated. Team is at ${GATE_LABELS[ctx.currentGate]} ` +
      `with MRR $${ctx.currentMrr.toLocaleString()}. ` +
      `From this point, below-floor weeks are flagged in Metric Narrator.`,
    coachNotified: true,
  });

  await enqueueEscalation(
    companyId,
    'queue',
    'other',
    `20% MoM growth floor is now active. Metric Narrator will flag any week below the floor. ` +
    `Current MRR: $${ctx.currentMrr.toLocaleString()}.`,
    { event: 'mom_floor_activated', mrr: ctx.currentMrr }
  );
}

// ------------------------------------------------------------
// 4. Timeline flag (behind the 4-milestone schedule)
// ------------------------------------------------------------
async function checkTimelineFlag(ctx: TeamContext, weekInProgram: number, companyId: string): Promise<void> {
  const flagAt = GATE_TIMELINE_FLAG_AT_WEEK[ctx.currentGate];
  if (flagAt == null) return;
  if (weekInProgram < flagAt) return;

  // Don't re-flag within 21 days of last flag
  const recentlyFlagged = await wasEventLoggedRecently(companyId, 'milestone_timeline_flag', 21);
  if (recentlyFlagged) return;

  await logMilestoneEvent({
    companyId,
    eventType: 'milestone_timeline_flag',
    gateFrom: ctx.currentGate,
    weekInProgram,
    contextNote:
      `Team is at week ${weekInProgram} of the program and still at ` +
      `${GATE_LABELS[ctx.currentGate]}. The target was to advance by week ${flagAt}. ` +
      `This is an advisory flag — not a failure signal.`,
    coachNotified: true,
  });

  await enqueueEscalation(
    companyId,
    'queue',
    'sprint_drift',
    `Timeline advisory: team is at week ${weekInProgram} and still at ` +
    `${GATE_LABELS[ctx.currentGate]} (target was week ${flagAt}). ` +
    `Review the sprint blockers and adjust sprint focus if needed.`,
    { event: 'timeline_flag', gate: ctx.currentGate, weekInProgram, targetWeek: flagAt }
  );
}

// ------------------------------------------------------------
// 5. Fundraise readiness threshold ($200k ARR)
// Queues a suggestion to the coach — never auto-activates
// ------------------------------------------------------------
async function checkFundraiseThreshold(
  ctx: TeamContext,
  metrics: MetricsSummary,
  companyId: string
): Promise<void> {
  const arr = metrics.arr ?? (ctx.currentMrr * 12);
  if (arr < 200_000) return;

  // Only suggest once (idempotent)
  const alreadyLogged = await wasEventLoggedThisWeek(companyId, 'fundraise_threshold_hit');
  if (alreadyLogged) return;

  // Check if fundraise track already activated
  const { data: fundraiseState } = await supabase
    .from('agent_fundraise_state')
    .select('id')
    .eq('company_id', companyId)
    .maybeSingle();
  if (fundraiseState) return;  // already activated

  await logMilestoneEvent({
    companyId,
    eventType: 'fundraise_threshold_hit',
    gateFrom: ctx.currentGate,
    mrrAtProgression: ctx.currentMrr,
    contextNote:
      `Company has hit ~$${Math.round(arr / 1000)}k ARR. ` +
      `Consider activating the fundraise readiness track if this aligns with the team's strategy.`,
    coachNotified: true,
  });

  await enqueueEscalation(
    companyId,
    'queue',
    'other',
    `ARR is ~$${Math.round(arr / 1000)}k — consider activating the fundraise track. ` +
    `Use: "activate fundraise track for [company]" to begin.`,
    { event: 'fundraise_threshold', arr }
  );
}

// ------------------------------------------------------------
// Log a milestone event to the DB
// ------------------------------------------------------------
async function logMilestoneEvent(params: {
  companyId: string;
  eventType: string;
  gateFrom?: VoltaGate;
  gateTo?: VoltaGate;
  daysAtPriorGate?: number;
  mrrAtProgression?: number;
  weekInProgram?: number;
  contextNote?: string;
  coachNotified?: boolean;
}): Promise<void> {
  const { error } = await supabase.from('agent_milestone_events').insert({
    company_id: params.companyId,
    event_type: params.eventType,
    gate_from: params.gateFrom ?? null,
    gate_to: params.gateTo ?? null,
    days_at_prior_gate: params.daysAtPriorGate ?? null,
    mrr_at_progression: params.mrrAtProgression ?? null,
    week_in_program: params.weekInProgram ?? null,
    context_note: params.contextNote ?? null,
    triggered_by: 'system',
    coach_notified: params.coachNotified ?? false,
  });

  if (error) {
    console.error(`[milestone-tracker] Failed to log event:`, error.message);
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

async function fetchAllActiveTeams(): Promise<TeamContext[]> {
  const { data, error } = await supabase
    .from('agent_team_context')
    .select('*')
    .neq('current_gate', '10m_arr');  // skip terminal gate

  if (error) throw new Error(`[milestone-tracker] Failed to fetch teams: ${error.message}`);

  return (data ?? []).map((row: Record<string, unknown>) => ({
    id: row.id as string,
    companyId: row.company_id as string,
    currentGate: row.current_gate as VoltaGate,
    gateEnteredAt: row.gate_entered_at as string | undefined,
    targetGate: row.target_gate as VoltaGate | undefined,
    activeSprintNumber: Number(row.active_sprint_number),
    sprintStartedAt: row.sprint_started_at as string | undefined,
    sprintEndsAt: row.sprint_ends_at as string | undefined,
    lastCoachSessionAt: row.last_coach_session_at as string | undefined,
    nextCoachSessionAt: row.next_coach_session_at as string | undefined,
    momFloorActive: row.mom_floor_active as boolean,
    momFloorPct: Number(row.mom_floor_pct),
    currentMrr: Number(row.current_mrr),
    mrrAtFloorActivation: row.mrr_at_floor_activation ? Number(row.mrr_at_floor_activation) : undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  }));
}

async function fetchLatestMetrics(companyId: string): Promise<MetricsSummary> {
  const { data } = await supabase
    .from('agent_metrics_snapshots')
    .select('mrr, arr, customer_count, mom_growth_pct, snapshot_date')
    .eq('company_id', companyId)
    .order('snapshot_date', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!data) return {};
  return {
    mrr: data.mrr != null ? Number(data.mrr) : undefined,
    arr: data.arr != null ? Number(data.arr) : undefined,
    customerCount: data.customer_count != null ? Number(data.customer_count) : undefined,
    momGrowthPct: data.mom_growth_pct != null ? Number(data.mom_growth_pct) : undefined,
    snapshotDate: data.snapshot_date as string | undefined,
  };
}

async function computeWeekInProgram(companyId: string): Promise<number> {
  // Use gate_entered_at of value_baseline as program start,
  // falling back to team context created_at
  const { data } = await supabase
    .from('agent_milestone_events')
    .select('created_at')
    .eq('company_id', companyId)
    .eq('event_type', 'gate_progression')
    .eq('gate_from', 'value_baseline')
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  let programStart: Date;
  if (data?.created_at) {
    programStart = new Date(data.created_at as string);
  } else {
    // Fall back to team context created_at
    const { data: ctxData } = await supabase
      .from('agent_team_context')
      .select('created_at')
      .eq('company_id', companyId)
      .single();
    programStart = ctxData ? new Date(ctxData.created_at as string) : new Date();
  }

  const diffMs = Date.now() - programStart.getTime();
  return Math.floor(diffMs / (7 * 86_400_000));
}

async function wasEventLoggedThisWeek(companyId: string, eventType: string): Promise<boolean> {
  return wasEventLoggedRecently(companyId, eventType, 7);
}

async function wasEventLoggedRecently(
  companyId: string,
  eventType: string,
  days: number
): Promise<boolean> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { count } = await supabase
    .from('agent_milestone_events')
    .select('*', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('event_type', eventType)
    .gte('created_at', since);

  return (count ?? 0) > 0;
}

// ------------------------------------------------------------
// Coach-triggered: confirm a gate progression
// ------------------------------------------------------------
export async function confirmGateProgression(
  companyId: string,
  toGate: VoltaGate
): Promise<string> {
  const ctx = await fetchTeamContext(companyId);
  if (!ctx) return 'Company not found.';

  const fromGate = ctx.currentGate;
  const fromIndex = GATE_ORDER.indexOf(fromGate);
  const toIndex = GATE_ORDER.indexOf(toGate);

  if (toIndex !== fromIndex + 1) {
    return `Cannot advance more than one gate at a time. Current gate: ${GATE_LABELS[fromGate]}.`;
  }

  const daysAtGate = ctx.gateEnteredAt
    ? Math.floor((Date.now() - new Date(ctx.gateEnteredAt).getTime()) / 86_400_000)
    : 0;

  await progressGate(companyId, toGate);

  await logMilestoneEvent({
    companyId,
    eventType: 'gate_progression',
    gateFrom: fromGate,
    gateTo: toGate,
    daysAtPriorGate: daysAtGate,
    mrrAtProgression: ctx.currentMrr,
    contextNote: `Coach confirmed gate progression from ${GATE_LABELS[fromGate]} to ${GATE_LABELS[toGate]}.`,
    coachNotified: false,
  });

  return (
    `Gate advanced: ${GATE_LABELS[fromGate]} → ${GATE_LABELS[toGate]}.\n` +
    `Days at prior gate: ${daysAtGate}.\n` +
    (toGate === 'x_paying_customers'
      ? `20% MoM growth floor is now active.\n`
      : '') +
    `Founder Memory updated.`
  );
}

async function fetchTeamContext(companyId: string): Promise<TeamContext | null> {
  const { data } = await supabase
    .from('agent_team_context')
    .select('*')
    .eq('company_id', companyId)
    .single();
  if (!data) return null;
  return {
    id: data.id as string,
    companyId: data.company_id as string,
    currentGate: data.current_gate as VoltaGate,
    gateEnteredAt: data.gate_entered_at as string | undefined,
    targetGate: data.target_gate as VoltaGate | undefined,
    activeSprintNumber: Number(data.active_sprint_number),
    sprintStartedAt: data.sprint_started_at as string | undefined,
    sprintEndsAt: data.sprint_ends_at as string | undefined,
    lastCoachSessionAt: data.last_coach_session_at as string | undefined,
    nextCoachSessionAt: data.next_coach_session_at as string | undefined,
    momFloorActive: data.mom_floor_active as boolean,
    momFloorPct: Number(data.mom_floor_pct),
    currentMrr: Number(data.current_mrr),
    mrrAtFloorActivation: data.mrr_at_floor_activation ? Number(data.mrr_at_floor_activation) : undefined,
    createdAt: data.created_at as string,
    updatedAt: data.updated_at as string,
  };
}
