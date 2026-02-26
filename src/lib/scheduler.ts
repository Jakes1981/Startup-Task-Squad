// ============================================================
// Unified Scheduler — wires all auto-triggers for the agent stack
//
// Designed to run as a cron job (e.g. via Vercel Cron, Railway,
// or a simple node-cron process). Each trigger is independently
// safe to re-run — all writes are idempotent or deduplicated.
//
// Cron schedule recommendations:
//   runDailyChecks          — 0 6 * * *    (6am daily)
//   runWeeklyNarratorScan   — 0 7 * * 1    (7am Monday)
//   runSprintPrepScan       — 0 8 * * *    (8am daily — finds sessions in 48hrs)
//   runWeeklyPortfolioScan  — 0 8 * * 1    (8am Monday, after metric narrator)
//   runWeeklyMilestoneTrack — 0 9 * * 1    (9am Monday)
//
// Run all at once (e.g. for testing or manual trigger):
//   npx tsx src/lib/scheduler.ts
// ============================================================

import 'dotenv/config';
import { runPeriodicChecksForCompany } from '../agents/routing/escalation-rules.js';
import { runWeeklyNarratorForAll } from '../agents/execution/metric-narrator.js';
import { runSprintPrepForUpcomingSessions } from '../agents/execution/sprint-prep.js';
import { triggerInactivityAdvisory } from '../agents/execution/distribution-advisor.js';
import { checkArrThresholdTrigger } from '../agents/execution/fundraise-readiness.js';
import { runMilestoneTracker } from '../agents/execution/milestone-tracker.js';
import { runWeeklyPortfolioSnapshot } from '../agents/execution/portfolio-signal.js';
import { supabase } from './supabase.js';

// ------------------------------------------------------------
// 1. Daily: periodic escalation checks across all companies
//    - Sprint drift (goals <30% at day 7)
//    - Customer conversation inactivity (10 days)
//    - Metric decline (2 consecutive below-floor weeks)
//    - Repeated blockers (3x same category)
//    - Signal contradictions (3+ against same hypothesis)
// ------------------------------------------------------------
export async function runDailyChecks(): Promise<void> {
  console.log('[scheduler] Running daily escalation checks...');
  const companyIds = await getAllActiveCompanyIds();
  await Promise.allSettled(
    companyIds.map((id) =>
      runPeriodicChecksForCompany(id).catch((err: unknown) => {
        console.error(`[scheduler] Daily check failed for ${id}:`, err);
      })
    )
  );
  console.log(`[scheduler] Daily checks complete — ${companyIds.length} companies`);
}

// ------------------------------------------------------------
// 2. Daily: distribution inactivity advisory (21-day threshold)
//    Checked daily so it fires as close to day 21 as possible
// ------------------------------------------------------------
export async function runDistributionInactivityCheck(): Promise<void> {
  console.log('[scheduler] Running distribution inactivity check...');
  const companyIds = await getAllActiveCompanyIds();
  await Promise.allSettled(
    companyIds.map((id) =>
      triggerInactivityAdvisory(id).catch((err: unknown) => {
        console.error(`[scheduler] Distribution check failed for ${id}:`, err);
      })
    )
  );
  console.log(`[scheduler] Distribution inactivity check complete`);
}

// ------------------------------------------------------------
// 3. Monday: weekly metric narrator for all companies
//    Generates the plain-language growth interpretation
// ------------------------------------------------------------
export async function runWeeklyNarratorScan(): Promise<void> {
  console.log('[scheduler] Running weekly metric narrator...');
  await runWeeklyNarratorForAll().catch((err: unknown) => {
    console.error('[scheduler] Metric narrator failed:', err);
  });
  console.log('[scheduler] Weekly metric narrator complete');
}

// ------------------------------------------------------------
// 4. Daily: sprint prep scan (generates brief for sessions in ~48hrs)
//    Runs daily so it catches any session scheduled <48hrs away
// ------------------------------------------------------------
export async function runSprintPrepScan(): Promise<void> {
  console.log('[scheduler] Running sprint prep scan...');
  await runSprintPrepForUpcomingSessions().catch((err: unknown) => {
    console.error('[scheduler] Sprint prep scan failed:', err);
  });
  console.log('[scheduler] Sprint prep scan complete');
}

// ------------------------------------------------------------
// 5. Daily: fundraise ARR threshold check ($200k ARR)
//    Safe to run daily — idempotent via event log deduplication
// ------------------------------------------------------------
export async function runFundraiseThresholdCheck(): Promise<void> {
  console.log('[scheduler] Running fundraise threshold check...');
  const companyIds = await getAllActiveCompanyIds();
  await Promise.allSettled(
    companyIds.map((id) =>
      checkArrThresholdTrigger(id).catch((err: unknown) => {
        console.error(`[scheduler] Fundraise threshold check failed for ${id}:`, err);
      })
    )
  );
  console.log(`[scheduler] Fundraise threshold check complete`);
}

// ------------------------------------------------------------
// 6. Monday: portfolio snapshot (must run after metric narrator)
//    Aggregates gate distribution, MRR, velocity, benchmarks
// ------------------------------------------------------------
export async function runWeeklyPortfolioScan(): Promise<void> {
  console.log('[scheduler] Running weekly portfolio snapshot...');
  await runWeeklyPortfolioSnapshot().catch((err: unknown) => {
    console.error('[scheduler] Portfolio snapshot failed:', err);
  });
  console.log('[scheduler] Weekly portfolio snapshot complete');
}

// ------------------------------------------------------------
// 7. Monday: milestone tracker scan across all companies
//    Gate progression signals, stalls, floor activation, timelines
// ------------------------------------------------------------
export async function runWeeklyMilestoneTrack(): Promise<void> {
  console.log('[scheduler] Running milestone tracker...');
  await runMilestoneTracker().catch((err: unknown) => {
    console.error('[scheduler] Milestone tracker failed:', err);
  });
  console.log('[scheduler] Milestone tracker complete');
}

// ------------------------------------------------------------
// Composite: full Monday run (order matters)
//   1. Narrator first (generates fresh metrics)
//   2. Portfolio snapshot (reads from metrics)
//   3. Milestone tracker (uses snapshots + metrics)
//   4. Sprint prep scan (briefings for upcoming sessions)
// ------------------------------------------------------------
export async function runMondayStack(): Promise<void> {
  console.log('[scheduler] === Monday stack starting ===');
  const start = Date.now();

  await runWeeklyNarratorScan();
  await runWeeklyPortfolioScan();
  await runWeeklyMilestoneTrack();
  await runSprintPrepScan();

  console.log(`[scheduler] === Monday stack complete in ${((Date.now() - start) / 1000).toFixed(1)}s ===`);
}

// ------------------------------------------------------------
// Composite: full daily run (parallelised — order independent)
// ------------------------------------------------------------
export async function runDailyStack(): Promise<void> {
  console.log('[scheduler] === Daily stack starting ===');
  const start = Date.now();

  await Promise.allSettled([
    runDailyChecks(),
    runDistributionInactivityCheck(),
    runSprintPrepScan(),
    runFundraiseThresholdCheck(),
  ]);

  console.log(`[scheduler] === Daily stack complete in ${((Date.now() - start) / 1000).toFixed(1)}s ===`);
}

// ------------------------------------------------------------
// Fetch all company IDs with an active team context
// ------------------------------------------------------------
async function getAllActiveCompanyIds(): Promise<string[]> {
  const { data, error } = await supabase
    .from('agent_team_context')
    .select('company_id');

  if (error) {
    console.error('[scheduler] Failed to fetch company IDs:', error.message);
    return [];
  }

  return (data ?? []).map((r: Record<string, unknown>) => r.company_id as string);
}

// ------------------------------------------------------------
// CLI entry point
// Usage: DAY=monday tsx src/lib/scheduler.ts
//        DAY=daily  tsx src/lib/scheduler.ts
//        TRIGGER=narrator tsx src/lib/scheduler.ts
// ------------------------------------------------------------
async function main() {
  const day = process.env.DAY?.toLowerCase();
  const trigger = process.env.TRIGGER?.toLowerCase();

  if (day === 'monday') {
    await runMondayStack();
  } else if (day === 'daily') {
    await runDailyStack();
  } else if (trigger) {
    const handlers: Record<string, () => Promise<void>> = {
      narrator:       runWeeklyNarratorScan,
      portfolio:      runWeeklyPortfolioScan,
      milestone:      runWeeklyMilestoneTrack,
      sprint_prep:    runSprintPrepScan,
      daily_checks:   runDailyChecks,
      distribution:   runDistributionInactivityCheck,
      fundraise:      runFundraiseThresholdCheck,
    };
    const fn = handlers[trigger];
    if (!fn) {
      console.error(`Unknown trigger: ${trigger}. Options: ${Object.keys(handlers).join(', ')}`);
      process.exit(1);
    }
    await fn();
  } else {
    console.log('Usage:');
    console.log('  DAY=monday tsx src/lib/scheduler.ts     — full Monday run');
    console.log('  DAY=daily  tsx src/lib/scheduler.ts     — full daily run');
    console.log('  TRIGGER=narrator tsx src/lib/scheduler.ts  — single trigger');
    console.log('');
    console.log('Available TRIGGER values:');
    console.log('  narrator, portfolio, milestone, sprint_prep, daily_checks, distribution, fundraise');
  }
}

main().catch(console.error);
