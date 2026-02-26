// ============================================================
// Blocker Resolver — The 11pm Agent
//
// When a founder is stuck, this agent provides ONE specific path
// to unblocking — not a menu of options. Fast, practical, direct.
//
// Designed to operate fully autonomously. The only time it
// escalates is when the same blocker category appears 3+ times
// in a sprint (detected by the periodic checker in escalation-rules.ts).
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { supabase } from '../../lib/supabase.js';
import { getFounderMemory, buildContextSummary } from '../context/founder-memory.js';
import { routeFounderInput, enqueueEscalation } from '../routing/escalation-rules.js';
import type {
  AgentRequest,
  AgentResponse,
  BlockerCategory,
  FounderMemory,
} from '../../types/index.js';

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// Main entry point
// ------------------------------------------------------------
export async function resolveBlocker(request: AgentRequest): Promise<AgentResponse> {
  const memory = await getFounderMemory(request.companyId);

  // Run the router first — check for hard stops and immediate escalations
  const route = routeFounderInput(request.input, memory);

  if (route.action === 'hard_stop') {
    return { output: route.message };
  }

  if (route.action === 'escalate_immediate') {
    await enqueueEscalation(
      request.companyId,
      'immediate',
      route.trigger,
      route.summary,
      { founderInput: request.input }
    );
    return {
      output: buildEscalationResponse(memory, route.summary),
    };
  }

  // Build the blocking resolution via Claude
  const resolution = await generateResolution(request.input, memory);

  // Classify the blocker category
  const category = classifyBlocker(request.input);

  // Log the blocker
  await logBlocker(request.companyId, memory, category, request.input, resolution);

  return {
    output: resolution,
    newBlockerLog: {
      companyId: request.companyId,
      sprintNumber: memory.teamContext.activeSprintNumber,
      category,
      description: request.input,
      resolution,
      resolved: false,
      escalated: false,
    },
  };
}

// ------------------------------------------------------------
// Generate the resolution using Claude
// ------------------------------------------------------------
async function generateResolution(
  blockerDescription: string,
  memory: FounderMemory
): Promise<string> {
  const contextSummary = buildContextSummary(memory);

  const systemPrompt = `You are the Blocker Resolver for a Volta portfolio startup at gate: ${memory.teamContext.currentGate.replace(/_/g, ' ')}.

Your job: Give ONE specific, actionable path to unblock this founder. Not a list of options. One path.

Rules:
- Be direct and specific. "Try X" is not enough. Give "Do X by doing Y using Z".
- Include a time estimate ("this will take about 20 minutes").
- If you genuinely can't resolve this, say exactly who to bring in and what to ask them.
- Keep your response under 200 words.
- Do NOT recommend paid tools or services that cost money without flagging the cost.
- Do NOT recommend scaling decisions (infrastructure, team hires, architecture for scale) — they're pre-PMF.
- Reference their sprint goals only if directly relevant.

Current team context:
${contextSummary}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 400,
    messages: [
      {
        role: 'user',
        content: blockerDescription,
      },
    ],
    system: systemPrompt,
  });

  const content = message.content[0];
  if (content.type !== 'text') throw new Error('Unexpected response type from Claude');

  return content.text;
}

// ------------------------------------------------------------
// Classify the blocker into a category for pattern detection
// ------------------------------------------------------------
function classifyBlocker(input: string): BlockerCategory {
  const lower = input.toLowerCase();

  if (/\b(error|bug|code|build|deploy|api|database|crash|exception|type|typescript|javascript|python|sql)\b/.test(lower)) {
    return 'technical';
  }
  if (/\b(customer|prospect|lead|close|deal|proposal|objection|pricing|contract)\b/.test(lower)) {
    return 'sales';
  }
  if (/\b(find customers|reach|channel|marketing|outreach|email|linkedin|content)\b/.test(lower)) {
    return 'distribution';
  }
  if (/\b(feature|product|build this|ship|scope|prioriti|what to build|roadmap)\b/.test(lower)) {
    return 'product_decision';
  }
  if (/\b(investor|pitch|deck|raise|funding|term sheet|due diligence)\b/.test(lower)) {
    return 'fundraise';
  }
  if (/\b(admin|finance|accounting|tax|banking|incorporation|legal structure)\b/.test(lower)) {
    return 'operations';
  }

  return 'other';
}

// ------------------------------------------------------------
// Log the blocker and check if escalation threshold is hit
// ------------------------------------------------------------
async function logBlocker(
  companyId: string,
  memory: FounderMemory,
  category: BlockerCategory,
  description: string,
  resolution: string
): Promise<void> {
  const { error } = await supabase.from('agent_blockers').insert({
    company_id: companyId,
    sprint_number: memory.teamContext.activeSprintNumber,
    category,
    description,
    resolution,
    resolved: false,
    escalated: false,
  });

  if (error) {
    console.error('Failed to log blocker:', error.message);
    return;
  }

  // Check if this category has now hit the escalation threshold
  const threshold = parseInt(process.env.BLOCKER_ESCALATION_THRESHOLD ?? '3', 10);

  const { count } = await supabase
    .from('agent_blockers')
    .select('*', { count: 'exact', head: true })
    .eq('company_id', companyId)
    .eq('sprint_number', memory.teamContext.activeSprintNumber)
    .eq('category', category);

  if ((count ?? 0) >= threshold) {
    // Check if already escalated this sprint for this category
    const { data: existing } = await supabase
      .from('agent_escalation_queue')
      .select('id')
      .eq('company_id', companyId)
      .eq('trigger_type', 'repeated_blocker')
      .gte('created_at', memory.teamContext.sprintStartedAt ?? new Date(0).toISOString())
      .contains('context_data', { category })
      .limit(1);

    if (!existing || existing.length === 0) {
      await enqueueEscalation(
        companyId,
        'queue',
        'repeated_blocker',
        `${memory.company.name} has hit the "${category}" blocker ${count} times this sprint.`,
        { category, count, sprintNumber: memory.teamContext.activeSprintNumber }
      );
    }
  }
}

// ------------------------------------------------------------
// Build the response when an immediate escalation fires
// The founder still gets a useful next action while they wait
// ------------------------------------------------------------
function buildEscalationResponse(memory: FounderMemory, _escalationSummary: string): string {
  return (
    `I've flagged this for your coach — they'll reach out as soon as possible.\n\n` +
    `While you wait: what's the specific outcome you're trying to reach in the next 24 hours? ` +
    `Tell me that, and I'll help you identify the actions you can take right now that ` +
    `won't be wasted motion regardless of how your conversation with your coach goes.`
  );
}

// ------------------------------------------------------------
// Mark a blocker as resolved (called when founder confirms)
// ------------------------------------------------------------
export async function markBlockerResolved(
  blockerId: string,
  timeToResolveMins?: number
): Promise<void> {
  const { error } = await supabase
    .from('agent_blockers')
    .update({
      resolved: true,
      time_to_resolve_mins: timeToResolveMins,
    })
    .eq('id', blockerId);

  if (error) throw new Error(`Failed to mark blocker resolved: ${error.message}`);
}
