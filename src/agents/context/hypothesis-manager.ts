// ============================================================
// Hypothesis Manager
//
// CRUD for team hypotheses. Shared by the Customer Signal
// Processor (evidence tagging) and Sprint Prep (contradiction
// summaries). Coaches set hypotheses; agents track evidence.
// ============================================================

import { supabase } from '../../lib/supabase.js';
import type { Hypothesis, HypothesisCategory, HypothesisImpact } from '../../types/index.js';

// ------------------------------------------------------------
// Fetch all active hypotheses for a company
// ------------------------------------------------------------
export async function getActiveHypotheses(companyId: string): Promise<Hypothesis[]> {
  const { data, error } = await supabase
    .from('agent_hypotheses')
    .select('*')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .order('sprint_introduced', { ascending: true });

  if (error) throw new Error(`Failed to fetch hypotheses: ${error.message}`);
  return (data ?? []).map(mapRow);
}

// ------------------------------------------------------------
// Add a new hypothesis (typically set by coach at sprint kickoff)
// ------------------------------------------------------------
export async function addHypothesis(params: {
  companyId: string;
  hypothesisRef: string;
  statement: string;
  category?: HypothesisCategory;
  sprintNumber?: number;
  setByCoach?: boolean;
}): Promise<Hypothesis> {
  const { data, error } = await supabase
    .from('agent_hypotheses')
    .insert({
      company_id: params.companyId,
      hypothesis_ref: params.hypothesisRef,
      statement: params.statement,
      category: params.category,
      status: 'active',
      evidence_for: 0,
      evidence_against: 0,
      sprint_introduced: params.sprintNumber,
      set_by_coach: params.setByCoach ?? false,
    })
    .select()
    .single();

  if (error) throw new Error(`Failed to add hypothesis: ${error.message}`);
  return mapRow(data);
}

// ------------------------------------------------------------
// Apply evidence from a customer signal to the hypothesis set.
// Increments evidence_for / evidence_against counters.
// Auto-retires a hypothesis if contradicted 5+ times with no support.
// ------------------------------------------------------------
export async function applyEvidenceFromSignal(
  companyId: string,
  impacts: HypothesisImpact[]
): Promise<void> {
  for (const impact of impacts) {
    if (impact.direction === 'neutral') continue;

    const field = impact.direction === 'supports' ? 'evidence_for' : 'evidence_against';

    // Increment the counter using RPC to avoid race conditions
    const { error } = await supabase.rpc('increment_hypothesis_evidence', {
      p_company_id: companyId,
      p_hypothesis_ref: impact.hypothesisRef,
      p_field: field,
    });

    // Fallback if RPC doesn't exist: read-modify-write (acceptable at this scale)
    if (error) {
      const { data: hyp } = await supabase
        .from('agent_hypotheses')
        .select('evidence_for, evidence_against')
        .eq('company_id', companyId)
        .eq('hypothesis_ref', impact.hypothesisRef)
        .single();

      if (hyp) {
        await supabase
          .from('agent_hypotheses')
          .update({
            [field]: (impact.direction === 'supports'
              ? Number(hyp.evidence_for)
              : Number(hyp.evidence_against)) + 1,
          })
          .eq('company_id', companyId)
          .eq('hypothesis_ref', impact.hypothesisRef);
      }
    }
  }

  // Check if any hypothesis should be auto-marked as contradicted
  await autoRetireContradictedHypotheses(companyId);
}

// ------------------------------------------------------------
// Retire a hypothesis that has been decisively contradicted:
// >=5 against evidence AND more against than for.
// Does not delete — coaches can revive or review retired ones.
// ------------------------------------------------------------
async function autoRetireContradictedHypotheses(companyId: string): Promise<void> {
  const { data: hypotheses } = await supabase
    .from('agent_hypotheses')
    .select('id, hypothesis_ref, evidence_for, evidence_against')
    .eq('company_id', companyId)
    .eq('status', 'active');

  if (!hypotheses) return;

  for (const h of hypotheses) {
    const against = Number(h.evidence_against);
    const forCount = Number(h.evidence_for);
    if (against >= 5 && against > forCount * 2) {
      await supabase
        .from('agent_hypotheses')
        .update({ status: 'contradicted' })
        .eq('id', h.id);
    }
  }
}

// ------------------------------------------------------------
// Mark a hypothesis as supported (coach call, not auto)
// ------------------------------------------------------------
export async function markHypothesisSupported(
  companyId: string,
  hypothesisRef: string
): Promise<void> {
  const { error } = await supabase
    .from('agent_hypotheses')
    .update({ status: 'supported' })
    .eq('company_id', companyId)
    .eq('hypothesis_ref', hypothesisRef);

  if (error) throw new Error(`Failed to mark hypothesis supported: ${error.message}`);
}

// ------------------------------------------------------------
// Retire a hypothesis (coach decision)
// ------------------------------------------------------------
export async function retireHypothesis(
  companyId: string,
  hypothesisRef: string
): Promise<void> {
  const { error } = await supabase
    .from('agent_hypotheses')
    .update({ status: 'retired' })
    .eq('company_id', companyId)
    .eq('hypothesis_ref', hypothesisRef);

  if (error) throw new Error(`Failed to retire hypothesis: ${error.message}`);
}

// ------------------------------------------------------------
// Get a summary string of hypotheses for prompt context
// e.g. "H1 (icp): '...' — 3 for, 1 against [active]"
// ------------------------------------------------------------
export function formatHypothesesForPrompt(hypotheses: Hypothesis[]): string {
  if (hypotheses.length === 0) return '(No active hypotheses set yet)';

  return hypotheses
    .map((h) => {
      const cat = h.category ? ` (${h.category})` : '';
      const evidence = `${h.evidenceFor} supporting, ${h.evidenceAgainst} contradicting`;
      return `${h.hypothesisRef}${cat}: "${h.statement}" — ${evidence} [${h.status}]`;
    })
    .join('\n');
}

// ------------------------------------------------------------
// Build a contradiction summary for sprint prep brief
// ------------------------------------------------------------
export function buildContradictionSummary(hypotheses: Hypothesis[]): string | null {
  const atRisk = hypotheses.filter(
    (h) => h.evidenceAgainst >= 3 && h.evidenceAgainst > h.evidenceFor
  );

  if (atRisk.length === 0) return null;

  return atRisk
    .map(
      (h) =>
        `${h.hypothesisRef}: "${h.statement}" — ${h.evidenceAgainst} contradictions vs ${h.evidenceFor} supporting signals. Worth probing.`
    )
    .join('\n');
}

// ------------------------------------------------------------
// Row mapper
// ------------------------------------------------------------
function mapRow(row: Record<string, unknown>): Hypothesis {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    hypothesisRef: row.hypothesis_ref as string,
    statement: row.statement as string,
    category: row.category as HypothesisCategory | undefined,
    status: row.status as Hypothesis['status'],
    evidenceFor: Number(row.evidence_for),
    evidenceAgainst: Number(row.evidence_against),
    sprintIntroduced: row.sprint_introduced as number | undefined,
    setByCoach: row.set_by_coach as boolean,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}
