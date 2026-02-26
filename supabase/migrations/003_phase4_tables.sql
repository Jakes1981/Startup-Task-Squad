-- ============================================================
-- Migration 003: Phase 4 — Portfolio Intelligence
-- Tables: agent_milestone_events, agent_portfolio_weekly_snapshots
-- ============================================================

-- ------------------------------------------------------------
-- Gate transition event log
-- Each row is a single gate progression for one company.
-- Also used to log stall alerts and floor activations.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_milestone_events (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID NOT NULL,
  event_type       TEXT NOT NULL CHECK (event_type IN (
                     'gate_progression',
                     'stall_alert',
                     'mom_floor_activated',
                     'milestone_timeline_flag',
                     'fundraise_threshold_hit'
                   )),
  gate_from        TEXT,   -- NULL for floor_activated / timeline_flag events
  gate_to          TEXT,   -- NULL for stall / alert events
  days_at_prior_gate      INTEGER,
  mrr_at_progression      NUMERIC(12,2),
  week_in_program         INTEGER,  -- weeks since program start (for timeline checks)
  context_note     TEXT,  -- human-readable description of the event
  triggered_by     TEXT NOT NULL DEFAULT 'system',  -- 'system' | 'coach' | 'founder'
  coach_notified   BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_milestone_events_company
  ON agent_milestone_events (company_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_milestone_events_type
  ON agent_milestone_events (event_type, created_at DESC);

-- ------------------------------------------------------------
-- Weekly portfolio snapshot (aggregated across all companies)
-- Used to power the coach dashboard and anonymised benchmarks.
-- One row per snapshot_date — replaces previous if re-run same week.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agent_portfolio_weekly_snapshots (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  snapshot_date          DATE NOT NULL UNIQUE,

  -- Gate distribution: how many companies at each gate
  gate_distribution      JSONB NOT NULL DEFAULT '{}',
  -- e.g. {"value_baseline":12,"first_paying_customer":8,"x_paying_customers":5,...}

  -- Growth metrics by gate (only for gates with ≥3 companies for privacy)
  avg_mom_growth_by_gate JSONB NOT NULL DEFAULT '{}',
  -- e.g. {"x_paying_customers": 0.32, "10x_paying_customers": 0.28}

  -- Count of teams below the 20% MoM floor (active floor only)
  below_floor_count      INTEGER NOT NULL DEFAULT 0,

  -- Gate progressions in the past 7 days
  progressions_this_week INTEGER NOT NULL DEFAULT 0,

  -- Teams that have stalled (>90 days at current gate)
  stalled_count          INTEGER NOT NULL DEFAULT 0,

  -- Total MRR across portfolio
  total_portfolio_mrr    NUMERIC(14,2),

  -- Per-gate anonymised benchmark data (for founder peer comparisons)
  -- Structure: { gate: { median_days_at_gate, fastest_days, p75_days, sample_size } }
  gate_benchmarks        JSONB NOT NULL DEFAULT '{}',

  -- Most common successful distribution channels per gate
  -- Structure: { gate: ["warm_intros","cold_email",...] }
  top_channels_by_gate   JSONB NOT NULL DEFAULT '{}',

  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ------------------------------------------------------------
-- RLS: portfolio snapshots are read-only at the DB level;
-- access is enforced at the application layer.
-- Coaches read the aggregate; founders never read this table directly.
-- ------------------------------------------------------------
ALTER TABLE agent_milestone_events         ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_portfolio_weekly_snapshots ENABLE ROW LEVEL SECURITY;

-- Milestone events: coach can read events for their assigned companies;
-- senior leadership sees all.
CREATE POLICY "milestone_events_coach_access"
  ON agent_milestone_events
  FOR SELECT
  USING (
    auth.jwt()->>'email' = ANY(
      string_to_array(
        current_setting('app.senior_leadership_emails', true), ','
      )
    )
    OR EXISTS (
      SELECT 1 FROM agent_coach_assignments aca
      WHERE aca.company_id = agent_milestone_events.company_id
        AND aca.coach_email = auth.jwt()->>'email'
        AND aca.is_active = TRUE
    )
  );

-- System (service role) can insert/update milestone events.
CREATE POLICY "milestone_events_service_insert"
  ON agent_milestone_events
  FOR INSERT
  WITH CHECK (TRUE);  -- service role bypasses RLS anyway; belt-and-suspenders

-- Portfolio snapshots: coaches and senior leadership can read;
-- founders never access this table.
CREATE POLICY "portfolio_snapshots_coach_read"
  ON agent_portfolio_weekly_snapshots
  FOR SELECT
  USING (
    auth.jwt()->>'email' = ANY(
      string_to_array(
        current_setting('app.senior_leadership_emails', true), ','
      )
    )
    OR auth.jwt()->>'email' LIKE '%@voltaeffect.com'
  );

CREATE POLICY "portfolio_snapshots_service_insert"
  ON agent_portfolio_weekly_snapshots
  FOR INSERT
  WITH CHECK (TRUE);

CREATE POLICY "portfolio_snapshots_service_update"
  ON agent_portfolio_weekly_snapshots
  FOR UPDATE
  USING (TRUE);
