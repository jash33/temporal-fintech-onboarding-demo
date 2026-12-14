// DEMO ONLY: the same workflow type as it looked *before* the Dec 2026 policy
// change shipped. Pods run it while PRE_POLICY_CHANGE=true; then
// `npm run cloud:deploy-policy-change` rolls them onto the new code while
// applications are mid-review.
import { Onboarding } from './onboarding';
import type { OnboardingInput, OnboardingResult } from './shared';

export async function onboardingWorkflow(input: OnboardingInput): Promise<OnboardingResult> {
  return new Onboarding(input, { policyChangeDeployed: false }).run();
}
