// ============================================================
// Volta Agent Stack — Core Types
// ============================================================

// ------------------------------------------------------------
// Access Control
// ------------------------------------------------------------

export type UserRole = 'senior_leadership' | 'coach' | 'founder';

export interface AgentUser {
  email: string;
  role: UserRole;
  personId?: string;
}

// ------------------------------------------------------------
// Volta Gate System
// ------------------------------------------------------------

export type VoltaGate =
  | 'value_baseline'
  | 'first_paying_customer'
  | 'x_paying_customers'
  | '10x_paying_customers'
  | '1m_arr'
  | '10m_arr';

export const GATE_ORDER: VoltaGate[] = [
  'value_baseline',
  'first_paying_customer',
  'x_paying_customers',
  '10x_paying_customers',
  '1m_arr',
  '10m_arr',
];

export const GATE_LABELS: Record<VoltaGate, string> = {
  value_baseline: 'Value Baseline',
  first_paying_customer: 'First Paying Customer',
  x_paying_customers: 'Multiple Paying Customers',
  '10x_paying_customers': '10x Paying Customers',
  '1m_arr': '$1M ARR',
  '10m_arr': '$10M ARR',
};

// ------------------------------------------------------------
// Sprint
// ------------------------------------------------------------

export type SprintGoalCategory =
  | 'distribution'
  | 'product'
  | 'fundraise'
  | 'operations'
  | 'validation';

export type SprintGoalStatus = 'pending' | 'in_progress' | 'completed' | 'deferred';

export interface SprintGoal {
  id: string;
  companyId: string;
  sprintNumber: number;
  category: SprintGoalCategory;
  goalText: string;
  successMetric?: string;
  owner?: string;
  status: SprintGoalStatus;
  completedAt?: string;
  coachNotes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SprintContext {
  sprintNumber: number;
  startedAt?: string;
  endsAt?: string;
  goals: SprintGoal[];
  daysRemaining?: number;
  completionPct: number;
}

// ------------------------------------------------------------
// Hypotheses
// ------------------------------------------------------------

export type HypothesisCategory =
  | 'icp'
  | 'problem'
  | 'solution'
  | 'pricing'
  | 'channel'
  | 'retention';

export type HypothesisStatus = 'active' | 'supported' | 'contradicted' | 'retired';

export interface Hypothesis {
  id: string;
  companyId: string;
  hypothesisRef: string;     // 'H1', 'H2', etc.
  statement: string;
  category?: HypothesisCategory;
  status: HypothesisStatus;
  evidenceFor: number;
  evidenceAgainst: number;
  sprintIntroduced?: number;
  setByCoach: boolean;
  createdAt: string;
  updatedAt: string;
}

// ------------------------------------------------------------
// Customer Signals
// ------------------------------------------------------------

export type SignalSourceType =
  | 'call_notes'
  | 'transcript'
  | 'email'
  | 'slack'
  | 'survey'
  | 'other';

export interface HypothesisImpact {
  hypothesisRef: string;
  direction: 'supports' | 'contradicts' | 'neutral';
  confidence: number;       // 0–1
}

export interface CustomerSignal {
  id: string;
  companyId: string;
  sprintNumber?: number;
  sourceType: SignalSourceType;
  rawContent: string;
  verbatimQuote?: string;
  hypothesisImpacts: HypothesisImpact[];
  followUpQuestion?: string;
  escalationFlag: boolean;
  processedAt?: string;
  createdAt: string;
}

// ------------------------------------------------------------
// Blockers
// ------------------------------------------------------------

export type BlockerCategory =
  | 'technical'
  | 'sales'
  | 'distribution'
  | 'product_decision'
  | 'fundraise'
  | 'operations'
  | 'team'
  | 'customer'
  | 'other';

export interface Blocker {
  id: string;
  companyId: string;
  sprintNumber?: number;
  category: BlockerCategory;
  description: string;
  resolution?: string;
  resolved: boolean;
  timeToResolveMins?: number;
  escalated: boolean;
  loggedAt: string;
}

// ------------------------------------------------------------
// Metrics
// ------------------------------------------------------------

export interface MetricsSnapshot {
  id: string;
  companyId: string;
  snapshotDate: string;
  sprintNumber?: number;
  mrr?: number;
  arr?: number;
  customerCount?: number;
  churnRatePct?: number;
  momGrowthPct?: number;
  belowFloor: boolean;
  narrative?: string;
  primaryMetricToMove?: string;
  experimentHypothesis?: string;
  createdAt: string;
}

// ------------------------------------------------------------
// Team Context (Founder Memory)
// ------------------------------------------------------------

export interface TeamContext {
  id: string;
  companyId: string;
  currentGate: VoltaGate;
  gateEnteredAt?: string;
  targetGate?: VoltaGate;
  activeSprintNumber: number;
  sprintStartedAt?: string;
  sprintEndsAt?: string;
  lastCoachSessionAt?: string;
  nextCoachSessionAt?: string;
  momFloorActive: boolean;
  momFloorPct: number;
  currentMrr: number;
  mrrAtFloorActivation?: number;
  createdAt: string;
  updatedAt: string;
}

// The full enriched context object passed to every agent
export interface FounderMemory {
  company: {
    id: string;
    name: string;
    tractionLevel?: string;
  };
  teamContext: TeamContext;
  activeSprint: SprintContext;
  activeHypotheses: Hypothesis[];
  recentSignals: CustomerSignal[];      // last 14 days
  recentBlockers: Blocker[];            // this sprint
  latestMetrics?: MetricsSnapshot;
  escalationsPending: number;           // count of unactioned items
}

// ------------------------------------------------------------
// Escalation
// ------------------------------------------------------------

export type EscalationPriority = 'immediate' | 'queue';

export type EscalationTrigger =
  | 'repeated_blocker'
  | 'sprint_drift'
  | 'signal_contradiction'
  | 'metric_decline'
  | 'no_customer_conversations'
  | 'pivot_question'
  | 'distress_signal'
  | 'co_founder_conflict'
  | 'legal_financial'
  | 'customer_churn'
  | 'competitor_event'
  | 'other';

export type EscalationStatus = 'pending' | 'viewed' | 'actioned' | 'dismissed';

export interface EscalationItem {
  id: string;
  companyId: string;
  coachEmail: string;
  priority: EscalationPriority;
  triggerType: EscalationTrigger;
  summary: string;
  contextData: Record<string, unknown>;
  status: EscalationStatus;
  viewedAt?: string;
  actionedAt?: string;
  createdAt: string;
}

// ------------------------------------------------------------
// Agent I/O
// ------------------------------------------------------------

export interface AgentRequest {
  companyId: string;
  requestingUser: AgentUser;
  input: string;                        // raw founder message or system trigger
  triggerType?: 'founder_message' | 'system_auto' | 'coach_request';
}

export interface AgentResponse {
  output: string;                       // the response to show the founder
  escalation?: Omit<EscalationItem, 'id' | 'createdAt' | 'status' | 'coachEmail'>;
  contextUpdates?: Partial<TeamContext>;
  newBlockerLog?: Omit<Blocker, 'id' | 'loggedAt'>;
}

// Hard-stop topics — agents refuse to engage and redirect to human
export const HARD_STOP_PATTERNS: RegExp[] = [
  /\b(hire|firing|fired|let go|equity|shares|cap table|vesting)\b/i,
  /\b(legal|lawsuit|terms of service|contract|liability|compliance|gdpr)\b/i,
  /\b(just decide for me|you decide|make the decision)\b/i,
  /\b(investment terms|term sheet|valuation|dilution)\b/i,
];

export const DISTRESS_PATTERNS: RegExp[] = [
  /\b(can't do this|giving up|quitting|done with this|burned out|breaking down)\b/i,
  /\b(co[- ]?founder.*(fight|conflict|leaving|quit|screwing))\b/i,
  /\b(running out of money|no runway|can't pay|broke)\b/i,
];
