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

let selected = ''; // the application whose status panel is showing

// ---- Header: which namespace we're talking to --------------------------------
api('/serverinfo').then((info) => {
  const a = $<HTMLAnchorElement>('server');
  a.textContent = "Ops view ↗"; // the Temporal UI for this namespace, for the presenter
  a.title = info.namespace;
  a.href = info.url;
});

// ---- Applicants: start a batch of workflows -------------------------------------
// One workflow per application. Names (from Faker) and IDs are made up here, in the
// page: the randomness stays out of workflow code, which must be deterministic.
const form = $<HTMLFormElement>('apply');
const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)];
type Applicant = { applicationId: string; applicantName: string };
let lastBatch: Applicant[] = [];

function makeBatch(count: number): Applicant[] {
  // Every ID can be used once per namespace, so make IDs that won't repeat.
  // The last character is a random hex digit: the mock KYC vendor flags 0, 9, a and b.
  const stamp = Date.now().toString(36);
  return Array.from({ length: count }, (_, i) => ({
    applicationId: `a-${stamp}-${i + 1}${pick([...'0123456789abcdef'])}`,
    applicantName: faker.person.fullName(),
  }));
}

async function submit(batch: Applicant[]) {
  // Each start is its own call; Temporal rejects an ID that was already used.
  const results = await Promise.all(batch.map((a) => api('/runWorkflow', a)));
  const dupes = results.filter((r) => /duplicate/.test(r.message ?? '')).length;
  const errors = results.filter((r) => r.error);
  const started = batch.filter((_, i) => !results[i].error && !/duplicate/.test(results[i].message ?? ''));
  [...started].reverse().forEach((a) => remember({ ...a, onboardingStatus: "SUBMITTED" })); // show them right away, first on top
  if (started.length) selected = started[0].applicationId;
  show($('apply-result'), {
    error: errors.length ? errors.map((r) => r.error).join('; ') : undefined,
    message: started.length
      ? `Submitted ${started.length} applications`
      : `${dupes} applications were already submitted: duplicates ignored`,
  });
  renderList();
}

// The slider's value, shown next to it.
const count = $<HTMLInputElement>('count');
count.addEventListener('input', () => ($('count-value').textContent = count.value));

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  lastBatch = makeBatch(Math.min(10, Math.max(1, Number(count.value) || 1)));
  await submit(lastBatch);
  $<HTMLButtonElement>('again').disabled = false;
});

// Sends the same IDs again, to show Temporal ignoring the duplicates.
$('again').addEventListener('click', () => submit(lastBatch));

// ---- Reviewer: Approve / Reject send the Update --------------------------------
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
      ? await api('/kycWebhook', { applicationId }) // plays the KYC vendor: its webhook says the check is done
      : await api('/submitReview', { applicationId, decision }); // synchronous: the handler's message, or the validator's error
    show($('review-result'), data);
    if (data.error) clicked.delete(applicationId);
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
              ? '<button data-vendor="1">Trigger webhook response from vendor</button>'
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

// One poll at a time, so a slow response can never land after a newer one.
async function poll() {
  await Promise.all([refreshList(), refreshStatus()]).catch(console.error);
  renderList();
  setTimeout(poll, 1000);
}
poll();
