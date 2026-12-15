// The mock KYC vendor, one tiny workflow per check. Demo plumbing only.
//
// Why a workflow and not a table: the demo page's server runs on the laptop and
// can reach Temporal Cloud but not the private database, and the "Trigger vendor
// response" button has to reach the vendor. Temporal is the one thing both sides
// can reach.
//
// It behaves like a vendor API with idempotency keys: its workflow ID is our
// idempotency key, so every request with the same key lands on the same check.
// It counts the requests it receives and answers only when the page's button says so.
import * as wf from '@temporalio/workflow';

export interface VendorCheck {
  checkId: string;
  riskScore: number;
  requests: number; // requests received with this key; a retry adds one, never a new check
  responded: boolean;
}

export const vendorRequest = wf.defineSignal('request'); // our KYC activity calling the vendor
export const vendorRespond = wf.defineSignal('respond'); // the page's "Trigger vendor response" button
export const vendorCheck = wf.defineQuery<VendorCheck>('check');

export async function mockKycVendor(riskScore: number): Promise<VendorCheck> {
  const check: VendorCheck = { checkId: `kyc_${wf.uuid4().slice(0, 8)}`, riskScore, requests: 0, responded: false };
  wf.setHandler(vendorRequest, () => void check.requests++);
  wf.setHandler(vendorRespond, () => void (check.responded = true));
  wf.setHandler(vendorCheck, () => check);
  await wf.condition(() => check.responded);
  return check;
}
