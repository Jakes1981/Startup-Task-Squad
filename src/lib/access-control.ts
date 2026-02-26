// ============================================================
// Volta Agent Stack — Access Control
//
// Rules:
//   Senior leadership (Jaco, Matt) → can read/write ALL company data
//   Coaches                        → can only access their assigned companies
//   Founders                       → can only access their own company
//
// This is enforced at the application layer (service role bypasses RLS).
// RLS in the DB is a defence-in-depth layer, not the primary gate.
// ============================================================

import { supabase } from './supabase.js';
import type { AgentUser, UserRole } from '../types/index.js';

const SENIOR_LEADERSHIP_EMAILS: string[] = (
  process.env.SENIOR_LEADERSHIP_EMAILS ?? 'jaco@voltaeffect.com,matt@voltaeffect.com'
)
  .split(',')
  .map((e) => e.trim().toLowerCase());

// ------------------------------------------------------------
// Resolve a user's role from their email
// ------------------------------------------------------------
export function resolveUserRole(email: string): UserRole {
  if (SENIOR_LEADERSHIP_EMAILS.includes(email.toLowerCase())) {
    return 'senior_leadership';
  }
  // voltaeffect.com addresses that aren't senior leadership are coaches
  if (email.toLowerCase().endsWith('@voltaeffect.com')) {
    return 'coach';
  }
  return 'founder';
}

export function buildAgentUser(email: string, personId?: string): AgentUser {
  return {
    email: email.toLowerCase(),
    role: resolveUserRole(email),
    personId,
  };
}

// ------------------------------------------------------------
// Get all company IDs accessible to a user
// Returns null for senior_leadership (means: all companies)
// ------------------------------------------------------------
export async function getAccessibleCompanyIds(
  user: AgentUser
): Promise<string[] | null> {
  if (user.role === 'senior_leadership') {
    return null; // null = unrestricted
  }

  if (user.role === 'coach') {
    const { data, error } = await supabase
      .from('agent_coach_assignments')
      .select('company_id')
      .eq('coach_email', user.email)
      .eq('is_active', true);

    if (error) throw new Error(`Access control query failed: ${error.message}`);
    return (data ?? []).map((row) => row.company_id as string);
  }

  // Founders — look up their own company
  // Assumes a people_companies table linking person to company
  if (user.personId) {
    const { data, error } = await supabase
      .from('people_companies')
      .select('company_id')
      .eq('person_id', user.personId);

    if (error) throw new Error(`Founder company lookup failed: ${error.message}`);
    return (data ?? []).map((row) => row.company_id as string);
  }

  return [];
}

// ------------------------------------------------------------
// Assert a user can access a specific company. Throws if denied.
// ------------------------------------------------------------
export async function assertCompanyAccess(
  user: AgentUser,
  companyId: string
): Promise<void> {
  if (user.role === 'senior_leadership') return; // always allowed

  const accessibleIds = await getAccessibleCompanyIds(user);
  if (accessibleIds === null) return; // senior leadership

  if (!accessibleIds.includes(companyId)) {
    throw new AccessDeniedError(
      `User ${user.email} does not have access to company ${companyId}`
    );
  }
}

// ------------------------------------------------------------
// Assert escalation queue access (coaches see their own queue;
// leadership sees all)
// ------------------------------------------------------------
export function assertEscalationAccess(user: AgentUser, coachEmail: string): void {
  if (user.role === 'senior_leadership') return;
  if (user.email === coachEmail.toLowerCase()) return;
  throw new AccessDeniedError(
    `User ${user.email} cannot view escalations for ${coachEmail}`
  );
}

// ------------------------------------------------------------
// Get the assigned coach email for a company
// ------------------------------------------------------------
export async function getCoachForCompany(companyId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('agent_coach_assignments')
    .select('coach_email')
    .eq('company_id', companyId)
    .eq('is_active', true)
    .single();

  if (error) return null;
  return data?.coach_email ?? null;
}

// ------------------------------------------------------------
// Assign or reassign a coach to a company (leadership only)
// ------------------------------------------------------------
export async function assignCoach(
  requestingUser: AgentUser,
  companyId: string,
  coachEmail: string,
  coachPersonId: string,
  notes?: string
): Promise<void> {
  if (requestingUser.role !== 'senior_leadership') {
    throw new AccessDeniedError('Only senior leadership can assign coaches to companies');
  }

  // Deactivate existing assignment if any
  await supabase
    .from('agent_coach_assignments')
    .update({ is_active: false })
    .eq('company_id', companyId)
    .eq('is_active', true);

  const { error } = await supabase.from('agent_coach_assignments').insert({
    company_id: companyId,
    coach_person_id: coachPersonId,
    coach_email: coachEmail.toLowerCase(),
    notes,
  });

  if (error) throw new Error(`Failed to assign coach: ${error.message}`);
}

// ------------------------------------------------------------
// Custom error class
// ------------------------------------------------------------
export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessDeniedError';
  }
}
