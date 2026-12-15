// Types and constants shared by the workflow, activities, worker and demo server.
// Everything here is plain data so it serialises cleanly into Temporal payloads.
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';

export const TASK_QUEUE = 'kyc-onboarding';

// One workflow per application. The application ID *is* the idempotency key for
// "start onboarding": Temporal never runs two open workflows with the same ID,
// and REJECT_DUPLICATE (server.ts) also refuses a new run after the first one
// closes, for as long as that closed run is within the namespace's retention
// period. Past retention, the account keyed on application ID (activities.ts)
// is the backstop.
export const workflowIdFor = (applicationId: string) => `onboarding-${applicationId}`;

// Custom Search Attribute = the operator's "where is everyone?" index.
// e.g. filter the Temporal UI on OnboardingStatus = "AWAITING_REVIEW".
// It must be registered on the namespace first (see README).
export const ONBOARDING_STATUS = defineSearchAttributeKey('OnboardingStatus', SearchAttributeType.KEYWORD);

export { REVIEW_THRESHOLD } from './policy';
// How long the mock KYC vendor takes to run a check: long enough to kill a pod mid-call.
export const KYC_VENDOR_SECONDS = 20;
// How long a reviewer has to decide before the application expires.
export const REVIEW_SLA = '2 days';

export interface Application {
  applicationId: string;
  applicantName: string;
  // Demo only: the score the mock KYC vendor will return, typed in on the page.
  mockRiskScore: number;
}

// What the KYC vendor returns when a check finishes.
export interface KycResult {
  vendorReference: string;
  riskScore: number; // 0-100
  vendorRequests: number; // requests the vendor received for this idempotency key
  attempt: number; // which activity attempt got the answer
  worker: string; // the worker (pid@pod) that ran that attempt
}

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
