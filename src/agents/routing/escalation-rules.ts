// ============================================================
// Router + Escalation Rules — Layer 3 of the Agent Stack
//
// Decides what gets handled autonomously vs. what needs a human.
// Three tiers:
//   1. Autonomous — coach never notified
//   2. Queue      — coach sees it at next session prep
//   3. Immediate  — push notification to coach now
//
// Plus hard stops — agent refuses to engage entirely.
// ============================================================

import { supabase } from '../../lib/supabase.js';
import { getCoachForCompany } from '../../lib/access-control.js';
import type {
  EscalationTrigger,
  EscalationPriority,
  EscalationItem,
  FounderMemory,
  BlockerCategory,
  DISTRESS_PATTERNS,
  HARD_STOP_PATTERNS,
} from '../../types/index.js';
import { DISTRESS_PATTERNS as DISTRESS, HARD_STOP_PATTERNS as HARD_STOPS } from '../../types/index.js';

// ------------------------------------------------------------
// Route decision — what should happen with this founder input?
// ------------------------------------------------------------

export type RouteDecision =
  | { action: 'handle'; agent: string }
  | { action: 'hard_stop'; message: string }
  | { action: 'escalate_immediate'; trigger: EscalationTrigger; summary: string }
  | { action: 'queue_for_coach'; trigger: EscalationTrigger; summary: string };

export function routeFounderInput(
  input: string,
  memory: FounderMemory
): RouteDecision {
  const lower = input.toLowerCase();

  // --- Hard stops first ---
  for (const pattern of HARD_STOPS) {
    if (pattern.test(input)) {
      return {
        action: 'hard_stop',
        message: buildHardStopMessage(input, memory),
      };
    }
  }

  // --- Immediate escalation checks ---
  for (const pattern of DISTRESS) {
    if (pattern.test(input)) {
      return {
        action: 'escalate_immediate',
        trigger: detectDistressTrigger(input),
        summary: `Founder at ${memory.company.name} may need immediate support. Message flagged for distress signal.`,
      };
    }
  }

  if (/co[- ]?founder.*(fight|conflict|leaving|quit|splitting|issue)/i.test(input)) {
    return {
      action: 'escalate_immediate',
      trigger: 'co_founder_conflict',
      summary: `Co-founder conflict flagged at ${memory.company.name}. Requires coach attention before next session.`,
    };
  }

  if (/\b(legal|lawsuit|sued|compliance|gdpr|privacy policy|terms of service)\b/i.test(input)) {
    return {
      action: 'escalate_immediate',
      trigger: 'legal_financial',
      summary: `Legal/compliance issue raised by ${memory.company.name}. Requires coach review.`,
    };
  }

  if (/\b(customer (left|cancelled|churned|pulled out)|lost (our|the) (customer|client|pilot))\b/i.test(input)) {
    return {
      action: 'escalate_immediate',
      trigger: 'customer_churn',
      summary: `Pilot/customer churn reported at ${memory.company.name}. High priority.`,
    };
  }

  if (/\b(competitor|rival).*(raised|launch|funded|announced)\b/i.test(input)) {
    return {
      action: 'escalate_immediate',
      trigger: 'competitor_event',
      summary: `${memory.company.name} flagged a significant competitor event that may affect strategy.`,
    };
  }

  // --- Queue for next session ---
  if (/should (i|we) pivot/i.test(input)) {
    return {
      action: 'queue_for_coach',
      trigger: 'pivot_question',
      summary: `${memory.company.name} founder is asking whether to pivot. Queued for next session.`,
    };
  }

  // Sprint drift check (handled by periodic checker, but also inline)
  const { activeSprint } = memory;
  if (
    activeSprint.goals.length > 0 &&
    activeSprint.completionPct < 30 &&
    (activeSprint.daysRemaining ?? 14) <= 7
  ) {
    // Don't escalate here — this is checked by the periodic monitor.
    // Just note it for agent context.
  }

  // --- Default: handle autonomously, pick the right agent ---
  const agent = pickAgent(input, lower);
  return { action: 'handle', agent };
}

// ------------------------------------------------------------
// Pick which execution agent should handle a message
// ------------------------------------------------------------
function pickAgent(input: string, lower: string): string {
  if (/\b(stuck|blocked|can't figure|error|doesn't work|broken|failing)\b/i.test(input)) {
    return 'blocker-resolver';
  }
  if (/\b(customer said|just got off a call|feedback|they told me|interview)\b/i.test(input)) {
    return 'customer-signal-processor';
  }
  if (/\b(how do i (find|reach|get) customers|distribution|channel|outreach|marketing|linkedin|cold email)\b/i.test(input)) {
    return 'distribution-advisor';
  }
  if (/\b(build|feature|ship|code|architecture|stack|database|api|implement)\b/i.test(input)) {
    return 'build-advisor';
  }
  if (/\b(metrics|mrr|arr|growth|revenue|numbers|churn|retention)\b/i.test(input)) {
    return 'metric-narrator';
  }
  if (/\b(investor|fundraise|raise|pitch|deck|term sheet|valuation|vc)\b/i.test(input)) {
    return 'fundraise-readiness';
  }

  // Default to blocker resolver — it handles general "I need help" cases
  return 'blocker-resolver';
}

// ------------------------------------------------------------
// Enqueue an escalation item (async, non-blocking for founder)
// ------------------------------------------------------------
export async function enqueueEscalation(
  companyId: string,
  priority: EscalationPriority,
  triggerType: EscalationTrigger,
  summary: string,
  contextData: Record<string, unknown> = {}
): Promise<void> {
  const coachEmail = await getCoachForCompany(companyId);
  if (!coachEmail) {
    // No coach assigned — escalate to a default leadership address
    const fallback = (process.env.SENIOR_LEADERSHIP_EMAILS ?? 'jaco@voltaeffect.com')
      .split(',')[0]
      .trim();
    await insertEscalation(companyId, fallback, priority, triggerType, summary, contextData);
    return;
  }

  await insertEscalation(companyId, coachEmail, priority, triggerType, summary, contextData);
}

async function insertEscalation(
  companyId: string,
  coachEmail: string,
  priority: EscalationPriority,
  triggerType: EscalationTrigger,
  summary: string,
  contextData: Record<string, unknown>
): Promise<void> {
  const { error } = await supabase.from('agent_escalation_queue').insert({
    company_id: companyId,
    coach_email: coachEmail,
    priority,
    trigger_type: triggerType,
    summary,
    context_data: contextData,
    status: 'pending',
  });

  if (error) {
    // Log but don't throw — escalation failure shouldn't break the user experience
    console.error(`Failed to enqueue escalation for ${companyId}:`, error.message);
  }
}

// ------------------------------------------------------------
// Periodic checks run by the system (not triggered by founder input)
// Call these on a schedule: daily for immediate, per-sprint for queue
// ------------------------------------------------------------

// Convenience wrapper for the scheduler — fetches memory internally
export async function runPeriodicChecksForCompany(companyId: string): Promise<void> {
  const { getFounderMemory } = await import('../context/founder-memory.js');
  const memory = await getFounderMemory(companyId);
  await runPeriodicChecks(companyId, memory);
}

export async function runPeriodicChecks(companyId: string, memory: FounderMemory): Promise<void> {
  await Promise.all([
    checkSprintDrift(companyId, memory),
    checkCustomerConversationInactivity(companyId, memory),
    checkMetricDecline(companyId, memory),
    checkRepeatedBlockers(companyId, memory),
    checkSignalContradictions(companyId, memory),
  ]);
}

async function checkSprintDrift(companyId: string, memory: FounderMemory): Promise<void> {
  const { activeSprint } = memory;
  if (
    activeSprint.goals.length > 0 &&
    activeSprint.completionPct < 30 &&
    (activeSprint.daysRemaining ?? 14) <= 7
  ) {
    await enqueueEscalation(
      companyId,
      'queue',
      'sprint_drift',
      `${memory.company.name} sprint #${activeSprint.sprintNumber} is at ${activeSprint.completionPct}% completion with ${activeSprint.daysRemaining} days left.`,
      { sprintNumber: activeSprint.sprintNumber, completionPct: activeSprint.completionPct }
    );
  }
}

async function checkCustomerConversationInactivity(
  companyId: string,
  memory: FounderMemory
): Promise<void> {
  const inactivityDays = parseInt(process.env.DISTRIBUTION_INACTIVITY_DAYS ?? '21', 10);
  const { recentSignals } = memory;

  // Check if any signal in the last N days was a customer conversation
  const cutoff = new Date(Date.now() - inactivityDays * 86_400_000).toISOString();
  const hasRecentConversation = recentSignals.some(
    (s) =>
      ['call_notes', 'transcript'].includes(s.sourceType) &&
      s.createdAt >= cutoff
  );

  if (!hasRecentConversation && memory.teamContext.currentGate !== '1m_arr' && memory.teamContext.currentGate !== '10m_arr') {
    await enqueueEscalation(
      companyId,
      'queue',
      'no_customer_conversations',
      `${memory.company.name} has had no logged customer conversations in ${inactivityDays} days. Distribution advisor should be triggered.`,
      { daysSinceLastConversation: inactivityDays }
    );
  }
}

async function checkMetricDecline(companyId: string, memory: FounderMemory): Promise<void> {
  // Need 2 consecutive weeks of decline — fetch last 2 snapshots
  const { data: snapshots } = await supabase
    .from('agent_metrics_snapshots')
    .select('mom_growth_pct, snapshot_date')
    .eq('company_id', companyId)
    .order('snapshot_date', { ascending: false })
    .limit(2);

  if (!snapshots || snapshots.length < 2) return;

  const [latest, prior] = snapshots;
  const latestGrowth = Number(latest.mom_growth_pct ?? 0);
  const priorGrowth = Number(prior.mom_growth_pct ?? 0);

  if (latestGrowth < 0 && priorGrowth < 0) {
    await enqueueEscalation(
      companyId,
      'queue',
      'metric_decline',
      `${memory.company.name} has had 2 consecutive weeks of negative MoM growth (${priorGrowth.toFixed(1)}% then ${latestGrowth.toFixed(1)}%).`,
      { latestGrowth, priorGrowth }
    );
  }
}

async function checkRepeatedBlockers(companyId: string, memory: FounderMemory): Promise<void> {
  const threshold = parseInt(process.env.BLOCKER_ESCALATION_THRESHOLD ?? '3', 10);
  const { recentBlockers } = memory;

  // Count by category this sprint
  const categoryCounts = new Map<BlockerCategory, number>();
  for (const b of recentBlockers) {
    categoryCounts.set(b.category, (categoryCounts.get(b.category) ?? 0) + 1);
  }

  for (const [category, count] of categoryCounts) {
    if (count >= threshold) {
      // Check if we already escalated this category this sprint
      const { data: existing } = await supabase
        .from('agent_escalation_queue')
        .select('id')
        .eq('company_id', companyId)
        .eq('trigger_type', 'repeated_blocker')
        .contains('context_data', { category })
        .gte('created_at', memory.teamContext.sprintStartedAt ?? new Date(0).toISOString())
        .limit(1);

      if (!existing || existing.length === 0) {
        await enqueueEscalation(
          companyId,
          'queue',
          'repeated_blocker',
          `${memory.company.name} has hit the same "${category}" blocker ${count} times this sprint. May need structural intervention.`,
          { category, count, sprintNumber: memory.teamContext.activeSprintNumber }
        );
      }
    }
  }
}

async function checkSignalContradictions(companyId: string, memory: FounderMemory): Promise<void> {
  const { recentSignals, activeHypotheses } = memory;

  // Count contradictions per hypothesis this sprint
  const contradictions = new Map<string, number>();
  for (const signal of recentSignals) {
    for (const impact of signal.hypothesisImpacts) {
      if (impact.direction === 'contradicts') {
        contradictions.set(impact.hypothesisRef, (contradictions.get(impact.hypothesisRef) ?? 0) + 1);
      }
    }
  }

  for (const [ref, count] of contradictions) {
    if (count >= 3) {
      const hyp = activeHypotheses.find((h) => h.hypothesisRef === ref);
      await enqueueEscalation(
        companyId,
        'queue',
        'signal_contradiction',
        `${memory.company.name}: Hypothesis ${ref} ("${hyp?.statement?.substring(0, 80) ?? '?'}...") has been contradicted ${count} times this sprint.`,
        { hypothesisRef: ref, count, hypothesisStatement: hyp?.statement }
      );
    }
  }
}

// ------------------------------------------------------------
// Hard stop message builder
// ------------------------------------------------------------
function buildHardStopMessage(input: string, memory: FounderMemory): string {
  const coachName = 'your coach'; // could be enriched with coach name from memory
  return (
    `This is a decision that needs to involve ${coachName} directly — ` +
    `it touches an area (hiring, equity, legal, or commitment) where agent advice could cause real harm. ` +
    `I've flagged this for ${coachName}. ` +
    `\n\nWhile you wait: what's the underlying problem you're trying to solve? ` +
    `If you describe that, I can help you think through the context so your conversation with ${coachName} is more productive.`
  );
}

function detectDistressTrigger(input: string): EscalationTrigger {
  if (/co[- ]?founder/i.test(input)) return 'co_founder_conflict';
  if (/money|runway|broke|paying/i.test(input)) return 'legal_financial';
  return 'distress_signal';
}

// ------------------------------------------------------------
// Get pending escalations for a coach (access-controlled by caller)
// ------------------------------------------------------------
export async function getCoachEscalations(
  coachEmail: string,
  onlyPending = true
): Promise<EscalationItem[]> {
  let query = supabase
    .from('agent_escalation_queue')
    .select('*')
    .eq('coach_email', coachEmail)
    .order('created_at', { ascending: false });

  if (onlyPending) {
    query = query.eq('status', 'pending');
  }

  const { data, error } = await query;
  if (error) throw new Error(`Failed to fetch escalations: ${error.message}`);

  return (data ?? []).map(mapEscalationRow);
}

function mapEscalationRow(row: Record<string, unknown>): EscalationItem {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    coachEmail: row.coach_email as string,
    priority: row.priority as EscalationPriority,
    triggerType: row.trigger_type as EscalationTrigger,
    summary: row.summary as string,
    contextData: (row.context_data as Record<string, unknown>) ?? {},
    status: row.status as EscalationItem['status'],
    viewedAt: row.viewed_at as string | undefined,
    actionedAt: row.actioned_at as string | undefined,
    createdAt: row.created_at as string,
  };
}
