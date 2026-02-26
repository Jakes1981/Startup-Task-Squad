// ============================================================
// Founder Memory — Layer 1 of the Agent Stack
//
// Maintains the full, structured context for each team.
// Every execution agent calls getFounderMemory() before responding.
// Never interprets data — captures and structures only.
// ============================================================

import { supabase } from '../../lib/supabase.js';
import { getSprintContext } from '../../sprint/sprint-context.js';
import type {
  FounderMemory,
  TeamContext,
  Hypothesis,
  CustomerSignal,
  Blocker,
  MetricsSnapshot,
  VoltaGate,
} from '../../types/index.js';

// ------------------------------------------------------------
// Primary entry point — builds the full FounderMemory object
// ------------------------------------------------------------
export async function getFounderMemory(companyId: string): Promise<FounderMemory> {
  const [company, rawContext, sprint, hypotheses, signals, blockers, metrics] =
    await Promise.all([
      fetchCompany(companyId),
      fetchTeamContext(companyId),
      getSprintContext(companyId),
      fetchActiveHypotheses(companyId),
      fetchRecentSignals(companyId),
      fetchSprintBlockers(companyId),
      fetchLatestMetrics(companyId),
    ]);

  // Auto-init context if this is a first-time load
  const teamContext: TeamContext = rawContext ?? (await initTeamContext(companyId));

  // Count pending escalations for context
  const { count: escalationsPending } = await supabase
    .from('agent_escalation_queue')
    .select('*', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('status', 'pending');

  return {
    company,
    teamContext,
    activeSprint: sprint,
    activeHypotheses: hypotheses,
    recentSignals: signals,
    recentBlockers: blockers,
    latestMetrics: metrics ?? undefined,
    escalationsPending: escalationsPending ?? 0,
  };
}

// ------------------------------------------------------------
// Initialise a new team's context (called after coach assignment)
// ------------------------------------------------------------
export async function initTeamContext(companyId: string): Promise<TeamContext> {
  const existing = await fetchTeamContext(companyId);
  if (existing) return existing;

  const { data, error } = await supabase
    .from('agent_team_context')
    .insert({
      company_id: companyId,
      current_gate: 'value_baseline' as VoltaGate,
      active_sprint_number: 1,
      mom_floor_active: false,
      mom_floor_pct: 20.0,
      current_mrr: 0,
    })
    .select()
    .single();

  if (error) throw new Error(`Failed to init team context: ${error.message}`);
  return mapTeamContextRow(data);
}

// ------------------------------------------------------------
// Update gate progression
// Called by Milestone Tracker when a team hits a new gate
// ------------------------------------------------------------
export async function progressGate(
  companyId: string,
  newGate: VoltaGate
): Promise<void> {
  const updates: Record<string, unknown> = {
    current_gate: newGate,
    gate_entered_at: new Date().toISOString(),
  };

  // Activate 20% MoM floor when team hits x_paying_customers
  // (which maps to the $10k ARR milestone)
  if (newGate === 'x_paying_customers') {
    const ctx = await fetchTeamContext(companyId);
    updates.mom_floor_active = true;
    updates.mrr_at_floor_activation = ctx?.currentMrr ?? 0;
  }

  const { error } = await supabase
    .from('agent_team_context')
    .update(updates)
    .eq('company_id', companyId);

  if (error) throw new Error(`Failed to progress gate: ${error.message}`);
}

// ------------------------------------------------------------
// Update MRR after a metrics snapshot
// ------------------------------------------------------------
export async function updateCurrentMrr(
  companyId: string,
  mrr: number
): Promise<void> {
  const { error } = await supabase
    .from('agent_team_context')
    .update({ current_mrr: mrr })
    .eq('company_id', companyId);

  if (error) throw new Error(`Failed to update MRR: ${error.message}`);
}

// ------------------------------------------------------------
// Save sprint commitments from a coach session
// Called post-session to reset the sprint context
// ------------------------------------------------------------
export async function recordCoachSession(
  companyId: string,
  sessionAt: string,
  nextSessionAt: string,
  newSprintNumber: number,
  sprintEndsAt: string,
  goals: Array<{
    category: string;
    goalText: string;
    successMetric?: string;
    owner?: string;
  }>
): Promise<void> {
  // Update team context
  const { error: ctxError } = await supabase
    .from('agent_team_context')
    .update({
      last_coach_session_at: sessionAt,
      next_coach_session_at: nextSessionAt,
      active_sprint_number: newSprintNumber,
      sprint_started_at: new Date().toISOString(),
      sprint_ends_at: sprintEndsAt,
    })
    .eq('company_id', companyId);

  if (ctxError) throw new Error(`Failed to update coach session: ${ctxError.message}`);

  // Insert new sprint goals
  if (goals.length > 0) {
    const { error: goalsError } = await supabase.from('agent_sprint_goals').insert(
      goals.map((g) => ({
        company_id: companyId,
        sprint_number: newSprintNumber,
        category: g.category,
        goal_text: g.goalText,
        success_metric: g.successMetric,
        owner: g.owner,
        status: 'pending',
      }))
    );
    if (goalsError) throw new Error(`Failed to insert sprint goals: ${goalsError.message}`);
  }
}

// ------------------------------------------------------------
// Build a concise text summary of Founder Memory
// Used as system prompt context for execution agents
// ------------------------------------------------------------
export function buildContextSummary(memory: FounderMemory): string {
  const { company, teamContext, activeSprint, activeHypotheses, latestMetrics } = memory;

  const gateLabel = teamContext.currentGate.replace(/_/g, ' ').toUpperCase();
  const goalsSummary =
    activeSprint.goals.length > 0
      ? activeSprint.goals
          .map((g) => `  [${g.status}] ${g.category}: ${g.goalText}`)
          .join('\n')
      : '  (No sprint goals set yet)';

  const hypothesesSummary =
    activeHypotheses.length > 0
      ? activeHypotheses
          .map(
            (h) =>
              `  ${h.hypothesisRef}: "${h.statement}" — for:${h.evidenceFor} against:${h.evidenceAgainst}`
          )
          .join('\n')
      : '  (No active hypotheses)';

  const metricsLine = latestMetrics
    ? `MRR: $${latestMetrics.mrr?.toLocaleString() ?? 'unknown'} | ` +
      `Customers: ${latestMetrics.customerCount ?? 'unknown'} | ` +
      `MoM growth: ${latestMetrics.momGrowthPct?.toFixed(1) ?? 'unknown'}%` +
      (teamContext.momFloorActive && (latestMetrics.momGrowthPct ?? 0) < teamContext.momFloorPct
        ? ' ⚠ BELOW 20% FLOOR'
        : '')
    : 'No recent metrics';

  return `
TEAM: ${company.name}
CURRENT GATE: ${gateLabel}
SPRINT: #${activeSprint.sprintNumber} | ${activeSprint.completionPct}% complete | ${activeSprint.daysRemaining ?? '?'} days remaining

SPRINT GOALS:
${goalsSummary}

ACTIVE HYPOTHESES:
${hypothesesSummary}

LATEST METRICS:
  ${metricsLine}

PENDING ESCALATIONS: ${memory.escalationsPending}
`.trim();
}

// ------------------------------------------------------------
// Private fetchers
// ------------------------------------------------------------

async function fetchCompany(companyId: string) {
  const { data, error } = await supabase
    .from('companies')
    .select('id, name, traction_level')
    .eq('id', companyId)
    .single();

  if (error) throw new Error(`Company not found: ${companyId}`);
  return {
    id: data.id as string,
    name: data.name as string,
    tractionLevel: data.traction_level as string | undefined,
  };
}

async function fetchTeamContext(companyId: string): Promise<TeamContext | null> {
  const { data, error } = await supabase
    .from('agent_team_context')
    .select('*')
    .eq('company_id', companyId)
    .single();

  if (error || !data) return null;
  return mapTeamContextRow(data);
}

async function fetchActiveHypotheses(companyId: string): Promise<Hypothesis[]> {
  const { data } = await supabase
    .from('agent_hypotheses')
    .select('*')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .order('sprint_introduced', { ascending: true });

  return (data ?? []).map(mapHypothesisRow);
}

async function fetchRecentSignals(companyId: string): Promise<CustomerSignal[]> {
  const since = new Date(Date.now() - 14 * 86_400_000).toISOString();
  const { data } = await supabase
    .from('agent_customer_signals')
    .select('*')
    .eq('company_id', companyId)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(20);

  return (data ?? []).map(mapSignalRow);
}

async function fetchSprintBlockers(companyId: string): Promise<Blocker[]> {
  const { data: ctx } = await supabase
    .from('agent_team_context')
    .select('active_sprint_number')
    .eq('company_id', companyId)
    .single();

  const sprint = ctx?.active_sprint_number ?? 1;

  const { data } = await supabase
    .from('agent_blockers')
    .select('*')
    .eq('company_id', companyId)
    .eq('sprint_number', sprint)
    .order('logged_at', { ascending: false });

  return (data ?? []).map(mapBlockerRow);
}

async function fetchLatestMetrics(companyId: string): Promise<MetricsSnapshot | null> {
  const { data } = await supabase
    .from('agent_metrics_snapshots')
    .select('*')
    .eq('company_id', companyId)
    .order('snapshot_date', { ascending: false })
    .limit(1)
    .single();

  return data ? mapMetricsRow(data) : null;
}

// ------------------------------------------------------------
// Row mappers
// ------------------------------------------------------------

function mapTeamContextRow(row: Record<string, unknown>): TeamContext {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    currentGate: row.current_gate as VoltaGate,
    gateEnteredAt: row.gate_entered_at as string | undefined,
    targetGate: row.target_gate as VoltaGate | undefined,
    activeSprintNumber: row.active_sprint_number as number,
    sprintStartedAt: row.sprint_started_at as string | undefined,
    sprintEndsAt: row.sprint_ends_at as string | undefined,
    lastCoachSessionAt: row.last_coach_session_at as string | undefined,
    nextCoachSessionAt: row.next_coach_session_at as string | undefined,
    momFloorActive: row.mom_floor_active as boolean,
    momFloorPct: Number(row.mom_floor_pct),
    currentMrr: Number(row.current_mrr),
    mrrAtFloorActivation: row.mrr_at_floor_activation
      ? Number(row.mrr_at_floor_activation)
      : undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function mapHypothesisRow(row: Record<string, unknown>): Hypothesis {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    hypothesisRef: row.hypothesis_ref as string,
    statement: row.statement as string,
    category: row.category as Hypothesis['category'],
    status: row.status as Hypothesis['status'],
    evidenceFor: row.evidence_for as number,
    evidenceAgainst: row.evidence_against as number,
    sprintIntroduced: row.sprint_introduced as number | undefined,
    setByCoach: row.set_by_coach as boolean,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}

function mapSignalRow(row: Record<string, unknown>): CustomerSignal {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    sprintNumber: row.sprint_number as number | undefined,
    sourceType: row.source_type as CustomerSignal['sourceType'],
    rawContent: row.raw_content as string,
    verbatimQuote: row.verbatim_quote as string | undefined,
    hypothesisImpacts: (row.hypothesis_impacts as CustomerSignal['hypothesisImpacts']) ?? [],
    followUpQuestion: row.follow_up_question as string | undefined,
    escalationFlag: row.escalation_flag as boolean,
    processedAt: row.processed_at as string | undefined,
    createdAt: row.created_at as string,
  };
}

function mapBlockerRow(row: Record<string, unknown>): Blocker {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    sprintNumber: row.sprint_number as number | undefined,
    category: row.category as Blocker['category'],
    description: row.description as string,
    resolution: row.resolution as string | undefined,
    resolved: row.resolved as boolean,
    timeToResolveMins: row.time_to_resolve_mins as number | undefined,
    escalated: row.escalated as boolean,
    loggedAt: row.logged_at as string,
  };
}

function mapMetricsRow(row: Record<string, unknown>): MetricsSnapshot {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    snapshotDate: row.snapshot_date as string,
    sprintNumber: row.sprint_number as number | undefined,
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
  };
}
