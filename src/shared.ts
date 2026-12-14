// Types and constants shared by the workflow, activities, worker and CLI.
// Everything here is plain data so it serialises cleanly into Temporal payloads.
import { defineSearchAttributeKey, SearchAttributeType, type Duration } from '@temporalio/common';

export const TASK_QUEUE = 'kyc-onboarding';

// One workflow per application. The application ID *is* the idempotency key for
// "start onboarding": Temporal never runs two open workflows with the same ID,
// and REJECT_DUPLICATE (cli.ts) also refuses a new run after the first one
// closes, for as long as that closed run is within the namespace's retention
// period. Past retention, the keyed writes in activities.ts (one account per
// application ID) are the backstop.
export const workflowIdFor = (applicationId: string) => `onboarding-${applicationId}`;

// Custom Search Attributes = the operator's "where is everyone?" index.
// e.g. temporal workflow list --query 'OnboardingStatus="REVIEW_ESCALATED"'
// They must be registered on the namespace first (see README). Typed keys mean
// the workflow and the CLI can't disagree on a name or type.
export const ONBOARDING_STATUS = defineSearchAttributeKey('OnboardingStatus', SearchAttributeType.KEYWORD);
export const POLICY_VERSION = defineSearchAttributeKey('PolicyVersion', SearchAttributeType.KEYWORD);

export interface Application {
  applicationId: string;
  applicantName: string;
  country: string; // ISO-3166 alpha-2
  // References only. KYC documents (passports, selfies) stay in the document
  // store; they never go into workflow history.
  documentIds: string[];
}

export interface Timeouts {
  reviewSla: Duration; // escalate if no reviewer decision by then
  reviewDeadline: Duration; // after escalation, expire the application
  kycGiveUpAfter: Duration; // stop retrying vendor API calls, hand to a human
  kycResultDeadline: Duration; // how long to wait for the vendor's webhook before polling once
}

export const DEFAULT_TIMEOUTS: Timeouts = {
  reviewSla: '2 days',
  reviewDeadline: '5 days',
  kycGiveUpAfter: '6 hours',
  // Most checks finish in minutes; ones the vendor's own analysts review can take
  // hours. After this, we stop waiting for the webhook and ask the vendor once.
  kycResultDeadline: '24 hours',
};

export interface OnboardingInput {
  application: Application;
  timeouts?: Partial<Timeouts>; // lets the demo shrink days to seconds
}

// KYC vendors are asynchronous: you create a check and get its ID back at once,
// and the vendor calls your webhook when the result is ready (often minutes,
// sometimes hours). The webhook only says "check X is done"; you then fetch the
// result from the vendor's API, which is how Onfido, Sumsub and Persona work.
export interface KycCheck {
  checkId: string;
}

/** Body of the vendor's "check completed" webhook, forwarded to the workflow as a Signal. */
export interface KycWebhook {
  checkId: string;
}

export interface KycResult {
  vendorReference: string;
  riskScore: number; // 0-100
  flags: string[];
}

// Policy *values* are data, loaded at decision time and stamped into the audit
// trail. Changing a threshold needs no deploy and no workflow versioning.
export interface Policy {
  version: string;
  reviewThreshold: number;
}

export interface ReviewDecision {
  reviewerId: string;
  decision: 'APPROVE' | 'REJECT';
  reason: string;
}

export type Status =
  | 'SUBMITTED'
  | 'KYC_CHECKING'
  | 'KYC_PENDING'
  | 'AWAITING_REVIEW'
  | 'REVIEW_ESCALATED'
  | 'APPROVED'
  | 'ENHANCED_DUE_DILIGENCE'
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
  policyVersion?: string;
  riskScore?: number;
  reviewer?: string;
  audit: AuditEntry[];
}

export interface OnboardingResult {
  applicationId: string;
  outcome: 'ACTIVATED' | 'REJECTED' | 'EXPIRED';
  accountId?: string;
}
