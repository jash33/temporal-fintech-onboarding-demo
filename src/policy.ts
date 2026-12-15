// Policy values, with no imports, so the demo page (ui/main.ts) can import them
// at build time as well as the workflow. In production these would come from a
// policy table.

// A KYC result at or above this risk score goes to a human reviewer.
export const REVIEW_THRESHOLD = 40;
