/**
 * Messages: how the outside world talks to a running onboarding workflow.
 *
 * They live in their own file because three places use them: the workflow
 * (handles them), the demo server (sends them) and the KYC activity (queries).
 */
import { defineQuery, defineSignal, defineUpdate } from '@temporalio/workflow';
import type { OnboardingState, ReviewDecision } from './shared';

/**
 * Query: "where is this application?"
 * Read-only and never written to history, so the page can poll it every second.
 */
export const getState = defineQuery<OnboardingState>('getState');

/**
 * Update: a reviewer approves or rejects.
 * An Update (not a Signal) so the reviewer gets an answer right away, and the
 * validator turns away bad or duplicate decisions before they reach history:
 * a rejected Update leaves no event at all.
 */
export const submitReview = defineUpdate<string, [ReviewDecision]>('submitReview');

/**
 * Signal, demo only: the page's "Trigger vendor response" button.
 * It plays the KYC vendor finishing its check; runKycCheck sees it through
 * getState and returns. In production the vendor's webhook would carry the result.
 */
export const kycVendorResponded = defineSignal('kycVendorResponded');
