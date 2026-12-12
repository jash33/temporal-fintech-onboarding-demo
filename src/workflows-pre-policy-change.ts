// DEMO ONLY: the same workflow type as it looked *before* the Dec 2026 policy
// change shipped. Run `npm run worker:pre-policy-change`, start some
// applications, then restart with `npm run worker` to simulate the deploy
// landing while those applications are mid-review.
import { Onboarding } from './onboarding';
import type { OnboardingInput, OnboardingResult } from './shared';

export async function onboardingWorkflow(input: OnboardingInput): Promise<OnboardingResult> {
  return new Onboarding(input, { policyChangeDeployed: false }).run();
}
