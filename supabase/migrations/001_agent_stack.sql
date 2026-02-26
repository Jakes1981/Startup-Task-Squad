-- ============================================================
-- Volta Agent Stack — Database Migration 001
-- All new tables are prefixed with agent_ to stay clearly
-- separate from the existing Volta system tables.
-- ============================================================

-- ------------------------------------------------------------
-- 1. COACH ASSIGNMENTS
--    Links each company to a primary coach (person at Volta).
--    Coaches can only query agent data for their assigned companies.
--    Senior leadership (see app-level config) bypass this filter.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_coach_assignments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  coach_person_id UUID NOT NULL REFERENCES people(id) ON DELETE RESTRICT,
  coach_email     TEXT NOT NULL,       -- denormalised for fast access checks
  assigned_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_active       BOOLEAN NOT NULL DEFAULT true,
  notes           TEXT,
  UNIQUE (company_id)                  -- one primary coach per company
);

CREATE INDEX idx_agent_coach_assignments_coach ON agent_coach_assignments(coach_email);
CREATE INDEX idx_agent_coach_assignments_company ON agent_coach_assignments(company_id);

-- ------------------------------------------------------------
-- 2. TEAM CONTEXT (Founder Memory)
--    One row per company. Updated continuously as the team
--    interacts with the agent stack. This is the context object
--    every execution agent reads before responding.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_team_context (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id            UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE UNIQUE,

  -- Milestone & Gate
  current_gate          TEXT NOT NULL DEFAULT 'value_baseline'
                          CHECK (current_gate IN (
                            'value_baseline','first_paying_customer',
                            'x_paying_customers','10x_paying_customers',
                            '1m_arr','10m_arr'
                          )),
  gate_entered_at       TIMESTAMPTZ,
  target_gate           TEXT,          -- next milestone to hit

  -- Sprint state (refreshed every 2 weeks after coach session)
  active_sprint_number  INTEGER DEFAULT 1,
  sprint_started_at     TIMESTAMPTZ,
  sprint_ends_at        TIMESTAMPTZ,
  last_coach_session_at TIMESTAMPTZ,
  next_coach_session_at TIMESTAMPTZ,

  -- Growth floor tracking (activated after $10k ARR milestone)
  mom_floor_active      BOOLEAN NOT NULL DEFAULT false,
  mom_floor_pct         NUMERIC(5,2) DEFAULT 20.0,  -- 20% MoM floor
  current_mrr           NUMERIC(12,2) DEFAULT 0,
  mrr_at_floor_activation NUMERIC(12,2),

  -- Timestamps
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_team_context_company ON agent_team_context(company_id);
CREATE INDEX idx_agent_team_context_gate ON agent_team_context(current_gate);

-- ------------------------------------------------------------
-- 3. SPRINT GOALS
--    Captured after each coach session. Each goal has a category,
--    success metric, and completion status. All execution agents
--    read the active sprint's goals before responding.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_sprint_goals (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sprint_number   INTEGER NOT NULL,
  category        TEXT NOT NULL CHECK (category IN (
                    'distribution','product','fundraise','operations','validation'
                  )),
  goal_text       TEXT NOT NULL,
  success_metric  TEXT,               -- how we'll know it's done
  owner           TEXT,               -- founder name or 'team'
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','in_progress','completed','deferred')),
  completed_at    TIMESTAMPTZ,
  coach_notes     TEXT,               -- set by coach, not visible to agents by default
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_sprint_goals_company_sprint ON agent_sprint_goals(company_id, sprint_number);
CREATE INDEX idx_agent_sprint_goals_status ON agent_sprint_goals(status);

-- ------------------------------------------------------------
-- 4. HYPOTHESES
--    The team's current assumptions being tested. Every customer
--    signal is mapped against this set. Coaches set hypotheses;
--    agents track evidence for/against.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_hypotheses (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  hypothesis_ref  TEXT NOT NULL,       -- e.g. 'H1', 'H2' — short reference for signal tagging
  statement       TEXT NOT NULL,       -- "CTOs at 50-200 person SaaS companies will pay $X/mo for Y"
  category        TEXT CHECK (category IN ('icp','problem','solution','pricing','channel','retention')),
  status          TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','supported','contradicted','retired')),
  evidence_for    INTEGER NOT NULL DEFAULT 0,   -- count of supporting signals
  evidence_against INTEGER NOT NULL DEFAULT 0,  -- count of contradicting signals
  sprint_introduced INTEGER,          -- sprint number when this was added
  set_by_coach    BOOLEAN DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_hypotheses_company ON agent_hypotheses(company_id);
CREATE INDEX idx_agent_hypotheses_status ON agent_hypotheses(status);

-- ------------------------------------------------------------
-- 5. CUSTOMER SIGNALS
--    Every logged customer interaction (call notes, transcript
--    snippet, email, Slack message) processed by the Customer
--    Signal Processor. Tagged with hypothesis impact.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_customer_signals (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id        UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sprint_number     INTEGER,
  source_type       TEXT NOT NULL CHECK (source_type IN (
                      'call_notes','transcript','email','slack','survey','other'
                    )),
  raw_content       TEXT NOT NULL,      -- what the founder pasted/logged
  verbatim_quote    TEXT,               -- extracted key quote
  hypothesis_impacts JSONB DEFAULT '[]'::jsonb,
  -- [{ hypothesis_ref: "H2", direction: "supports"|"contradicts"|"neutral", confidence: 0.8 }]
  follow_up_question TEXT,              -- recommended question for next 3 customer calls
  escalation_flag   BOOLEAN DEFAULT false,  -- true if router should queue for coach
  processed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_customer_signals_company ON agent_customer_signals(company_id);
CREATE INDEX idx_agent_customer_signals_sprint ON agent_customer_signals(company_id, sprint_number);
CREATE INDEX idx_agent_customer_signals_escalation ON agent_customer_signals(escalation_flag) WHERE escalation_flag = true;

-- ------------------------------------------------------------
-- 6. BLOCKER LOG
--    Every time a founder uses the Blocker Resolver, the blocker
--    category is logged. Same category 3x in a sprint → escalation.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_blockers (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  sprint_number   INTEGER,
  category        TEXT NOT NULL CHECK (category IN (
                    'technical','sales','distribution','product_decision',
                    'fundraise','operations','team','customer','other'
                  )),
  description     TEXT NOT NULL,        -- what the founder described
  resolution      TEXT,                 -- what the agent recommended
  resolved        BOOLEAN DEFAULT false,
  time_to_resolve_mins INTEGER,
  escalated       BOOLEAN DEFAULT false, -- true if routed to coach queue
  logged_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_blockers_company_sprint ON agent_blockers(company_id, sprint_number);
CREATE INDEX idx_agent_blockers_category ON agent_blockers(company_id, category);

-- ------------------------------------------------------------
-- 7. METRICS SNAPSHOTS
--    Weekly metric captures per team. Metric Narrator reads these
--    to build the MoM growth narrative and flag floor breaches.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_metrics_snapshots (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  snapshot_date   DATE NOT NULL,
  sprint_number   INTEGER,
  mrr             NUMERIC(12,2),
  arr             NUMERIC(12,2),
  customer_count  INTEGER,
  churn_rate_pct  NUMERIC(5,2),
  mom_growth_pct  NUMERIC(7,2),       -- calculated vs prior snapshot
  below_floor     BOOLEAN DEFAULT false,  -- true if mom_growth_pct < 20
  narrative       TEXT,               -- generated by Metric Narrator
  primary_metric_to_move TEXT,        -- the one metric to focus on this week
  experiment_hypothesis TEXT,         -- if X then Y in metric Z
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, snapshot_date)
);

CREATE INDEX idx_agent_metrics_snapshots_company ON agent_metrics_snapshots(company_id);
CREATE INDEX idx_agent_metrics_snapshots_date ON agent_metrics_snapshots(company_id, snapshot_date DESC);

-- ------------------------------------------------------------
-- 8. ESCALATION QUEUE
--    Items the Router has flagged for coach review. Separate from
--    immediate push notifications (those happen in-app). This is
--    the async queue that coaches see at session prep time.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_escalation_queue (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  coach_email     TEXT NOT NULL,        -- which coach to notify
  priority        TEXT NOT NULL DEFAULT 'queue'
                    CHECK (priority IN ('immediate','queue')),
                    -- 'immediate' = push now, 'queue' = surface at next session
  trigger_type    TEXT NOT NULL CHECK (trigger_type IN (
                    'repeated_blocker','sprint_drift','signal_contradiction',
                    'metric_decline','no_customer_conversations',
                    'pivot_question','distress_signal','co_founder_conflict',
                    'legal_financial','customer_churn','competitor_event',
                    'other'
                  )),
  summary         TEXT NOT NULL,        -- 1-2 sentence brief for coach
  context_data    JSONB DEFAULT '{}'::jsonb,  -- supporting evidence/links
  status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','viewed','actioned','dismissed')),
  viewed_at       TIMESTAMPTZ,
  actioned_at     TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_agent_escalation_queue_coach ON agent_escalation_queue(coach_email, status);
CREATE INDEX idx_agent_escalation_queue_company ON agent_escalation_queue(company_id);
CREATE INDEX idx_agent_escalation_queue_immediate ON agent_escalation_queue(priority, status)
  WHERE priority = 'immediate' AND status = 'pending';

-- ------------------------------------------------------------
-- 9. UPDATED_AT triggers (keep updated_at current automatically)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_updated_at_column()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ language 'plpgsql';

CREATE TRIGGER set_agent_team_context_updated_at
  BEFORE UPDATE ON agent_team_context
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER set_agent_sprint_goals_updated_at
  BEFORE UPDATE ON agent_sprint_goals
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TRIGGER set_agent_hypotheses_updated_at
  BEFORE UPDATE ON agent_hypotheses
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ------------------------------------------------------------
-- 10. ROW-LEVEL SECURITY
--     Coach access enforced at app layer (via access-control.ts).
--     RLS here is a defence-in-depth layer using JWT claims.
--     Senior leadership bypass is handled in application code.
-- ------------------------------------------------------------
ALTER TABLE agent_coach_assignments     ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_team_context          ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_sprint_goals          ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_hypotheses            ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_customer_signals      ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_blockers              ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_metrics_snapshots     ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_escalation_queue      ENABLE ROW LEVEL SECURITY;

-- Service role bypasses RLS (used server-side only)
-- All policies here are for authenticated users with email claims

-- Coaches see only their assigned companies; senior leadership sees all.
-- The app layer sets auth.jwt()->>'email' via Supabase auth.

CREATE POLICY agent_team_context_coach_access ON agent_team_context
  FOR ALL USING (
    company_id IN (
      SELECT company_id FROM agent_coach_assignments
      WHERE coach_email = auth.jwt()->>'email'
        AND is_active = true
    )
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

-- Mirror the same pattern for all agent tables
CREATE POLICY agent_sprint_goals_coach_access ON agent_sprint_goals
  FOR ALL USING (
    company_id IN (
      SELECT company_id FROM agent_coach_assignments
      WHERE coach_email = auth.jwt()->>'email' AND is_active = true
    )
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

CREATE POLICY agent_hypotheses_coach_access ON agent_hypotheses
  FOR ALL USING (
    company_id IN (
      SELECT company_id FROM agent_coach_assignments
      WHERE coach_email = auth.jwt()->>'email' AND is_active = true
    )
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

CREATE POLICY agent_customer_signals_coach_access ON agent_customer_signals
  FOR ALL USING (
    company_id IN (
      SELECT company_id FROM agent_coach_assignments
      WHERE coach_email = auth.jwt()->>'email' AND is_active = true
    )
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

CREATE POLICY agent_blockers_coach_access ON agent_blockers
  FOR ALL USING (
    company_id IN (
      SELECT company_id FROM agent_coach_assignments
      WHERE coach_email = auth.jwt()->>'email' AND is_active = true
    )
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

CREATE POLICY agent_metrics_snapshots_coach_access ON agent_metrics_snapshots
  FOR ALL USING (
    company_id IN (
      SELECT company_id FROM agent_coach_assignments
      WHERE coach_email = auth.jwt()->>'email' AND is_active = true
    )
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

CREATE POLICY agent_escalation_queue_coach_access ON agent_escalation_queue
  FOR ALL USING (
    coach_email = auth.jwt()->>'email'
    OR auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );

-- coach_assignments: only leadership can manage assignments
CREATE POLICY agent_coach_assignments_leadership_only ON agent_coach_assignments
  FOR ALL USING (
    auth.jwt()->>'email' = ANY(
      string_to_array(current_setting('app.senior_leadership_emails', true), ',')
    )
  );
