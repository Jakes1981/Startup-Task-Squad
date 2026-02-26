// ============================================================
// Customer Signal Processor
//
// Maps raw customer interactions to the team's active hypotheses.
// Extracts a verbatim quote, scores hypothesis impacts, and
// recommends a follow-up question for the next 3 customer calls.
//
// NEVER tells the founder whether to pivot — it maps evidence,
// the coach interprets what it means strategically.
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { supabase } from '../../lib/supabase.js';
import { getFounderMemory, buildContextSummary } from '../context/founder-memory.js';
import { getActiveHypotheses, applyEvidenceFromSignal, formatHypothesesForPrompt } from '../context/hypothesis-manager.js';
import { enqueueEscalation } from '../routing/escalation-rules.js';
import type {
  AgentRequest,
  AgentResponse,
  HypothesisImpact,
  SignalSourceType,
  FounderMemory,
  Hypothesis,
} from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// Zod schema for Claude's structured output
// ------------------------------------------------------------
const SignalAnalysisSchema = z.object({
  verbatim_quote: z.string().describe('The single most revealing direct quote from the interaction'),
  hypothesis_impacts: z.array(
    z.object({
      hypothesis_ref: z.string(),
      direction: z.enum(['supports', 'contradicts', 'neutral']),
      confidence: z.number().min(0).max(1),
      reasoning: z.string().describe('One sentence explaining why'),
    })
  ),
  follow_up_question: z.string().describe(
    'The single best question to ask the next 3 customers to test whether this signal is a pattern'
  ),
  key_themes: z.array(z.string()).describe('2-4 short theme tags (e.g. "pricing friction", "onboarding confusion")'),
  escalation_warranted: z.boolean().describe(
    'True only if this signal is a strong pivot indicator (contradicts a core hypothesis 3+ times across sessions)'
  ),
});

type SignalAnalysis = z.infer<typeof SignalAnalysisSchema>;

// ------------------------------------------------------------
// Main entry point
// ------------------------------------------------------------
export async function processCustomerSignal(
  request: AgentRequest,
  sourceType: SignalSourceType = 'call_notes'
): Promise<AgentResponse> {
  const memory = await getFounderMemory(request.companyId);
  const hypotheses = await getActiveHypotheses(request.companyId);

  const analysis = await analyseSignal(request.input, hypotheses, memory);

  // Persist the signal
  const signalId = await saveSignal(request, sourceType, analysis, memory);

  // Update hypothesis evidence counters
  const impacts: HypothesisImpact[] = analysis.hypothesis_impacts.map((i) => ({
    hypothesisRef: i.hypothesis_ref,
    direction: i.direction,
    confidence: i.confidence,
  }));
  await applyEvidenceFromSignal(request.companyId, impacts);

  // Check if this tips any hypothesis over the contradiction threshold → escalate
  const refreshedHypotheses = await getActiveHypotheses(request.companyId);
  await checkForContradictionEscalation(request.companyId, refreshedHypotheses, memory);

  // Build the formatted response for the founder
  const output = formatSignalResponse(analysis, hypotheses);

  return { output };
}

// ------------------------------------------------------------
// Call Claude to analyse the signal
// ------------------------------------------------------------
async function analyseSignal(
  rawContent: string,
  hypotheses: Hypothesis[],
  memory: FounderMemory
): Promise<SignalAnalysis> {
  const contextSummary = buildContextSummary(memory);
  const hypothesesText = formatHypothesesForPrompt(hypotheses);

  const systemPrompt = `You are the Customer Signal Processor for a Volta portfolio startup.

Your job: Map what a customer said to the team's active hypotheses. Be precise — only claim a signal supports or contradicts a hypothesis if there's a direct connection. Weak/indirect signals should be marked neutral.

IMPORTANT RULES:
- Never tell the founder whether to pivot. Map evidence only.
- Extract ONE verbatim quote — the most revealing thing said.
- The follow-up question must be specific enough that 3 different people could ask it consistently.
- Confidence scores: 0.9+ = direct, explicit evidence | 0.6-0.8 = clear implication | below 0.6 = mark as neutral
- escalation_warranted = true only if this is a strong, direct contradiction of a core hypothesis (not just ambiguous feedback)

Respond with valid JSON matching the exact schema provided.

Team context:
${contextSummary}

Active hypotheses:
${hypothesesText}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 1024,
    messages: [
      {
        role: 'user',
        content: `Customer interaction to analyse:\n\n${rawContent}`,
      },
    ],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';

  // Extract JSON from the response (handle markdown code fences)
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    const parsed = JSON.parse(jsonStr);
    return SignalAnalysisSchema.parse(parsed);
  } catch {
    // Fallback: return a minimal valid analysis rather than crashing
    return {
      verbatim_quote: rawContent.substring(0, 200),
      hypothesis_impacts: hypotheses.map((h) => ({
        hypothesis_ref: h.hypothesisRef,
        direction: 'neutral' as const,
        confidence: 0.5,
        reasoning: 'Could not parse structured analysis',
      })),
      follow_up_question: 'Can you tell me more about how you currently handle this problem today?',
      key_themes: ['unclassified'],
      escalation_warranted: false,
    };
  }
}

// ------------------------------------------------------------
// Persist the signal to the database
// ------------------------------------------------------------
async function saveSignal(
  request: AgentRequest,
  sourceType: SignalSourceType,
  analysis: SignalAnalysis,
  memory: FounderMemory
): Promise<string> {
  const { data, error } = await supabase
    .from('agent_customer_signals')
    .insert({
      company_id: request.companyId,
      sprint_number: memory.teamContext.activeSprintNumber,
      source_type: sourceType,
      raw_content: request.input,
      verbatim_quote: analysis.verbatim_quote,
      hypothesis_impacts: analysis.hypothesis_impacts.map((i) => ({
        hypothesis_ref: i.hypothesis_ref,
        direction: i.direction,
        confidence: i.confidence,
      })),
      follow_up_question: analysis.follow_up_question,
      escalation_flag: analysis.escalation_warranted,
      processed_at: new Date().toISOString(),
    })
    .select('id')
    .single();

  if (error) throw new Error(`Failed to save signal: ${error.message}`);
  return data.id as string;
}

// ------------------------------------------------------------
// Check if any hypothesis has hit the contradiction escalation
// threshold this sprint (3+ contradictions > supporting signals)
// and queue for coach if so.
// ------------------------------------------------------------
async function checkForContradictionEscalation(
  companyId: string,
  hypotheses: Hypothesis[],
  memory: FounderMemory
): Promise<void> {
  for (const h of hypotheses) {
    // Count contradictions in THIS sprint only
    const { count } = await supabase
      .from('agent_customer_signals')
      .select('*', { count: 'exact', head: true })
      .eq('company_id', companyId)
      .eq('sprint_number', memory.teamContext.activeSprintNumber)
      .contains('hypothesis_impacts', [
        { hypothesis_ref: h.hypothesisRef, direction: 'contradicts' },
      ]);

    if ((count ?? 0) >= 3) {
      // Only escalate once per sprint per hypothesis
      const { data: existing } = await supabase
        .from('agent_escalation_queue')
        .select('id')
        .eq('company_id', companyId)
        .eq('trigger_type', 'signal_contradiction')
        .contains('context_data', { hypothesisRef: h.hypothesisRef })
        .gte(
          'created_at',
          memory.teamContext.sprintStartedAt ?? new Date(0).toISOString()
        )
        .limit(1);

      if (!existing || existing.length === 0) {
        await enqueueEscalation(
          companyId,
          'queue',
          'signal_contradiction',
          `${memory.company.name}: Hypothesis ${h.hypothesisRef} ("${h.statement.substring(0, 80)}...") contradicted ${count} times this sprint.`,
          {
            hypothesisRef: h.hypothesisRef,
            hypothesisStatement: h.statement,
            count,
            sprintNumber: memory.teamContext.activeSprintNumber,
          }
        );
      }
    }
  }
}

// ------------------------------------------------------------
// Format the output for the founder
// Structured, scannable — not a wall of text
// ------------------------------------------------------------
function formatSignalResponse(
  analysis: SignalAnalysis,
  hypotheses: Hypothesis[]
): string {
  const lines: string[] = [];

  // Key quote
  lines.push(`**Key quote:**\n"${analysis.verbatim_quote}"`);
  lines.push('');

  // Hypothesis impacts (only non-neutral)
  const relevant = analysis.hypothesis_impacts.filter((i) => i.direction !== 'neutral');
  if (relevant.length > 0) {
    lines.push('**Hypothesis impact:**');
    for (const impact of relevant) {
      const hyp = hypotheses.find((h) => h.hypothesisRef === impact.hypothesis_ref);
      const label = hyp ? `${impact.hypothesis_ref}: "${hyp.statement.substring(0, 60)}..."` : impact.hypothesis_ref;
      const arrow = impact.direction === 'supports' ? '↑ supports' : '↓ contradicts';
      lines.push(`  ${arrow} ${label} (confidence: ${Math.round(impact.confidence * 100)}%)`);
      lines.push(`  → ${impact.reasoning}`);
    }
  } else {
    lines.push('**Hypothesis impact:** Neutral — no direct connection to active hypotheses.');
  }
  lines.push('');

  // Themes
  if (analysis.key_themes.length > 0) {
    lines.push(`**Themes:** ${analysis.key_themes.join(' · ')}`);
    lines.push('');
  }

  // Follow-up question
  lines.push(`**Ask this in your next 3 customer conversations:**`);
  lines.push(`"${analysis.follow_up_question}"`);

  // Escalation note (shown to founder, not alarming)
  if (analysis.escalation_warranted) {
    lines.push('');
    lines.push(
      `*This signal has been flagged for your coach — they'll review it at your next session.*`
    );
  }

  return lines.join('\n');
}

// ------------------------------------------------------------
// Helper: retrieve signal history for a company/sprint (for sprint prep)
// ------------------------------------------------------------
export async function getSignalSummaryForSprint(
  companyId: string,
  sprintNumber: number
): Promise<{
  totalSignals: number;
  byHypothesis: Array<{ ref: string; supports: number; contradicts: number }>;
  keyQuotes: string[];
  pendingFollowUps: string[];
}> {
  const { data: signals } = await supabase
    .from('agent_customer_signals')
    .select('hypothesis_impacts, verbatim_quote, follow_up_question')
    .eq('company_id', companyId)
    .eq('sprint_number', sprintNumber);

  if (!signals || signals.length === 0) {
    return { totalSignals: 0, byHypothesis: [], keyQuotes: [], pendingFollowUps: [] };
  }

  // Aggregate by hypothesis
  const byRef = new Map<string, { supports: number; contradicts: number }>();
  for (const signal of signals) {
    const impacts = (signal.hypothesis_impacts ?? []) as HypothesisImpact[];
    for (const impact of impacts) {
      if (!byRef.has(impact.hypothesisRef)) {
        byRef.set(impact.hypothesisRef, { supports: 0, contradicts: 0 });
      }
      const entry = byRef.get(impact.hypothesisRef)!;
      if (impact.direction === 'supports') entry.supports++;
      if (impact.direction === 'contradicts') entry.contradicts++;
    }
  }

  return {
    totalSignals: signals.length,
    byHypothesis: Array.from(byRef.entries()).map(([ref, counts]) => ({
      ref,
      ...counts,
    })),
    keyQuotes: signals
      .filter((s) => s.verbatim_quote)
      .slice(0, 5)
      .map((s) => s.verbatim_quote as string),
    pendingFollowUps: signals
      .filter((s) => s.follow_up_question)
      .slice(0, 3)
      .map((s) => s.follow_up_question as string),
  };
}
