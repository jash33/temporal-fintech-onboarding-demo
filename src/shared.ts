/**
 * Shared names, settings and data types.
 *
 * Used by the workflow, the activities, the worker and the demo server.
 * Everything here is plain data, so it serialises cleanly into Temporal payloads.
 */
import { defineSearchAttributeKey, SearchAttributeType } from '@temporalio/common';

// ─── Where the work runs ─────────────────────────────────────────────────────

/** The task queue that the worker polls and the server starts workflows on. */
export const TASK_QUEUE = 'kyc-onboarding';

/**
 * One workflow per application, so the application ID is the idempotency key
 * for "start onboarding":
 *
 *  - Temporal never runs two open workflows with the same ID.
 *  - REJECT_DUPLICATE (server.ts) also refuses a new run after the first one
 *    closes, for as long as the closed run is within the namespace's retention.
 *  - Past retention, the account keyed on application ID (activities.ts) is
 *    the backstop.
 */
export const workflowIdFor = (applicationId: string) => `onboarding-${applicationId}`;

// ─── Operator visibility ─────────────────────────────────────────────────────

/**
 * Custom Search Attribute: the operator's "where is everyone?" index.
 * For example, filter the Temporal UI on OnboardingStatus = "AWAITING_REVIEW".
 * It must be registered on the namespace first (see README).
 */
export const ONBOARDING_STATUS = defineSearchAttributeKey('OnboardingStatus', SearchAttributeType.KEYWORD);

// ─── Policy ──────────────────────────────────────────────────────────────────

/** How long a reviewer has to decide before the application expires. */
export const REVIEW_SLA = '2 days';

/**
 * How long we wait for the KYC vendor's webhook before giving up on it. Expiry
 * is not a rejection: the application goes to a human reviewer instead.
 */
export const KYC_SLA = '3 days';

// ─── Inputs and outputs ──────────────────────────────────────────────────────

/** The workflow's input: one customer's application. */
export interface Application {
  applicationId: string;
  applicantName: string;
}

/** What submitKycCheck returns: the vendor accepted the check and will answer later. */
export interface KycSubmission {
  vendorReference: string;
  /** How many requests the vendor received with this idempotency key. */
  vendorRequests: number;
  /** Which activity attempt got the vendor's acknowledgement. */
  attempt: number;
  /** The worker (pid@pod) that ran that attempt. */
  worker: string;
}

/** The audit line for a submitted KYC check, showing how many retries it took. */
export function describeKycSubmission(kyc: KycSubmission): string {
  const requests = kyc.vendorRequests === 1 ? '1 request' : `${kyc.vendorRequests} requests`;
  return (
    `KYC check ${kyc.vendorReference} accepted by the vendor on attempt ${kyc.attempt} (${kyc.worker}); ` +
    `the vendor got ${requests} with one key and opened 1 check. Waiting for its webhook`
  );
}

/**
 * The KYC vendor's webhook body when a check finishes. `clientReference` is
 * the workflow ID we sent with the check, so the receiver knows which
 * onboarding to signal without a lookup table.
 */
export interface KycWebhook {
  clientReference: string;
  /** 0 to 100. */
  riskScore: number;
}

/** A compliance reviewer's decision, sent to the workflow as an Update. */
export interface ReviewDecision {
  decision: 'APPROVE' | 'REJECT';
}

/** The workflow's return value. */
export interface OnboardingResult {
  applicationId: string;
  outcome: 'ACTIVATED' | 'REJECTED' | 'EXPIRED';
  accountId?: string;
}

// ─── Live state (served by the getState Query) ──────────────────────────────

export type Status =
  | 'SUBMITTED'
  | 'KYC_CHECKING'
  | 'AWAITING_REVIEW'
  | 'APPROVED'
  | 'ACTIVATING'
  | 'ACTIVE'
  | 'REJECTED'
  | 'EXPIRED';

/** One line of the application's audit trail. */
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
