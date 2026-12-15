// Types and constants shared by the workflow, activities, worker and CLI.
// Everything here is plain data so it serialises cleanly into Temporal payloads.
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';

export const TASK_QUEUE = 'kyc-onboarding';

// One workflow per application. The application ID *is* the idempotency key for
// "start onboarding": Temporal never runs two open workflows with the same ID,
// and REJECT_DUPLICATE (cli.ts) also refuses a new run after the first one
// closes, for as long as that closed run is within the namespace's retention
// period. Past retention, the account keyed on application ID (activities.ts)
// is the backstop.
export const workflowIdFor = (applicationId: string) => `onboarding-${applicationId}`;

// Custom Search Attribute = the operator's "where is everyone?" index.
// e.g. filter the Temporal UI on OnboardingStatus = "AWAITING_REVIEW".
// It must be registered on the namespace first (see README).
export const ONBOARDING_STATUS = defineSearchAttributeKey('OnboardingStatus', SearchAttributeType.KEYWORD);

// A KYC result at or above this risk score goes to a human reviewer.
export const REVIEW_THRESHOLD = 40;
// How long a reviewer has to decide before the application expires.
export const REVIEW_SLA = '2 days';

export interface Application {
  applicationId: string;
  applicantName: string;
}

// What the KYC vendor's webhook tells us when a check finishes.
export interface KycResult {
  riskScore: number; // 0-100
}

// The mock vendor's scoring. Application IDs end in a random hex character, and
// one ending in 0, 9, a or b (4 of 16, about 1 in 4) scores high and goes to review.
export const mockVendorScore = (applicationId: string) => (/[09ab]$/i.test(applicationId) ? 72 : 18);

export interface ReviewDecision {
  decision: 'APPROVE' | 'REJECT';
}

export type Status =
  | 'SUBMITTED'
  | 'KYC_CHECKING'
  | 'AWAITING_REVIEW'
  | 'APPROVED'
  | 'ACTIVATING'
  | 'ACTIVE'
  | 'REJECTED'
  | 'EXPIRED';

export interface AuditEntry {
  at: string;
  status: Status;
  detail: string;
}

export interface OnboardingState {
  applicationId: string;
  status: Status;
  riskScore?: number;
  audit: AuditEntry[];
}

export interface OnboardingResult {
  applicationId: string;
  outcome: 'ACTIVATED' | 'REJECTED' | 'EXPIRED';
  accountId?: string;
}
