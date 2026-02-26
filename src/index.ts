// ============================================================
// Volta Agent Stack — Entry Points
//
// Primary CLI entry points:
//
//   Scheduler (auto-triggers):
//     DAY=monday tsx src/lib/scheduler.ts
//     DAY=daily  tsx src/lib/scheduler.ts
//     TRIGGER=narrator tsx src/lib/scheduler.ts
//
//   Manual agent test:
//     COMPANY_ID=xxx USER_EMAIL=founder@co.com tsx src/index.ts "I'm stuck on X"
//
// Agents (import directly in your app):
//   resolveBlocker           — src/agents/execution/blocker-resolver.ts
//   narrateMetrics           — src/agents/execution/metric-narrator.ts
//   processCustomerSignal    — src/agents/execution/customer-signal-processor.ts
//   generateSprintPrep       — src/agents/execution/sprint-prep.ts
//   adviseDistribution       — src/agents/execution/distribution-advisor.ts
//   adviseBuild              — src/agents/execution/build-advisor.ts
//   activateFundraiseTrack   — src/agents/execution/fundraise-readiness.ts
//   runMilestoneTracker      — src/agents/execution/milestone-tracker.ts
//   getCoachPortfolioDashboard — src/agents/execution/portfolio-signal.ts
//   getFounderPeerBenchmarks — src/agents/execution/portfolio-signal.ts
// ============================================================

import 'dotenv/config';
import { resolveBlocker } from './agents/execution/blocker-resolver.js';
import { buildAgentUser, assertCompanyAccess } from './lib/access-control.js';
import type { AgentRequest } from './types/index.js';

// Quick manual test — run any blocker question against a company
async function main() {
  const companyId = process.env.COMPANY_ID;
  const userEmail = process.env.USER_EMAIL ?? 'test@voltaeffect.com';
  const input =
    process.argv.slice(2).join(' ') ||
    'I am stuck on connecting to the Supabase API from my Next.js app. Getting a 401 error.';

  if (!companyId) {
    console.error('Set COMPANY_ID env var to a valid company UUID');
    process.exit(1);
  }

  const user = buildAgentUser(userEmail);

  try {
    await assertCompanyAccess(user, companyId);
  } catch (e: unknown) {
    if (e instanceof Error) console.error('Access denied:', e.message);
    process.exit(1);
  }

  const request: AgentRequest = {
    companyId,
    requestingUser: user,
    input,
    triggerType: 'founder_message',
  };

  console.log('Input:', input);
  console.log('---');

  const response = await resolveBlocker(request);
  console.log(response.output);
}

main().catch(console.error);
