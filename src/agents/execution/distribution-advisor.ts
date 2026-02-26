// ============================================================
// Distribution Advisor
//
// Generates ranked, specific channel experiments with 7-day
// test protocols. Not generic advice — every experiment has a
// message angle, format, quantity target, signal threshold,
// and draft copy ready to send (founder sends, never auto).
//
// Triggered by:
//   1. Founder asks a distribution question
//   2. Auto: day 21 with no customer conversations logged
//
// Pre-PMF constraints enforced:
//   - No paid acquisition recommendations
//   - No more than 1 channel to scale (focus > breadth)
//   - Coach-set sprint direction respected at all times
// ============================================================

import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { supabase } from '../../lib/supabase.js';
import { getFounderMemory, buildContextSummary } from '../context/founder-memory.js';
import { getActiveHypotheses, formatHypothesesForPrompt } from '../context/hypothesis-manager.js';
import { checkSprintScope } from '../../sprint/sprint-context.js';
import type { AgentRequest, AgentResponse, FounderMemory } from '../../types/index.js';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MODEL = process.env.AGENT_MODEL ?? 'claude-sonnet-4-6';

// ------------------------------------------------------------
// Channel types
// ------------------------------------------------------------
export type DistributionChannel =
  | 'linkedin_outreach'
  | 'cold_email'
  | 'content_marketing'
  | 'community'
  | 'partnerships'
  | 'warm_intros'
  | 'events'
  | 'product_led'
  | 'referral'
  | 'inbound_seo'
  | 'other';

// ------------------------------------------------------------
// Zod schema for Claude's experiment output
// ------------------------------------------------------------
const ExperimentSchema = z.object({
  channel: z.enum([
    'linkedin_outreach','cold_email','content_marketing','community',
    'partnerships','warm_intros','events','product_led','referral',
    'inbound_seo','other',
  ]),
  channel_label: z.string().optional(),
  rank: z.number().int().min(1).max(3),
  rationale: z.string().describe('Why this channel for this team right now — 2 sentences max'),
  message_angle: z.string().describe('The specific hook or angle being tested'),
  format: z.string().describe('Exactly how to execute: e.g. "LinkedIn DM, 3 sentences, no pitch in first message"'),
  quantity_target: z.number().int().describe('How many outreach attempts / pieces of content in 7 days'),
  signal_threshold: z.string().describe('What a "signal" looks like vs noise — specific and binary'),
  draft_copy: z.string().describe('Ready-to-use draft the founder can send or post with minimal editing'),
  time_investment_hrs: z.number().describe('Estimated hours to run the full 7-day experiment'),
});

const ExperimentsResponseSchema = z.object({
  experiments: z.array(ExperimentSchema).length(3),
  icp_assumptions: z.string().describe(
    'What ICP assumptions underlie these recommendations — flag if thin'
  ),
  sprint_scope_note: z.string().optional().describe(
    'Note if the recommended channels require sprint scope clarification with coach'
  ),
});

type ExperimentsResponse = z.infer<typeof ExperimentsResponseSchema>;

// ------------------------------------------------------------
// Main entry point
// ------------------------------------------------------------
export async function adviseDistribution(request: AgentRequest): Promise<AgentResponse> {
  const memory = await getFounderMemory(request.companyId);
  const hypotheses = await getActiveHypotheses(request.companyId);
  const priorExperiments = await getPriorExperiments(request.companyId);

  // Check if question is in sprint scope
  const scopeWarning = checkSprintScope(memory.activeSprint, 'distribution');

  const experimentsResponse = await generateExperiments(
    request.input,
    memory,
    hypotheses,
    priorExperiments,
  );

  // Save all 3 experiments as 'proposed'
  await saveExperiments(request.companyId, memory.teamContext.activeSprintNumber, experimentsResponse);

  const output = formatExperimentsOutput(experimentsResponse, scopeWarning, memory);

  return { output };
}

// ------------------------------------------------------------
// Auto-trigger: called by scheduler when 21 days with no
// customer conversations logged
// ------------------------------------------------------------
export async function triggerInactivityAdvisory(companyId: string): Promise<void> {
  const inactivityDays = parseInt(process.env.DISTRIBUTION_INACTIVITY_DAYS ?? '21', 10);
  await adviseDistribution({
    companyId,
    requestingUser: { email: 'system@voltaeffect.com', role: 'senior_leadership' },
    input: `It has been ${inactivityDays} days since the last logged customer conversation. Generate the 3 highest-priority distribution experiments to get back in front of customers this week.`,
    triggerType: 'system_auto',
  });
}

// ------------------------------------------------------------
// Generate experiments via Claude
// ------------------------------------------------------------
async function generateExperiments(
  founderQuestion: string,
  memory: FounderMemory,
  hypotheses: ReturnType<typeof getActiveHypotheses> extends Promise<infer T> ? T : never,
  priorExperiments: ExperimentRecord[],
): Promise<ExperimentsResponse> {
  const contextSummary = buildContextSummary(memory);
  const hypothesesText = formatHypothesesForPrompt(await hypotheses);

  const priorText =
    priorExperiments.length > 0
      ? priorExperiments
          .map(
            (e) =>
              `- ${e.channel} (${e.status}): "${e.message_angle}"` +
              (e.signal_achieved != null ? ` → signal: ${e.signal_achieved ? 'YES' : 'NO'}` : '')
          )
          .join('\n')
      : 'None yet — first distribution experiments for this team.';

  const gate = memory.teamContext.currentGate;
  const isPrePMF = !['10x_paying_customers', '1m_arr', '10m_arr'].includes(gate);

  const systemPrompt = `You are the Distribution Advisor for a Volta portfolio startup.

Your job: Generate exactly 3 ranked distribution channel experiments with specific 7-day test protocols.

HARD RULES:
${isPrePMF
  ? `- This team is PRE-PMF (gate: ${gate}). NO paid acquisition (ads, sponsored posts, paid placements). Zero exceptions.`
  : `- This team has PMF signals. Paid acquisition is allowed but must come with a clear CAC target and test budget.`}
- Each experiment must have draft copy ready to send or post with minimal editing.
- "Try LinkedIn" is not an experiment. "Send 15 connection requests to [specific job title] at [specific company size/type] with this opening line: [draft]" is an experiment.
- signal_threshold must be binary: "3+ replies that ask for a meeting" not "some positive responses".
- Never recommend automating sends. The founder sends manually.
- Never recommend more than one channel to scale simultaneously — rank them clearly.
- Do not recommend channels already showing no-signal results (see prior experiments).
- Rank 1 = highest expected signal with lowest effort for this team RIGHT NOW.

Respond with valid JSON matching the schema exactly.

Team context:
${contextSummary}

Active hypotheses (ICP + problem context):
${hypothesesText}

Prior experiments already tried:
${priorText}`;

  const message = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 2000,
    messages: [
      {
        role: 'user',
        content: founderQuestion || 'Generate the 3 best distribution experiments for my current situation.',
      },
    ],
    system: systemPrompt,
  });

  const text = message.content[0].type === 'text' ? message.content[0].text : '';
  const jsonMatch = text.match(/```(?:json)?\s*([\s\S]+?)```/) ?? [null, text];
  const jsonStr = jsonMatch[1]?.trim() ?? text.trim();

  try {
    return ExperimentsResponseSchema.parse(JSON.parse(jsonStr));
  } catch {
    // Return a safe fallback
    return {
      experiments: [
        {
          channel: 'warm_intros',
          rank: 1,
          rationale: 'Warm intros have the highest conversion rate at this stage and require no budget.',
          message_angle: 'Ask 10 people you know for an introduction to someone who might have this problem.',
          format: 'Personal message to 10 contacts asking for 1 intro each',
          quantity_target: 10,
          signal_threshold: '3+ intros that result in a 20-minute call',
          draft_copy: 'Hey [Name], I\'m working on [problem] for [ICP]. Do you know anyone who might be dealing with this? Would love a quick intro if so — happy to make it easy with a blurb you can forward.',
          time_investment_hrs: 2,
        },
        {
          channel: 'community',
          rank: 2,
          rationale: 'Online communities where your ICP hangs out are free and provide fast feedback.',
          message_angle: 'Share a genuine insight about the problem (not your product) and start conversations.',
          format: 'Post in 3 relevant communities/forums, respond to every comment',
          quantity_target: 3,
          signal_threshold: '5+ direct replies engaging with the problem you described',
          draft_copy: '[Insight about the problem your ICP faces, no product mention, ends with a question to prompt responses]',
          time_investment_hrs: 3,
        },
        {
          channel: 'linkedin_outreach',
          rank: 3,
          rationale: 'Direct outreach to exact-match ICP with a specific opening question.',
          message_angle: 'Ask about the problem, not about your product.',
          format: 'LinkedIn connection request + message to 20 exact-match ICP profiles',
          quantity_target: 20,
          signal_threshold: '4+ replies that share a specific pain point or ask for more info',
          draft_copy: 'Hi [Name], I\'m researching [problem area] — specifically how [job title]s at companies like [company type] deal with [specific pain]. Would you be open to a 15-min call to share your experience? No pitch, just research.',
          time_investment_hrs: 3,
        },
      ],
      icp_assumptions: 'ICP not yet fully defined in hypotheses — these experiments will help sharpen it.',
    };
  }
}

// ------------------------------------------------------------
// Save experiments to the DB
// ------------------------------------------------------------
interface ExperimentRecord {
  channel: string;
  message_angle: string;
  status: string;
  signal_achieved: boolean | null;
}

async function saveExperiments(
  companyId: string,
  sprintNumber: number,
  response: ExperimentsResponse,
): Promise<void> {
  const rows = response.experiments.map((e) => ({
    company_id: companyId,
    sprint_number: sprintNumber,
    channel: e.channel,
    channel_label: e.channel_label,
    message_angle: e.message_angle,
    format: e.format,
    quantity_target: e.quantity_target,
    signal_threshold: e.signal_threshold,
    draft_copy: e.draft_copy,
    status: 'proposed',
  }));

  const { error } = await supabase.from('agent_distribution_experiments').insert(rows);
  if (error) console.error('Failed to save distribution experiments:', error.message);
}

async function getPriorExperiments(companyId: string): Promise<ExperimentRecord[]> {
  const { data } = await supabase
    .from('agent_distribution_experiments')
    .select('channel, message_angle, status, signal_achieved')
    .eq('company_id', companyId)
    .order('created_at', { ascending: false })
    .limit(15);

  return (data ?? []) as ExperimentRecord[];
}

// ------------------------------------------------------------
// Mark an experiment as active (founder starts running it)
// ------------------------------------------------------------
export async function activateExperiment(experimentId: string): Promise<void> {
  const { error } = await supabase
    .from('agent_distribution_experiments')
    .update({ status: 'active', started_at: new Date().toISOString() })
    .eq('id', experimentId);

  if (error) throw new Error(`Failed to activate experiment: ${error.message}`);
}

// ------------------------------------------------------------
// Record experiment result
// ------------------------------------------------------------
export async function recordExperimentResult(
  experimentId: string,
  result: string,
  signalAchieved: boolean,
): Promise<void> {
  const { error } = await supabase
    .from('agent_distribution_experiments')
    .update({
      status: 'completed',
      result,
      signal_achieved: signalAchieved,
      completed_at: new Date().toISOString(),
    })
    .eq('id', experimentId);

  if (error) throw new Error(`Failed to record experiment result: ${error.message}`);
}

// ------------------------------------------------------------
// Format output for founder
// ------------------------------------------------------------
function formatExperimentsOutput(
  response: ExperimentsResponse,
  scopeWarning: string | null,
  memory: FounderMemory,
): string {
  const lines: string[] = [];

  if (scopeWarning) {
    lines.push(`> ${scopeWarning}`);
    lines.push('');
  }

  lines.push('**3 distribution experiments — run them in order:**');
  lines.push('');

  for (const exp of response.experiments.sort((a, b) => a.rank - b.rank)) {
    const channelLabel = exp.channel_label ?? exp.channel.replace(/_/g, ' ');
    lines.push(`### ${exp.rank}. ${channelLabel.toUpperCase()}`);
    lines.push(`*${exp.rationale}*`);
    lines.push('');
    lines.push(`**Angle:** ${exp.message_angle}`);
    lines.push(`**How:** ${exp.format}`);
    lines.push(`**Volume:** ${exp.quantity_target} in 7 days (~${exp.time_investment_hrs}hrs total)`);
    lines.push(`**Signal = success:** ${exp.signal_threshold}`);
    lines.push('');
    lines.push('**Draft copy:**');
    lines.push('```');
    lines.push(exp.draft_copy);
    lines.push('```');
    lines.push('');
  }

  if (response.icp_assumptions) {
    lines.push(`---`);
    lines.push(`**ICP note:** ${response.icp_assumptions}`);
  }

  lines.push('');
  lines.push(
    `*Start with #1. Run it for 7 days before switching to #2. ` +
    `Log every response — paste it back here and I'll map it to your hypotheses.*`,
  );

  return lines.join('\n');
}
