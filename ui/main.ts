// The demo page. Plain TypeScript, no framework: it calls the Hono server
// (src/server.ts) and polls it once a second, like Temporal's money-transfer demo.
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);

async function api(path: string, body?: object) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  return res.json();
}

function show(el: HTMLElement, data: { message?: string; error?: string }) {
  el.textContent = data.error ?? data.message ?? '';
  el.className = `note ${data.error ? 'err' : 'ok'}`;
}

let selected = ''; // the application whose status panel is showing
// The signed-in reviewer. A real reviewer tool would take this from the login.
const REVIEWER_ID = 'amy';

// ---- Header: which namespace we're talking to --------------------------------
api('/serverinfo').then((info) => {
  const a = $<HTMLAnchorElement>('server');
  a.textContent = "Ops view ↗"; // the Temporal UI for this namespace, for the presenter
  a.title = info.namespace;
  a.href = info.url;
});

// ---- Applicant: start a workflow ----------------------------------------------
const form = $<HTMLFormElement>('apply');
// Every ID can be used once per namespace, so generate one that won't repeat.
const newId = () => `a-${Date.now().toString(36)}`;
form.applicationId.value = newId();
let submittedId = ''; // the last ID we submitted

// Typing a new applicant's name starts a new application with a fresh ID.
// Until then the ID stays, so pressing Submit again shows the duplicate being ignored.
form.applicantName.addEventListener('input', () => {
  if (form.applicationId.value === submittedId) form.applicationId.value = newId();
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const applicationId = form.applicationId.value.trim();
  const data = await api('/runWorkflow', { applicationId, applicantName: form.applicantName.value.trim() });
  show($('apply-result'), data);
  if (!data.error) selected = submittedId = applicationId;
});

// ---- Reviewer: Approve / Reject send the Update --------------------------------
// One click listener on the table body, so it survives the list re-rendering.
$('list').addEventListener('click', async (e) => {
  const target = e.target as HTMLElement;
  const row = target.closest('tr');
  if (!row) return;
  const applicationId = row.dataset.id!;
  const decision = target.dataset.decision; // APPROVE or REJECT, only on the buttons
  if (target.dataset.vendor) {
    // Plays the KYC vendor: its webhook says the check is done.
    show($('review-result'), await api('/kycWebhook', { applicationId }));
  } else if (decision) {
    // The answer is synchronous: either the handler's message, or the validator's error.
    const data = await api('/submitReview', {
      applicationId,
      decision,
      reviewerId: REVIEWER_ID,
      reason: $<HTMLInputElement>('reason').value.trim(),
    });
    show($('review-result'), data);
  }
  selected = applicationId;
});

// ---- Polling ----------------------------------------------------------------------
let lastList = '';
async function refreshList() {
  const rows: any[] = await api('/listWorkflows');
  const html = rows
    .map(
      (r) => `<tr data-id="${esc(r.applicationId)}" class="${r.applicationId === selected ? 'selected' : ''}">
        <td>${esc(r.applicationId)}</td>
        <td>${esc(r.applicantName)}</td>
        <td><span class="badge ${esc(r.onboardingStatus)}">${esc(r.onboardingStatus)}</span></td>
        <td>${
          r.onboardingStatus === 'AWAITING_REVIEW'
            ? '<button data-decision="APPROVE">Approve</button><button class="reject" data-decision="REJECT">Reject</button>'
            : r.onboardingStatus === 'KYC_CHECKING'
              ? '<button data-vendor="1">Vendor responds</button>'
              : ''
        }</td>
      </tr>`,
    )
    .join('');
  // Only touch the DOM when something changed, so a click is never lost mid-render.
  if (html !== lastList) $('list').innerHTML = lastList = html;
}

async function refreshStatus() {
  if (!selected) return;
  $('status-id').textContent = selected;
  const s = await api('/runQuery', { applicationId: selected });
  if (s.error) {
    $('status').textContent = s.error;
    return;
  }
  $('status').innerHTML = `<span class="badge ${esc(s.status)}">${esc(s.status)}</span>
    &nbsp; risk ${esc(s.riskScore ?? '-')} &nbsp; reviewer ${esc(s.reviewer ?? '-')}`;
  $('audit').innerHTML = s.audit
    .map((a: any) => `<tr><td>${esc(a.at.slice(11, 19))}</td><td>${esc(a.status)}</td><td>${esc(a.detail)}</td></tr>`)
    .join('');
}

setInterval(() => {
  refreshList().catch(console.error);
  refreshStatus().catch(console.error);
}, 1000);
