// Workflow entry point registered by the worker. Current production code.
// The exported function's name is the workflow type: "onboardingWorkflow".
// This file is bundled into the workflow sandbox, so it (and everything it
// imports) must stay deterministic: no I/O, no Node APIs; side effects go
// through activities.
import { Onboarding } from './onboarding';
import type { OnboardingInput, OnboardingResult } from './shared';

export async function onboardingWorkflow(input: OnboardingInput): Promise<OnboardingResult> {
  return new Onboarding(input, { policyChangeDeployed: true }).run();
}
