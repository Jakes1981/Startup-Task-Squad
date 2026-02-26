// ============================================================
// Sprint Context Reader
// Every execution agent calls getSprintContext() before responding.
// This ensures all agent output is scoped to current sprint goals.
// ============================================================

import { supabase } from '../lib/supabase.js';
import type { SprintContext, SprintGoal, TeamContext } from '../types/index.js';

// ------------------------------------------------------------
// Get the active sprint context for a company
// ------------------------------------------------------------
export async function getSprintContext(companyId: string): Promise<SprintContext> {
  // Fetch team context for sprint number
  const { data: ctx, error: ctxErr } = await supabase
    .from('agent_team_context')
    .select('active_sprint_number, sprint_started_at, sprint_ends_at')
    .eq('company_id', companyId)
    .single();

  if (ctxErr || !ctx) {
    // No context yet — return empty sprint 1
    return { sprintNumber: 1, goals: [], completionPct: 0 };
  }

  const sprintNumber: number = ctx.active_sprint_number ?? 1;

  // Fetch goals for this sprint
  const { data: goals, error: goalsErr } = await supabase
    .from('agent_sprint_goals')
    .select('*')
    .eq('company_id', companyId)
    .eq('sprint_number', sprintNumber)
    .order('created_at');

  if (goalsErr) throw new Error(`Failed to fetch sprint goals: ${goalsErr.message}`);

  const sprintGoals: SprintGoal[] = (goals ?? []).map(mapSprintGoalRow);

  const total = sprintGoals.length;
  const completed = sprintGoals.filter((g) => g.status === 'completed').length;
  const completionPct = total > 0 ? Math.round((completed / total) * 100) : 0;

  let daysRemaining: number | undefined;
  if (ctx.sprint_ends_at) {
    const end = new Date(ctx.sprint_ends_at);
    const now = new Date();
    daysRemaining = Math.max(0, Math.ceil((end.getTime() - now.getTime()) / 86_400_000));
  }

  return {
    sprintNumber,
    startedAt: ctx.sprint_started_at ?? undefined,
    endsAt: ctx.sprint_ends_at ?? undefined,
    goals: sprintGoals,
    daysRemaining,
    completionPct,
  };
}

// ------------------------------------------------------------
// Check if a proposed action is in scope for the active sprint.
// Returns a warning string if out of scope, or null if fine.
// ------------------------------------------------------------
export function checkSprintScope(
  sprintContext: SprintContext,
  proposedCategory: string
): string | null {
  const categories = sprintContext.goals.map((g) => g.category);
  if (categories.length === 0) return null; // no goals set yet

  const isInScope = categories.includes(proposedCategory as SprintGoal['category']);
  if (!isInScope) {
    const activeCategories = [...new Set(categories)].join(', ');
    return (
      `Note: This touches "${proposedCategory}" but the current sprint is focused on ` +
      `${activeCategories}. ` +
      `Consider deferring until the coach aligns this with sprint priorities.`
    );
  }
  return null;
}

// ------------------------------------------------------------
// Get prior sprint completion history (for sprint prep brief)
// ------------------------------------------------------------
export async function getSprintHistory(
  companyId: string,
  lastN: number = 3
): Promise<Array<{ sprintNumber: number; completionPct: number; goalSummary: string }>> {
  const { data: ctx } = await supabase
    .from('agent_team_context')
    .select('active_sprint_number')
    .eq('company_id', companyId)
    .single();

  const currentSprint = ctx?.active_sprint_number ?? 1;
  const fromSprint = Math.max(1, currentSprint - lastN);

  const { data: goals } = await supabase
    .from('agent_sprint_goals')
    .select('sprint_number, goal_text, status')
    .eq('company_id', companyId)
    .gte('sprint_number', fromSprint)
    .lt('sprint_number', currentSprint)
    .order('sprint_number');

  if (!goals || goals.length === 0) return [];

  // Group by sprint
  const bySprintMap = new Map<number, typeof goals>();
  for (const g of goals) {
    const n = g.sprint_number as number;
    if (!bySprintMap.has(n)) bySprintMap.set(n, []);
    bySprintMap.get(n)!.push(g);
  }

  return Array.from(bySprintMap.entries()).map(([sprintNumber, sprintGoals]) => {
    const total = sprintGoals.length;
    const done = sprintGoals.filter((g) => g.status === 'completed').length;
    const completionPct = total > 0 ? Math.round((done / total) * 100) : 0;
    const goalSummary = sprintGoals
      .map((g) => `[${g.status === 'completed' ? '✓' : '✗'}] ${g.goal_text}`)
      .join('\n');
    return { sprintNumber, completionPct, goalSummary };
  });
}

// ------------------------------------------------------------
// Update sprint goal status
// ------------------------------------------------------------
export async function updateGoalStatus(
  goalId: string,
  status: SprintGoal['status']
): Promise<void> {
  const { error } = await supabase
    .from('agent_sprint_goals')
    .update({
      status,
      ...(status === 'completed' ? { completed_at: new Date().toISOString() } : {}),
    })
    .eq('id', goalId);

  if (error) throw new Error(`Failed to update goal: ${error.message}`);
}

// ------------------------------------------------------------
// Row mapper
// ------------------------------------------------------------
function mapSprintGoalRow(row: Record<string, unknown>): SprintGoal {
  return {
    id: row.id as string,
    companyId: row.company_id as string,
    sprintNumber: row.sprint_number as number,
    category: row.category as SprintGoal['category'],
    goalText: row.goal_text as string,
    successMetric: row.success_metric as string | undefined,
    owner: row.owner as string | undefined,
    status: row.status as SprintGoal['status'],
    completedAt: row.completed_at as string | undefined,
    coachNotes: row.coach_notes as string | undefined,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  };
}
