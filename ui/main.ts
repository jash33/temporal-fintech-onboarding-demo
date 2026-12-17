// The demo page. Plain TypeScript, no framework: it calls the Hono server
// (src/server.ts) and polls it once a second, like Temporal's money-transfer demo.
import { fakerEN_US as faker } from '@faker-js/faker';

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

let selected = ''; // the application whose details are showing

// ---- Header: which namespace we're talking to --------------------------------
api('/serverinfo').then((info) => {
  const a = $<HTMLAnchorElement>('server');
  a.textContent = "Ops view ↗"; // the Temporal UI for this namespace, for the presenter
  a.title = info.namespace;
  a.href = info.url;
});

// ---- Applicant: each click starts one workflow ----------------------------------
// The name (from Faker) and the ID are made up here, in the page: randomness
// stays out of workflow code, which must be deterministic.
const form = $<HTMLFormElement>('apply');

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const app = {
    // Every ID can be used once per namespace, so make one that won't repeat.
    applicationId: `a-${crypto.randomUUID().slice(0, 8)}`,
    applicantName: `${faker.person.firstName()} ${faker.person.lastName()}`,
  };
  const data = await api('/runWorkflow', app);
  show($('apply-result'), data);
  if (data.error) return;
  remember({ ...app, onboardingStatus: 'SUBMITTED' }); // show it right away, on top
  selected = app.applicationId;
  renderList();
});

// ---- Reviewer: Approve / Reject send the Update ----------------------------------
// One click listener on the table body, so it survives the list re-rendering.
$('list').addEventListener('click', async (e) => {
  const target = e.target as HTMLElement;
  const row = target.closest('tr');
  if (!row) return;
  const applicationId = row.dataset.id!;
  const decision = target.dataset.decision; // APPROVE or REJECT, only on the buttons
  if (target.dataset.vendor || decision) {
    // Hide this row's buttons until its status moves on, so it can't be clicked twice.
    clicked.add(applicationId);
    renderList();
    const data = target.dataset.vendor
      ? await api('/simulateKycWebhook', { applicationId }) // plays the KYC vendor's webhook: a Signal, stored even with no worker up
      : await api('/submitReview', { applicationId, decision }); // synchronous: the handler's message, or the validator's error
    show($('review-result'), data);
    // A webhook can be sent again (vendors redeliver), so its button comes back.
    if (data.error || target.dataset.vendor) clicked.delete(applicationId);
  }
  selected = applicationId;
});

// ---- Polling ----------------------------------------------------------------------
// Temporal's list (visibility) is eventually consistent: for a second or two after
// a change, a poll can miss a new application or return its previous status. So
// the page keeps every application it has seen, and a status only ever moves forward.
type Row = { applicationId: string; applicantName: string; onboardingStatus: string };
const ORDER = ['SUBMITTED', 'KYC_CHECKING', 'AWAITING_REVIEW', 'APPROVED', 'ACTIVATING', 'ACTIVE', 'REJECTED', 'EXPIRED'];
const known = new Map<string, Row>(); // newest first
const clicked = new Set<string>(); // rows whose button was just clicked

function remember(r: Row) {
  const old = known.get(r.applicationId);
  if (old && ORDER.indexOf(r.onboardingStatus) < ORDER.indexOf(old.onboardingStatus)) return; // stale read
  if (old && old.onboardingStatus !== r.onboardingStatus) clicked.delete(r.applicationId);
  if (old) Object.assign(old, r);
  else {
    const rest = [...known.entries()];
    known.clear();
    known.set(r.applicationId, r);
    rest.forEach(([k, v]) => known.set(k, v));
  }
}

let lastList = '';
function renderList() {
  const html = [...known.values()]
    .map(
      (r) => `<tr data-id="${esc(r.applicationId)}" class="${r.applicationId === selected ? 'selected' : ''}">
        <td>${esc(r.applicationId)}</td>
        <td>${esc(r.applicantName)}</td>
        <td><span class="badge ${esc(r.onboardingStatus)}">${esc(r.onboardingStatus)}</span></td>
        <td>${
          clicked.has(r.applicationId)
            ? '<span class="muted">Sending…</span>'
            : r.onboardingStatus === 'AWAITING_REVIEW'
            ? '<button data-decision="APPROVE">Approve</button><button class="reject" data-decision="REJECT">Reject</button>'
            : r.onboardingStatus === 'KYC_CHECKING'
              ? '<button data-vendor="1">Send KYC webhook</button>'
              : ''
        }</td>
      </tr>`,
    )
    .join('');
  // Only touch the DOM when something changed, so a click is never lost mid-render.
  if (html !== lastList) $('list').innerHTML = lastList = html;
}

async function refreshList() {
  const rows: Row[] = await api('/listWorkflows');
  rows.reverse().forEach((r) => r.onboardingStatus && remember(r)); // oldest first, so the newest ends up on top
}

async function refreshStatus() {
  if (!selected) return;
  $('status-id').textContent = selected;
  const s = await api('/runQuery', { applicationId: selected });
  if (s.error) {
    $('status').textContent = s.error;
    return;
  }
  // The Query reads the workflow itself, so it is always current: use it for this row too.
  const row = known.get(selected);
  if (row) remember({ ...row, onboardingStatus: s.status });
  $('status').innerHTML = `<span class="badge ${esc(s.status)}">${esc(s.status)}</span>
    &nbsp; risk ${esc(s.riskScore ?? '-')}`;
  $('audit').innerHTML = s.audit
    .map((a: any) => `<tr><td>${esc(a.at.slice(11, 19))}</td><td>${esc(a.status)}</td><td>${esc(a.detail)}</td></tr>`)
    .join('');
}

// One poll at a time per loop, so a slow response can never land after a newer one.
// Two loops: the Query needs a worker and the list doesn't, so with every worker
// down the list keeps updating while the Query waits.
async function pollList() {
  await refreshList().catch(console.error);
  renderList();
  setTimeout(pollList, 1000);
}
async function pollStatus() {
  await refreshStatus().catch(console.error);
  renderList();
  setTimeout(pollStatus, 1000);
}
pollList();
pollStatus();
