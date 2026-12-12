// DEMO ONLY: the policy change shipped the naive way, with no patch().
// Never registered by a worker. The tests replay real histories against it to
// show the non-determinism error that replay testing in CI catches before a deploy.
import { Onboarding } from './onboarding';
import type { OnboardingInput, OnboardingResult } from './shared';

export async function onboardingWorkflow(input: OnboardingInput): Promise<OnboardingResult> {
  return new Onboarding(input, { policyChangeDeployed: true, skipPatch: true }).run();
}
