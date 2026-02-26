// ============================================================
// Sprint Prep Agent
//
// Generates the pre-session brief for the coach at T-48hrs.
// Output goes to the COACH — not the founder.
//
// Builds on the existing volta-coaching-session skill's
// prep brief format and extends it with agent stack data:
// sprint goal completion, hypothesis evidence, signal summary,
// pending escalations, and a suggested sprint focus.
//
// The coach edits/approves this brief before the session.
// The founder sees the session AGENDA (coach-shaped), not this.
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { supabase } from '../../lib/supabase.js';
import { getFounderMemory, buildContextSummary } from '../context/founder-memory.js';
import { getSprintHistory } from '../../sprint/sprint-context.js';
import { getActiveHypotheses, buildContradictionSummary } from '../context/hypothesis-manager.js';
import { getSignalSummaryForSprint } from './customer-signal-processor.js';
import { getCoachEscalations } from '../routing/escalation-rules.js';
import { getCoachForCompany } from '../../lib/access-control.js';
import type { FounderMemory, Hypothesis, EscalationItem } from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// The structured prep brief
// ------------------------------------------------------------
export interface SprintPrepBrief {
  companyId: string;
  companyName: string;
  coachEmail: string;
  sessionDate?: string;
  sprintNumber: number;
  generatedAt: string;
  sprintAssessment: SprintAssessment;
  signalSummary: SignalSummary;
  hypothesisStatus: HypothesisStatusBlock;
  metricsSummary: MetricsSummary;
  pendingEscalations: EscalationItem[];
  suggestedFocus: string;
  keyQuestions: string[];
  watchFor: string;
  rawMarkdown: string;    // formatted brief ready to show the coach
}

interface SprintAssessment {
  sprintNumber: number;
  completionPct: number;
  completedGoals: string[];
  incompleteGoals: string[];
  daysRemaining: number;
}

interface SignalSummary {
  totalConversations: number;
  keyQuotes: string[];
  pendingFollowUps: string[];
}

interface HypothesisStatusBlock {
  activeCount: number;
  atRiskSummary: string | null;
  supportedThisSprint: string[];
  contradictedThisSprint: string[];
}

interface MetricsSummary {
  currentMrr: number;
  momGrowthPct?: number;
  belowFloor: boolean;
  trend: string;
}

// ------------------------------------------------------------
// Main entry point — generates the brief for a company
// ------------------------------------------------------------
export async function generateSprintPrepBrief(
  companyId: string,
  sessionDate?: string
): Promise<SprintPrepBrief> {
  const memory = await getFounderMemory(companyId);
  const coachEmail = await getCoachForCompany(companyId);

  if (!coachEmail) {
    throw new Error(`No coach assigned to company ${companyId}`);
  }

  const [
    hypotheses,
    signalData,
    sprintHistory,
    escalations,
  ] = await Promise.all([
    getActiveHypotheses(companyId),
    getSignalSummaryForSprint(companyId, memory.teamContext.activeSprintNumber),
    getSprintHistory(companyId, 2),
    getCoachEscalations(coachEmail, true),
  ]);

  // Filter escalations to just this company
  const companyEscalations = escalations.filter((e) => e.companyId === companyId);

  const sprintAssessment = buildSprintAssessment(memory);
  const signalSummary: SignalSummary = {
    totalConversations: signalData.totalSignals,
    keyQuotes: signalData.keyQuotes,
    pendingFollowUps: signalData.pendingFollowUps,
  };
  const hypothesisStatus = buildHypothesisStatus(hypotheses, signalData);
  const metricsSummary = buildMetricsSummary(memory);

  // Generate the strategic layer (suggested focus + key questions + watch-for)
  const strategic = await generateStrategicLayer(
    memory,
    hypotheses,
    signalData,
    sprintAssessment,
    metricsSummary,
    companyEscalations,
    sprintHistory
  );

  const rawMarkdown = buildMarkdown(
    memory,
    coachEmail,
    sessionDate,
    sprintAssessment,
    signalSummary,
    hypothesisStatus,
    metricsSummary,
    companyEscalations,
    strategic
  );

  return {
    companyId,
    companyName: memory.company.name,
    coachEmail,
    sessionDate,
    sprintNumber: memory.teamContext.activeSprintNumber,
    generatedAt: new Date().toISOString(),
    sprintAssessment,
    signalSummary,
    hypothesisStatus,
    metricsSummary,
    pendingEscalations: companyEscalations,
    ...strategic,
    rawMarkdown,
  };
}

// ------------------------------------------------------------
// Auto-run for all companies with sessions in the next 48 hours
// Called by the scheduler daily
// ------------------------------------------------------------
export async function runSprintPrepForUpcomingSessions(): Promise<void> {
  const in48hrs = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();

  const { data: companies } = await supabase
    .from('agent_team_context')
    .select('company_id, next_coach_session_at')
    .gte('next_coach_session_at', now)
    .lte('next_coach_session_at', in48hrs);

  if (!companies || companies.length === 0) return;

  await Promise.allSettled(
    companies.map((c) =>
      generateSprintPrepBrief(
        c.company_id as string,
        c.next_coach_session_at as string
      ).then((brief) => saveSprintBrief(brief))
    )
  );
}

// ------------------------------------------------------------
// Save brief to DB for coach to retrieve
// ------------------------------------------------------------
async function saveSprintBrief(brief: SprintPrepBrief): Promise<void> {
  // Store in escalation queue as a 'queue' item for the coach to review
  // This surfaces it in the coach's prep workflow without a separate table
  await supabase.from('agent_escalation_queue').insert({
    company_id: brief.companyId,
    coach_email: brief.coachEmail,
    priority: 'queue',
    trigger_type: 'other',
    summary: `Sprint #${brief.sprintNumber} prep brief for ${brief.companyName} ready for review.`,
    context_data: {
      type: 'sprint_prep_brief',
      rawMarkdown: brief.rawMarkdown,
      sessionDate: brief.sessionDate,
      completionPct: brief.sprintAssessment.completionPct,
    },
    status: 'pending',
  });
}

// ------------------------------------------------------------
// Generate the strategic layer via Claude
// (suggested focus, key questions, watch-for pattern)
// ------------------------------------------------------------
async function generateStrategicLayer(
  memory: FounderMemory,
  hypotheses: Hypothesis[],
  signalData: Awaited<ReturnType<typeof getSignalSummaryForSprint>>,
  sprint: SprintAssessment,
  metrics: MetricsSummary,
  escalations: EscalationItem[],
  history: Awaited<ReturnType<typeof getSprintHistory>>
): Promise<{ suggestedFocus: string; keyQuestions: string[]; watchFor: string }> {
  const contextSummary = buildContextSummary(memory);
  const priorHistory = history
    .map((h) => `Sprint #${h.sprintNumber}: ${h.completionPct}% complete`)
    .join(', ');

  const escalationNotes =
    escalations.length > 0
      ? escalations.map((e) => `- [${e.triggerType}] ${e.summary}`).join('\n')
      : 'None pending';

  const systemPrompt = `You are preparing a coaching session brief for a Volta portfolio company coach.

Your job: Generate the strategic coaching layer — what the coach should focus on, what questions to ask, and what pattern to watch for.

RULES:
- suggestedFocus: ONE thing the sprint should focus on, with a one-sentence rationale. This is a SUGGESTION — the coach decides.
- keyQuestions: 3 specific, open-ended questions the coach should bring to the session (not generic "how are things going?" questions).
- watchFor: ONE pattern across recent sprints/signals that the coach should probe — positive or negative trend that might not be obvious from the numbers alone.
- Be specific to THIS team's situation, not generic startup advice.
- Never include advice the agent stack is already handling autonomously.

Respond as JSON: { "suggestedFocus": string, "keyQuestions": string[], "watchFor": string }

Team context:
${contextSummary}

Sprint completion history: ${priorHistory || 'First sprint'}

Current sprint completion: ${sprint.completionPct}% | ${sprint.daysRemaining} days remaining

Pending escalations:
${escalationNotes}

Customer signal count this sprint: ${signalData.totalSignals}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 600,
    messages: [
      {
        role: 'user',
        content: 'Generate the strategic coaching layer for this session brief.',
      },
    ],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    const parsed = JSON.parse(jsonStr);
    return {
      suggestedFocus: String(parsed.suggestedFocus ?? ''),
      keyQuestions: Array.isArray(parsed.keyQuestions) ? parsed.keyQuestions.slice(0, 3) : [],
      watchFor: String(parsed.watchFor ?? ''),
    };
  } catch {
    return {
      suggestedFocus: 'Review sprint goal completion and align on next priorities.',
      keyQuestions: [
        'What moved the needle most in this sprint?',
        'What was the hardest blocker and did we solve it?',
        'What are you most uncertain about heading into the next sprint?',
      ],
      watchFor: 'Insufficient data to identify patterns — first sprint.',
    };
  }
}

// ------------------------------------------------------------
// Block builders
// ------------------------------------------------------------

function buildSprintAssessment(memory: FounderMemory): SprintAssessment {
  const { activeSprint, teamContext } = memory;
  const completed = activeSprint.goals.filter((g) => g.status === 'completed').map((g) => g.goalText);
  const incomplete = activeSprint.goals.filter((g) => g.status !== 'completed').map((g) => g.goalText);

  return {
    sprintNumber: activeSprint.sprintNumber,
    completionPct: activeSprint.completionPct,
    completedGoals: completed,
    incompleteGoals: incomplete,
    daysRemaining: activeSprint.daysRemaining ?? 0,
  };
}

function buildHypothesisStatus(
  hypotheses: Hypothesis[],
  signalData: Awaited<ReturnType<typeof getSignalSummaryForSprint>>
): HypothesisStatusBlock {
  const atRisk = buildContradictionSummary(hypotheses);

  const supportedThisSprint = signalData.byHypothesis
    .filter((h) => h.supports > h.contradicts && h.supports > 0)
    .map((h) => `${h.ref}: ${h.supports} supporting signals`);

  const contradictedThisSprint = signalData.byHypothesis
    .filter((h) => h.contradicts > h.supports && h.contradicts > 0)
    .map((h) => `${h.ref}: ${h.contradicts} contradicting signals`);

  return {
    activeCount: hypotheses.length,
    atRiskSummary: atRisk,
    supportedThisSprint,
    contradictedThisSprint,
  };
}

function buildMetricsSummary(memory: FounderMemory): MetricsSummary {
  const { latestMetrics, teamContext } = memory;
  const belowFloor =
    teamContext.momFloorActive &&
    (latestMetrics?.momGrowthPct ?? 0) < teamContext.momFloorPct;

  return {
    currentMrr: teamContext.currentMrr,
    momGrowthPct: latestMetrics?.momGrowthPct,
    belowFloor,
    trend: latestMetrics?.narrative ?? 'No metrics logged this sprint.',
  };
}

// ------------------------------------------------------------
// Build the final markdown brief — coach-readable format
// Extends the volta-coaching-session SKILL prep brief template
// ------------------------------------------------------------
function buildMarkdown(
  memory: FounderMemory,
  coachEmail: string,
  sessionDate: string | undefined,
  sprint: SprintAssessment,
  signals: SignalSummary,
  hypotheses: HypothesisStatusBlock,
  metrics: MetricsSummary,
  escalations: EscalationItem[],
  strategic: { suggestedFocus: string; keyQuestions: string[]; watchFor: string }
): string {
  const dateStr = sessionDate
    ? new Date(sessionDate).toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
      })
    : 'Upcoming session';

  const completionBar = `${'█'.repeat(Math.round(sprint.completionPct / 10))}${'░'.repeat(10 - Math.round(sprint.completionPct / 10))} ${sprint.completionPct}%`;

  const lines: string[] = [
    `# COACHING PREP: ${memory.company.name}`,
    `**${dateStr}** · Sprint #${sprint.sprintNumber} · Gate: ${memory.teamContext.currentGate.replace(/_/g, ' ')}`,
    `*Generated ${new Date().toLocaleDateString()} — edit before sending to founder*`,
    '',
    '---',
    '',
    '## CONTEXT SNAPSHOT',
    `- **Stage:** ${memory.teamContext.currentGate.replace(/_/g, ' ')}`,
    `- **MRR:** $${metrics.currentMrr.toLocaleString()}${metrics.momGrowthPct != null ? ` (${metrics.momGrowthPct.toFixed(1)}% MoM)` : ''}${metrics.belowFloor ? ' ⚠ BELOW 20% FLOOR' : ''}`,
    `- **Customer conversations this sprint:** ${signals.totalConversations}`,
    `- **Pending escalations:** ${escalations.length}`,
    '',
    '---',
    '',
    `## SPRINT #${sprint.sprintNumber} ASSESSMENT`,
    `Progress: ${completionBar}`,
    '',
  ];

  if (sprint.completedGoals.length > 0) {
    lines.push('**Completed:**');
    sprint.completedGoals.forEach((g) => lines.push(`  ✓ ${g}`));
  }
  if (sprint.incompleteGoals.length > 0) {
    lines.push('**Not completed:**');
    sprint.incompleteGoals.forEach((g) => lines.push(`  ✗ ${g}`));
  }

  lines.push('', '---', '', '## CUSTOMER SIGNALS');
  if (signals.totalConversations === 0) {
    lines.push('⚠ **No customer conversations logged this sprint.**');
  } else {
    lines.push(`${signals.totalConversations} conversation(s) logged.`);
    if (signals.keyQuotes.length > 0) {
      lines.push('', '**Key quotes:**');
      signals.keyQuotes.forEach((q) => lines.push(`  > "${q}"`));
    }
  }

  lines.push('', '---', '', '## HYPOTHESIS STATUS');
  lines.push(`Active hypotheses: ${hypotheses.activeCount}`);
  if (hypotheses.supportedThisSprint.length > 0) {
    lines.push('', '**Gaining support this sprint:**');
    hypotheses.supportedThisSprint.forEach((h) => lines.push(`  ↑ ${h}`));
  }
  if (hypotheses.contradictedThisSprint.length > 0) {
    lines.push('', '**Being contradicted this sprint:**');
    hypotheses.contradictedThisSprint.forEach((h) => lines.push(`  ↓ ${h}`));
  }
  if (hypotheses.atRiskSummary) {
    lines.push('', `**⚠ At risk (needs discussion):**`);
    lines.push(hypotheses.atRiskSummary);
  }

  if (escalations.length > 0) {
    lines.push('', '---', '', '## FLAGGED ITEMS (from agent stack)');
    escalations.forEach((e) => {
      lines.push(`- **[${e.triggerType.replace(/_/g, ' ')}]** ${e.summary}`);
    });
  }

  lines.push('', '---', '', '## COME IN READY TO');
  lines.push('', `**Suggested sprint focus:** ${strategic.suggestedFocus}`);
  lines.push('', '**Key questions to bring:**');
  strategic.keyQuestions.forEach((q, i) => lines.push(`  ${i + 1}. ${q}`));

  lines.push('', '---', '', '## WATCH FOR');
  lines.push(strategic.watchFor);

  lines.push('', '---');
  lines.push('*Brief generated by Volta Agent Stack · Edit freely · Not shown to founder*');

  return lines.join('\n');
}
