// ============================================================
// Fundraise Readiness
//
// Tracks readiness continuously across 6 dimensions and
// generates materials when the coach triggers the fundraise
// track. Output is COACH-GATED — not shown to the founder
// until coach_approved = true.
//
// Triggered by:
//   1. Coach marks team as "fundraise track" (explicit activation)
//   2. $200k ARR threshold hit (auto-activation suggestion to coach)
//
// The 6 dimensions:
//   1. Traction       — MoM growth, customers, MRR, trajectory
//   2. Narrative      — Clarity of the "why us, why now" story
//   3. Team proof     — Domain expertise, complementary skills, commitment
//   4. Market size    — TAM/SAM/SOM clarity and credibility
//   5. Differentiation — Why this team/approach vs alternatives
//   6. Ask clarity    — How much, for what milestone, why that number
//
// Hard rules:
//   - Never tells founder "you're ready to raise"
//   - Never fabricates or extrapolates metrics
//   - Never contacts investors or sends on behalf of anyone
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { supabase } from '../../lib/supabase.js';
import { getFounderMemory, buildContextSummary } from '../context/founder-memory.js';
import { getActiveHypotheses } from '../context/hypothesis-manager.js';
import { enqueueEscalation } from '../routing/escalation-rules.js';
import { getCoachForCompany } from '../../lib/access-control.js';
import type { AgentRequest, AgentResponse, FounderMemory, AgentUser } from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// Dimension score (0.0–1.0) with rationale
// ------------------------------------------------------------
interface DimensionScore {
  score: number;
  rationale: string;
  gaps: string[];
}

export interface ReadinessAssessment {
  traction: DimensionScore;
  narrative: DimensionScore;
  team_proof: DimensionScore;
  market_size: DimensionScore;
  differentiation: DimensionScore;
  ask_clarity: DimensionScore;
  overall: number;
  overall_summary: string;
  recommended_timeline: string;
}

// ------------------------------------------------------------
// Zod schema for Claude's assessment output
// ------------------------------------------------------------
const AssessmentSchema = z.object({
  traction: z.object({
    score: z.number().min(0).max(1),
    rationale: z.string(),
    gaps: z.array(z.string()),
  }),
  narrative: z.object({
    score: z.number().min(0).max(1),
    rationale: z.string(),
    gaps: z.array(z.string()),
  }),
  team_proof: z.object({
    score: z.number().min(0).max(1),
    rationale: z.string(),
    gaps: z.array(z.string()),
  }),
  market_size: z.object({
    score: z.number().min(0).max(1),
    rationale: z.string(),
    gaps: z.array(z.string()),
  }),
  differentiation: z.object({
    score: z.number().min(0).max(1),
    rationale: z.string(),
    gaps: z.array(z.string()),
  }),
  ask_clarity: z.object({
    score: z.number().min(0).max(1),
    rationale: z.string(),
    gaps: z.array(z.string()),
  }),
  overall_summary: z.string(),
  recommended_timeline: z.string().describe(
    'When this team should start investor conversations based on current trajectory — honest, not optimistic'
  ),
});

const MaterialsSchema = z.object({
  investor_targets: z.array(
    z.object({
      name: z.string(),
      firm: z.string(),
      thesis: z.string().describe('Why this investor specifically — their thesis match'),
      why_relevant: z.string().describe('One sentence: why they are right for this team'),
      priority: z.enum(['high', 'medium']),
    })
  ).describe('20-30 specific investor targets appropriate for this round and sector'),
  cold_outreach_paragraph: z.string().describe(
    '3-4 sentence cold outreach paragraph: company in one sentence, traction hook, ask. ' +
    'Reads like a human wrote it. No buzzwords.'
  ),
  deck_outline: z.string().describe(
    'Ordered list of slide titles with one sentence describing what each slide must prove. ' +
    'Only include slides that matter for this stage and investor type.'
  ),
});

// ------------------------------------------------------------
// Activate fundraise tracking (coach-only action)
// ------------------------------------------------------------
export async function activateFundraiseTrack(
  companyId: string,
  requestingUser: AgentUser,
  targetRound: string,
  targetAmount?: number,
): Promise<{ message: string }> {
  if (requestingUser.role !== 'coach' && requestingUser.role !== 'senior_leadership') {
    return { message: 'Only coaches and leadership can activate the fundraise track.' };
  }

  const { error } = await supabase
    .from('agent_fundraise_state')
    .upsert(
      {
        company_id: companyId,
        is_active: true,
        activated_by: requestingUser.email,
        activated_at: new Date().toISOString(),
        target_round: targetRound,
        target_amount: targetAmount,
        coach_approved: false,
      },
      { onConflict: 'company_id' },
    );

  if (error) throw new Error(`Failed to activate fundraise track: ${error.message}`);

  // Trigger assessment immediately
  await runReadinessAssessment(companyId);
  return { message: `Fundraise track activated for this company. Readiness assessment generated — review before sharing with founder.` };
}

// ------------------------------------------------------------
// Run a full readiness assessment (can be called on a schedule)
// ------------------------------------------------------------
export async function runReadinessAssessment(companyId: string): Promise<ReadinessAssessment> {
  const memory = await getFounderMemory(companyId);
  const hypotheses = await getActiveHypotheses(companyId);
  const state = await getFundraiseState(companyId);

  const assessment = await generateAssessment(memory, hypotheses, state);
  const overall = calculateOverallScore(assessment);

  // Persist scores
  await supabase
    .from('agent_fundraise_state')
    .update({
      score_traction:        assessment.traction.score,
      score_narrative:       assessment.narrative.score,
      score_team_proof:      assessment.team_proof.score,
      score_market_size:     assessment.market_size.score,
      score_differentiation: assessment.differentiation.score,
      score_ask_clarity:     assessment.ask_clarity.score,
      overall_score:         overall,
      score_rationale: {
        traction:        assessment.traction.rationale,
        narrative:       assessment.narrative.rationale,
        team_proof:      assessment.team_proof.rationale,
        market_size:     assessment.market_size.rationale,
        differentiation: assessment.differentiation.rationale,
        ask_clarity:     assessment.ask_clarity.rationale,
      },
      last_assessed_at: new Date().toISOString(),
    })
    .eq('company_id', companyId);

  // If overall score >= 0.7, generate materials too
  if (overall >= 0.7 && state?.is_active) {
    await generateMaterials(companyId, memory, assessment, state?.target_round ?? 'seed');
  }

  return { ...assessment, overall };
}

// ------------------------------------------------------------
// Handle founder request about fundraising (routing check first)
// ------------------------------------------------------------
export async function handleFundraiseQuery(request: AgentRequest): Promise<AgentResponse> {
  const memory = await getFounderMemory(request.companyId);
  const state = await getFundraiseState(request.companyId);

  // If fundraise track not active, give process guidance only
  if (!state?.is_active) {
    return {
      output: buildPreActivationResponse(memory),
    };
  }

  // If materials not yet coach-approved, give interim response
  if (!state.coach_approved) {
    return {
      output:
        `Your fundraise readiness assessment is being prepared. ` +
        `Your coach will review it before it's ready for you — they'll bring it to your next session.\n\n` +
        `In the meantime: what specific fundraise question can I help with? ` +
        `I can explain process, help you think through your narrative, or answer questions about how investor conversations work.`,
    };
  }

  // Materials approved — surface them
  const lines: string[] = [
    `**Fundraise Readiness — ${memory.company.name}**`,
    `Round: ${state.target_round ?? 'seed'} | Target: ${state.target_amount ? `$${(state.target_amount / 1_000_000).toFixed(1)}M` : 'TBD'}`,
    '',
    buildScoreCard(state),
    '',
    '---',
    '',
    '**Cold outreach paragraph:**',
    state.cold_outreach_paragraph ?? '*(Generating — check back shortly)*',
    '',
    '---',
    '',
    '**Deck outline:**',
    state.deck_outline ?? '*(Generating — check back shortly)*',
  ];

  return { output: lines.join('\n') };
}

// ------------------------------------------------------------
// Auto-trigger: suggest fundraise activation when $200k ARR hit
// ------------------------------------------------------------
export async function checkArrThresholdTrigger(companyId: string): Promise<void> {
  const ARR_THRESHOLD = 200_000;

  const { data: ctx } = await supabase
    .from('agent_team_context')
    .select('current_mrr')
    .eq('company_id', companyId)
    .single();

  if (!ctx) return;
  const arr = Number(ctx.current_mrr) * 12;
  if (arr < ARR_THRESHOLD) return;

  // Check if already active or already suggested
  const state = await getFundraiseState(companyId);
  if (state?.is_active) return;

  const { data: existing } = await supabase
    .from('agent_escalation_queue')
    .select('id')
    .eq('company_id', companyId)
    .contains('context_data', { type: 'fundraise_threshold' })
    .limit(1);

  if (existing && existing.length > 0) return;

  await enqueueEscalation(
    companyId,
    'queue',
    'other',
    `${companyId} has hit ~$${Math.round(arr / 1000)}k ARR. Consider activating the fundraise track.`,
    { type: 'fundraise_threshold', arr },
  );
}

// ------------------------------------------------------------
// Coach approves the materials to share with founder
// ------------------------------------------------------------
export async function approveForFounder(
  companyId: string,
  requestingUser: AgentUser,
): Promise<void> {
  if (requestingUser.role !== 'coach' && requestingUser.role !== 'senior_leadership') {
    throw new Error('Only coaches can approve fundraise materials for founder sharing');
  }

  const { error } = await supabase
    .from('agent_fundraise_state')
    .update({
      coach_approved: true,
      coach_approved_at: new Date().toISOString(),
      coach_approved_by: requestingUser.email,
    })
    .eq('company_id', companyId);

  if (error) throw new Error(`Failed to approve materials: ${error.message}`);
}

// ------------------------------------------------------------
// Claude: generate the 6-dimension assessment
// ------------------------------------------------------------
async function generateAssessment(
  memory: FounderMemory,
  hypotheses: Awaited<ReturnType<typeof getActiveHypotheses>>,
  state: FundraiseState | null,
): Promise<z.infer<typeof AssessmentSchema>> {
  const contextSummary = buildContextSummary(memory);

  const systemPrompt = `You are evaluating a startup's fundraise readiness for a Volta portfolio company.

Score each of 6 dimensions from 0.0 to 1.0. Be honest — VCs will probe every weakness.

Scoring guidelines:
- 0.0–0.3: Significant gap, not fundable on this dimension
- 0.4–0.6: Developing, fundable with strong performance on other dimensions
- 0.7–0.8: Strong, investor-grade
- 0.9–1.0: Exceptional, rare at this stage

Dimensions:
1. traction: MoM growth consistency, customer count, MRR level, trajectory credibility
2. narrative: "Why us, why now, why this" clarity and memorability
3. team_proof: Domain expertise, complementary skills, founder commitment evidence
4. market_size: TAM/SAM credibility, is this a venture-scale opportunity
5. differentiation: Why this team/approach will win vs alternatives or status quo
6. ask_clarity: How much, for what milestone, why that number, what it unlocks

For gaps: list specific things an investor would push back on.
For recommended_timeline: be honest. "3-6 months if X and Y are addressed" is better than "now".

IMPORTANT: Only score based on what's actually evidenced in the context. Do not assume strengths not in evidence.

Respond with valid JSON matching the schema exactly.

Team context:
${contextSummary}

Target round: ${state?.target_round ?? 'seed'}
Target amount: ${state?.target_amount ? `$${state.target_amount.toLocaleString()}` : 'not specified'}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 1500,
    messages: [{ role: 'user', content: 'Generate the fundraise readiness assessment.' }],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    return AssessmentSchema.parse(JSON.parse(jsonStr));
  } catch {
    // Fallback minimal assessment
    const fallback = { score: 0.5, rationale: 'Insufficient data for assessment.', gaps: ['More data needed'] };
    return {
      traction: fallback, narrative: fallback, team_proof: fallback,
      market_size: fallback, differentiation: fallback, ask_clarity: fallback,
      overall_summary: 'Assessment could not be fully generated — more context needed.',
      recommended_timeline: 'Discuss with your coach.',
    };
  }
}

// ------------------------------------------------------------
// Claude: generate investor targets + outreach + deck outline
// Only called when overall score >= 0.7
// ------------------------------------------------------------
async function generateMaterials(
  companyId: string,
  memory: FounderMemory,
  assessment: z.infer<typeof AssessmentSchema>,
  targetRound: string,
): Promise<void> {
  const contextSummary = buildContextSummary(memory);
  const assessmentSummary = Object.entries(assessment)
    .filter(([k]) => ['traction','narrative','team_proof','market_size','differentiation','ask_clarity'].includes(k))
    .map(([k, v]) => `${k}: ${(v as DimensionScore).score.toFixed(1)} — ${(v as DimensionScore).rationale}`)
    .join('\n');

  const systemPrompt = `You are generating fundraise materials for a Volta portfolio company ready to raise.

Generate: (1) investor targets, (2) cold outreach paragraph, (3) deck outline.

Rules:
- investor_targets: 20-30 names appropriate for this stage, sector, and geography (Atlantic Canada / Canadian tech).
  Include a mix of angels, micro-VCs, and seed funds. Include Canadian-focused investors.
  Be specific about why each investor is relevant — their actual thesis, not generic "they invest in SaaS".
  Include investors who have backed companies solving similar problems or in adjacent sectors.
  Prioritise investors with Atlantic Canada, Maritime, or Canadian portfolio companies.
- cold_outreach_paragraph: Reads like a founder wrote it, not a template. Traction hook in sentence 1.
  No buzzwords (disruptive, game-changing, revolutionary). Under 100 words.
- deck_outline: Only slides that matter for ${targetRound}. 10-12 slides max.
  Each slide: "[Title]: [One sentence — what this slide must prove to an investor]"

Respond with valid JSON matching the schema exactly.

Team context:
${contextSummary}

Readiness scores:
${assessmentSummary}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 2500,
    messages: [{ role: 'user', content: 'Generate the fundraise materials.' }],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    const materials = MaterialsSchema.parse(JSON.parse(jsonStr));
    await supabase
      .from('agent_fundraise_state')
      .update({
        investor_targets: materials.investor_targets,
        cold_outreach_paragraph: materials.cold_outreach_paragraph,
        deck_outline: materials.deck_outline,
      })
      .eq('company_id', companyId);
  } catch {
    console.error('Failed to generate/save fundraise materials');
  }
}

// ------------------------------------------------------------
// Helpers
// ------------------------------------------------------------

interface FundraiseState {
  is_active: boolean;
  activated_by?: string;
  target_round?: string;
  target_amount?: number;
  overall_score?: number;
  score_traction?: number;
  score_narrative?: number;
  score_team_proof?: number;
  score_market_size?: number;
  score_differentiation?: number;
  score_ask_clarity?: number;
  score_rationale?: Record<string, string>;
  investor_targets?: object[];
  cold_outreach_paragraph?: string;
  deck_outline?: string;
  coach_approved: boolean;
  last_assessed_at?: string;
}

async function getFundraiseState(companyId: string): Promise<FundraiseState | null> {
  const { data } = await supabase
    .from('agent_fundraise_state')
    .select('*')
    .eq('company_id', companyId)
    .single();

  return data as FundraiseState | null;
}

function calculateOverallScore(assessment: z.infer<typeof AssessmentSchema>): number {
  // Weighted: traction + narrative most important at seed
  const weights = {
    traction:        0.25,
    narrative:       0.20,
    team_proof:      0.20,
    market_size:     0.15,
    differentiation: 0.10,
    ask_clarity:     0.10,
  };

  return Object.entries(weights).reduce(
    (sum, [key, weight]) => sum + (assessment[key as keyof typeof weights] as DimensionScore).score * weight,
    0,
  );
}

function buildScoreCard(state: FundraiseState): string {
  const dims = [
    { label: 'Traction',         score: state.score_traction },
    { label: 'Narrative',        score: state.score_narrative },
    { label: 'Team proof',       score: state.score_team_proof },
    { label: 'Market size',      score: state.score_market_size },
    { label: 'Differentiation',  score: state.score_differentiation },
    { label: 'Ask clarity',      score: state.score_ask_clarity },
  ];

  const bar = (score: number | undefined): string => {
    const filled = Math.round((score ?? 0) * 10);
    return `${'█'.repeat(filled)}${'░'.repeat(10 - filled)} ${((score ?? 0) * 10).toFixed(0)}/10`;
  };

  const lines = dims.map((d) => `  ${d.label.padEnd(16)} ${bar(d.score)}`);
  const overall = state.overall_score ?? 0;
  lines.push('');
  lines.push(`  ${'OVERALL'.padEnd(16)} ${bar(overall)}`);

  return lines.join('\n');
}

function buildPreActivationResponse(memory: FounderMemory): string {
  const gate = memory.teamContext.currentGate;
  const isEarly = ['value_baseline', 'first_paying_customer'].includes(gate);

  if (isEarly) {
    return (
      `Fundraising conversations are premature at gate "${gate.replace(/_/g, ' ')}". ` +
      `The most important thing you can do for a future raise right now is build traction — ` +
      `investors fund trajectories, not ideas.\n\n` +
      `Here's what makes a seed round possible in this market: ` +
      `consistent MoM growth (20%+) sustained for 3-6 months, ` +
      `a clear ICP and distribution channel, and a narrative that explains ` +
      `why you specifically will win this market.\n\n` +
      `Your coach can activate the fundraise readiness tracker when the time is right.`
    );
  }

  return (
    `Your coach hasn't activated the fundraise track yet. ` +
    `When they do, I'll assess your readiness across 6 dimensions and ` +
    `generate an investor target list, outreach paragraph, and deck outline.\n\n` +
    `What specific fundraise question can I help with in the meantime?`
  );
}
