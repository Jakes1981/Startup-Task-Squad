// ============================================================
// Build Advisor
//
// Answers technical and product implementation questions with
// a strong pre-PMF bias: ship faster, build less, scope tightly.
//
// Two modes:
//   1. Technical question  → direct answer with implementation specifics
//   2. Feature/product ask → "ship now / defer / never build" assessment
//                            plus sprint-scope enforcement
//
// Hard limits:
//   - No scaling architecture before PMF
//   - Not a code reviewer (answers questions, doesn't audit codebases)
//   - Flags out-of-sprint-scope ideas to keep focus
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { getFounderMemory, buildContextSummary } from '../context/founder-memory.js';
import { checkSprintScope } from '../../sprint/sprint-context.js';
import { GATE_ORDER } from '../../types/index.js';
import type { AgentRequest, AgentResponse, FounderMemory } from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// Decision schema for product/feature questions
// ------------------------------------------------------------
const BuildDecisionSchema = z.object({
  verdict: z.enum(['ship_now', 'defer', 'never_build']),
  verdict_rationale: z.string().describe('One sentence: why this verdict'),
  technical_answer: z.string().describe(
    'For technical questions: specific implementation path. ' +
    'For product questions: what "ship now" means in practice (MVP scope).'
  ),
  time_estimate: z.string().describe('e.g. "2-3 hours" or "half a day"'),
  sprint_scope_status: z.enum(['in_scope','out_of_scope','no_goals_set']),
  scaling_warning: z.boolean().describe(
    'True if the question involves premature scaling concerns'
  ),
  defer_until: z.string().optional().describe(
    'If verdict is defer: what milestone or gate makes this worth revisiting'
  ),
});

type BuildDecision = z.infer<typeof BuildDecisionSchema>;

// ------------------------------------------------------------
// Detect if this is a feature/product question or technical impl
// ------------------------------------------------------------
function classifyInput(input: string): 'feature' | 'technical' {
  const featurePatterns = [
    /should (i|we) (build|add|include|create|implement)/i,
    /\b(feature|roadmap|prioriti|what to build|scope|mvp|nice to have|must have)\b/i,
    /worth (building|adding|doing)/i,
    /do (i|we) need/i,
  ];
  return featurePatterns.some((p) => p.test(input)) ? 'feature' : 'technical';
}

// ------------------------------------------------------------
// Check for premature scaling questions
// ------------------------------------------------------------
function isScalingQuestion(input: string): boolean {
  return /\b(scale|million users|kubernetes|microservice|distributed|cache layer|cdn|load balanc|high availab|multi.region|sharding|replica)\b/i.test(input);
}

// ------------------------------------------------------------
// Main entry point
// ------------------------------------------------------------
export async function adviseBuild(request: AgentRequest): Promise<AgentResponse> {
  const memory = await getFounderMemory(request.companyId);

  // Scaling question — intercept early with a direct response
  if (isScalingQuestion(request.input)) {
    const gate = memory.teamContext.currentGate;
    const atScaleGate = ['10x_paying_customers', '1m_arr', '10m_arr'].includes(gate);
    if (!atScaleGate) {
      return {
        output:
          `This question is about scaling infrastructure, and you're at gate "${gate.replace(/_/g, ' ')}". ` +
          `Scaling decisions are premature until you have consistent paying customers.\n\n` +
          `What are you actually trying to accomplish right now? Tell me the specific problem ` +
          `you hit (slow query, 502 errors, etc.) and I'll give you the simplest fix that ` +
          `gets you past it without over-engineering.`,
      };
    }
  }

  const inputType = classifyInput(request.input);

  const decision = await generateBuildDecision(request.input, inputType, memory);

  // Check sprint scope for product/feature questions
  const scopeWarning =
    inputType === 'feature' ? checkSprintScope(memory.activeSprint, 'product') : null;

  return { output: formatBuildOutput(decision, inputType, scopeWarning, memory) };
}

// ------------------------------------------------------------
// Generate the build decision via Claude
// ------------------------------------------------------------
async function generateBuildDecision(
  input: string,
  inputType: 'feature' | 'technical',
  memory: FounderMemory,
): Promise<BuildDecision> {
  const contextSummary = buildContextSummary(memory);
  const gate = memory.teamContext.currentGate;
  const gateIndex = GATE_ORDER.indexOf(gate);
  const isPrePMF = gateIndex < GATE_ORDER.indexOf('10x_paying_customers');

  const systemPrompt = `You are the Build Advisor for a Volta portfolio startup.
Current gate: ${gate.replace(/_/g, ' ')} ${isPrePMF ? '(PRE-PMF)' : '(PMF VALIDATED)'}.

${inputType === 'technical'
  ? `MODE: Technical implementation question.
Give a specific, direct answer. Not a list of options — one recommended implementation path.
Include the specific steps, tools, or code pattern to use.`
  : `MODE: Product/feature decision.
Apply the "ship now / defer / never build" framework:
- ship_now: This directly serves paying customers or validates a current hypothesis. Scope it to MVP.
- defer: This is useful but not now — flag what milestone makes it worth revisiting.
- never_build: This is a distraction, over-engineering, or solving a problem they don't have yet.`}

HARD RULES:
${isPrePMF
  ? `- PRE-PMF: Reject any architecture for scale, any feature that doesn't serve current paying customers, any tooling that adds complexity without clear PMF benefit.
- When in doubt, ship_now with the smallest possible scope.`
  : `- PMF validated: More latitude to build, but still flag scope creep.`}
- Never recommend a full codebase review — answer the specific question asked.
- time_estimate must be honest. If something will "take an afternoon" say so.
- If this is a technical question with a clear right answer, give it directly without hedging.

Team context:
${contextSummary}

Respond with valid JSON matching the schema exactly.`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 800,
    messages: [{ role: 'user', content: input }],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    return BuildDecisionSchema.parse(JSON.parse(jsonStr));
  } catch {
    // If JSON parse fails, Claude gave a freeform answer — wrap it
    return {
      verdict: 'ship_now',
      verdict_rationale: 'See answer below.',
      technical_answer: text,
      time_estimate: 'varies',
      sprint_scope_status: 'no_goals_set',
      scaling_warning: false,
    };
  }
}

// ------------------------------------------------------------
// Format the output
// ------------------------------------------------------------
function formatBuildOutput(
  decision: BuildDecision,
  inputType: 'feature' | 'technical',
  scopeWarning: string | null,
  memory: FounderMemory,
): string {
  const lines: string[] = [];

  // Verdict badge (only for feature questions)
  if (inputType === 'feature') {
    const verdictDisplay: Record<BuildDecision['verdict'], string> = {
      ship_now: '✅ SHIP NOW',
      defer:    '⏸  DEFER',
      never_build: '🚫 NEVER BUILD',
    };
    lines.push(`**${verdictDisplay[decision.verdict]}** — ${decision.verdict_rationale}`);
    lines.push('');
  }

  // Scaling warning
  if (decision.scaling_warning) {
    lines.push(
      `> ⚠ This touches scaling concerns. At gate "${memory.teamContext.currentGate.replace(/_/g, ' ')}", ` +
      `optimize for learning speed, not scale. Answer below assumes you don't need to handle this at scale yet.`,
    );
    lines.push('');
  }

  // Main answer
  lines.push(decision.technical_answer);
  lines.push('');

  // Time estimate
  lines.push(`**Estimated time:** ${decision.time_estimate}`);

  // Defer note
  if (decision.verdict === 'defer' && decision.defer_until) {
    lines.push('');
    lines.push(`**Revisit when:** ${decision.defer_until}`);
  }

  // Sprint scope warning
  if (scopeWarning && decision.sprint_scope_status === 'out_of_scope') {
    lines.push('');
    lines.push(`> ${scopeWarning}`);
  }

  return lines.join('\n');
}
