// Acme Employee Portal. Plain modules, no build step.

import { OTHER_SESSION, tokens, claimsOf, idClaims, startStep, handleCallback, signOut, forget } from './auth.js';

const app = document.getElementById('app');
let config;
let state = {};
let dockReady = Promise.resolve();

// --- Small helpers ------------------------------------------------------------------------

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// h`...` escapes every value except markup this file built itself and marked with raw(). Data from a
// server is never trusted, even if it looks like { html: ... }.
class Raw {
  constructor(html) { this.html = String(html); }
}
const raw = (html) => new Raw(html);
const h = (strings, ...values) => strings.reduce((out, s, i) => out + s + (i < values.length ? (values[i] instanceof Raw ? values[i].html : esc(values[i])) : ''), '');
const trace = () => `t-${crypto.getRandomValues(new Uint16Array(1))[0].toString(16).padStart(4, '0')}`;
const fmt = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const fmtRange = (a, b) => (a === b ? fmt(a) : `${fmt(a)} to ${fmt(b)}`);
const ago = (isoTime) => {
  const mins = Math.round((Date.now() - new Date(isoTime).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  if (mins < 60 * 24) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
};

// Screen readers hear updates through one polite live region outside #app, so re-rendering a page
// stays silent. Clearing it first and setting the text a frame later makes a repeated message read again.
// Only the signed-in portal speaks here: a chat reply that lands after the sign-in expired must not
// talk over the sign-in page, which says its message through focus (see focusHeading).
function announce(text) {
  const status = document.getElementById('status');
  if (!status || !document.getElementById('shell')) return;
  status.textContent = '';
  requestAnimationFrame(() => { status.textContent = text; });
}

function toast(text) {
  document.querySelector('.toast')?.remove(); // one at a time, so two never sit on top of each other
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), 2600);
  announce(text);
}

// The rows the open page showed last time: a key per row and a version that changes with the record
// (its status, say). A re-render marks rows that are new or changed, so people watching see what the
// agent just did. Opening a page, or another person signing in, only records what is there. Only the
// open page is kept, so this never grows past one page of rows.
let shown = { sub: null, page: null, rows: null };

// Every refreshMain() takes the next turn, and only the newest one draws. A page that finishes loading
// after a newer render started draws nothing and leaves `shown` alone, so a slow Leave load never covers
// IT help opened meanwhile, and of two loads of one page the later-started one is what shows.
let turns = 0;

// Called as a page starts to render, before it loads anything, so a page that then fails to load still
// counts as opened: going back to the previous page starts over instead of marking what changed meanwhile.
// refreshMain() calls the renderer right after taking a turn, so the turn read here is that render's.
function openRows(page) {
  if (shown.sub !== state.me.sub || shown.page !== page) shown = { sub: state.me.sub, page, rows: null };
  return { turn: turns, view: currentView() };
}

// Called with what openRows returned and the rows about to be drawn; returns the keys of those that are
// new or changed. Returns null when a newer render started or the address moved to another page: the
// caller then draws nothing.
function freshRows(opened, entries) {
  if (opened.turn !== turns || opened.view !== currentView() || !document.getElementById('main')) return null;
  const before = shown.rows;
  shown.rows = new Map(entries);
  if (!before) return new Set();
  return new Set([...shown.rows].filter(([key, version]) => before.get(key) !== version).map(([key]) => key));
}

// Scrolls the first marked row into view when it is off-screen, inside #main only (scrollIntoView
// could also move the document), then drops the marks a few seconds later. The wash fades sooner by
// itself; with reduced motion it holds still, so this is what ends it. Someone typing in the page's
// form keeps their place: the rows are still marked, but the page doesn't scroll.
function showFresh(main) {
  const rows = main.querySelectorAll('.fresh');
  if (!rows.length) return;
  const view = main.getBoundingClientRect();
  const row = rows[0].getBoundingClientRect();
  const margin = 16;
  let by = 0; // the least scrolling that shows the whole row, like block: 'nearest'
  if (row.top < view.top + margin) by = row.top - view.top - margin;
  else if (row.bottom > view.bottom - margin) by = Math.min(row.bottom - view.bottom + margin, row.top - view.top - margin);
  if (by && !main.contains(document.activeElement)) main.scrollBy({ top: by, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  setTimeout(() => rows.forEach((r) => r.classList.remove('fresh')), 5000);
}

// Writes a page into #main. When the same page draws again (after an agent reply, say), what the person
// typed in its forms stays, and so does the focus if it was in one of their fields. Opening a page goes
// through the Loading placeholder first, so it always starts with empty forms.
function drawMain(html) {
  const main = document.getElementById('main');
  const kept = [...main.querySelectorAll('form[id]')].map((form) => [form.id, [...form.elements].filter((el) => el.name).map((el) => [el.name, el.value])]);
  const was = document.activeElement;
  const focus = was?.name && was.form?.id && main.contains(was) ? { form: was.form.id, name: was.name, start: was.selectionStart, end: was.selectionEnd } : null;
  main.innerHTML = html;
  for (const [id, values] of kept) {
    const form = main.querySelector(`form[id="${id}"]`);
    for (const [name, value] of form ? values : []) if (form.elements[name]) form.elements[name].value = value;
  }
  const field = focus && main.querySelector(`form[id="${focus.form}"]`)?.elements[focus.name];
  if (field) {
    field.focus({ preventScroll: true });
    if (focus.start != null) field.setSelectionRange(focus.start, focus.end); // text fields only; a date field has none
  }
  return main;
}

class ApiError extends Error {
  constructor(status, body) {
    super(body.message ?? body.error ?? `HTTP ${status}`);
    this.status = status;
    this.trace = body.trace;
    this.serverMessage = typeof body.message === 'string' ? body.message : ''; // what the server said, if anything
  }
}

// What a failed action tells the person. A server's own refusal of the request, a 4xx with a message
// such as "LV-2102 is already approved.", reads as it is. Everything else gets one plain sentence:
// sign-in and permission refusals (401, 403), server and network failures, a bare error code, and any
// text that reads like the machinery ("HTTP 502", "missing leave:approve").
function friendlyError(err, fallback = "That didn't work. Try again in a moment.") {
  const said = err?.serverMessage ?? '';
  const refused = err?.status >= 400 && err.status < 500 && err.status !== 401 && err.status !== 403;
  return refused && said && !/^HTTP /.test(said) && !/\bmissing [\w-]+[:.]\w/.test(said) ? said : fallback;
}

const TOKEN_FOR = { '/hr/api': 'hr', '/it/api': 'it', '/agent': 'chat' };
async function api(base, path, { method = 'GET', body, traceId } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${state.tokens[TOKEN_FOR[base]]}`,
      'x-trace-id': traceId ?? trace(),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && base !== '/agent') {
    forget();
    renderWelcome('Your sign-in expired. Sign in again.');
    throw new ApiError(401, data);
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// --- People and agents in the chain of hands ----------------------------------------------

// The signed-in person's own first name, or the first word of the name a record carries.
const firstName = (sub, name) => (sub === state.me?.sub ? state.me.first : String(name ?? sub).split(' ')[0]);

// by: actor IDs, current actor first. forSub: the person they act for, or null; forName: that person's name.
// Several actors read "IT Agent via HR Agent": the first does the work, through the ones after it.
// Only the last one points at the person, so the ribbon never reads as one agent handing to the next.
// An actor the portal has no name for shows as "Another agent", never by its ID.
function chain(by, forSub, { label, forName } = {}) {
  const hands = (by ?? []).filter(Boolean).map((id) => (Object.hasOwn(config.agents, id) ? config.agents[id] : { name: 'Another agent', cls: 'other' }));
  const who = hands.map((a) => a.name).join(' via ');
  const said = forSub ? `${who}, for ${firstName(forSub, forName)}` : `${who} on its own`;
  const ribbon = hands.map((a) => h`<span class="hand ${a.cls}">${a.name}</span>`).join('<span class="via">via</span>');
  const tail = forSub ? h`<span class="for"><span class="word">for</span> ${firstName(forSub, forName)}</span>` : '<span class="own">on its own</span>';
  return h`<span class="chain" role="img" aria-label="${label ?? said}">${raw(ribbon)}${raw(tail)}</span>`;
}

// The agent ID for 'hr' or 'it', from the names the portal was given.
const agentId = (cls) => Object.keys(config.agents).find((id) => config.agents[id].cls === cls);

// The chain on a record, when an agent was involved; nothing when the person did it themselves.
function agentChain(part, personSub, personName) {
  return part?.chain?.length ? chain(part.chain, personSub, { forName: personName }) : '';
}

// --- Sign-in ------------------------------------------------------------------------------

// The signed-out page: the sign-in on the left, what the portal holds on the right. Signing in and a
// sign-in that didn't finish draw the same page, so it keeps its shape between the redirects.
// action: the button, or the signing-in line in its place.
function signInPage({ heading = 'Acme Employee Portal', lede = true, error = '', action }) {
  return h`
    <div class="welcome">
      <main class="signin">
        <div class="brand"><img src="/assets/acme.svg" alt=""> Acme</div>
        <div class="signin-body">
          <h1 tabindex="-1"${raw(error ? ' aria-describedby="signin-error"' : '')}>${heading}</h1>
          ${raw(lede ? '<p class="lede">Your leave, IT help and the HR Agent, in one place.</p>' : '')}
          ${raw(error ? h`<p class="error-box" id="signin-error">${error}</p>` : '')}
          ${raw(action)}
          <p class="signin-help">Trouble signing in? Contact the IT service desk.</p>
        </div>
      </main>
      ${raw(aboutPortal())}
    </div>`;
}

// A sign-in message is read with the heading it describes, when focus moves there: a live region or a
// role="alert" drawn while the page loads is not read reliably. The next Tab reaches the button.
function focusHeading() {
  app.querySelector('.signin h1').focus();
}

function renderWelcome(error) {
  // Several requests can find the sign-in expired at once. The page and its message show once.
  if (error && app.querySelector('.signin .error-box')?.textContent === error) return;
  document.title = 'Sign in · Acme';
  app.innerHTML = signInPage({ error, action: '<button class="btn primary signin-btn" id="signin">Sign in with your Acme account</button>' });
  document.getElementById('signin').onclick = () => startStep(config, 0);
  if (error) focusHeading();
}

// Leave and IT help in the HR Agent icon's form, a filled circle with a white line glyph, in a neutral
// slate (set in app.css). The HR Agent keeps its own purple, as everywhere in the portal.
const FEATURE_ICON = {
  leave: '<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><circle cx="32" cy="32" r="32" fill="currentColor"/><g fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round"><circle cx="32" cy="32" r="7"/><path d="M32 15v5M32 44v5M15 32h5M44 32h5M20 20l3.5 3.5M40.5 40.5 44 44M20 44l3.5-3.5M40.5 23.5 44 20"/></g></svg>',
  it: '<svg viewBox="0 0 64 64" aria-hidden="true" focusable="false"><circle cx="32" cy="32" r="32" fill="currentColor"/><g fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"><rect x="17" y="18" width="30" height="21" rx="4"/><path d="M32 39v7M25 46h14"/></g></svg>',
  hr: '<img src="/assets/hr-agent.svg" alt="">',
};

// What the portal holds, beside the sign-in.
function aboutPortal() {
  const rows = [
    [FEATURE_ICON.leave, 'Leave', "Your balance, new requests, and your team's requests if you manage people."],
    [FEATURE_ICON.it, 'IT help', 'Service status and your tickets.'],
    [FEATURE_ICON.hr, 'HR Agent', 'Ask in plain words. It works on your leave and tickets only after you approve.'],
  ];
  return h`
    <aside class="features" aria-labelledby="in-portal">
      <h2 class="sr-only" id="in-portal">In the portal</h2>
      <ul role="list">${raw(rows.map(([icon, name, text]) => h`<li><span class="icon">${raw(icon)}</span><div><h3>${name}</h3><p>${text}</p></div></li>`).join(''))}</ul>
    </aside>`;
}

// Signing in, or a sign-in that didn't finish when there is an error.
function renderCollecting(error) {
  if (!error) {
    document.title = 'Signing in · Acme';
    if (app.querySelector('.signing')) return; // already showing; drawing again would restart the spinner
    app.innerHTML = signInPage({ action: '<p class="signing"><span class="spinner" aria-hidden="true"></span>Signing you in…</p>' });
    return;
  }
  // Someone else's sign-in session is still in this browser: the identity server keeps it when another
  // person signs in, so it has to end before this person can get the rest of their tokens.
  const other = error === OTHER_SESSION;
  const message = other ? 'Another person is signed in to Acme in this browser. Sign them out, then sign in as yourself.' : error;
  document.title = "Sign-in didn't finish · Acme";
  app.innerHTML = signInPage({
    heading: "Sign-in didn't finish",
    lede: false,
    error: message,
    action: h`<button class="btn primary signin-btn" id="again">${other ? 'Sign out the other person' : 'Sign in again'}</button>`,
  });
  document.getElementById('again').addEventListener('click', () => (other ? signOut(config) : startStep(config, 0)));
  focusHeading();
}

// --- The signed-in shell ------------------------------------------------------------------

// Managers' portal tokens carry leave:approve; their role also holds the agent's team permissions.
const isManager = () => state.scopes.hr.has('leave:approve');

function roleOf() {
  if (isManager()) return 'Manager';
  if (!state.scopes.chat.has('agent:access')) return 'Intern';
  return 'Employee';
}

const VIEWS = {
  '/leave': { title: 'Leave', render: () => renderLeave() },
  '/it-help': { title: 'IT help', render: () => renderIt() },
  '/agents': { title: 'Agents', render: () => renderAgents() },
};
const currentView = () => (VIEWS[location.pathname] ? location.pathname : '/leave');

// Built once per sign-in. Later calls only show the current page, so the HR Agent panel keeps its chat,
// size and focus.
function renderShell() {
  if (document.getElementById('shell')) {
    showView();
    return;
  }
  const view = currentView();
  app.innerHTML = h`
    <div class="shell" id="shell">
      <header class="topbar">
        <div class="brand"><img src="/assets/acme.svg" alt="Acme"><span class="brand-name" aria-hidden="true">Acme</span></div>
        <nav aria-label="Sections">
          ${raw(Object.entries(VIEWS).map(([path, v]) => h`<a href="${path}" data-nav ${raw(view === path ? 'aria-current="page"' : '')}>${v.title}</a>`).join(''))}
        </nav>
        <div class="me">
          <button class="btn small dock-toggle" id="dock-toggle" aria-controls="dock" aria-expanded="false"><img src="/assets/hr-agent.svg" alt=""><span class="dock-toggle-label">HR Agent</span>${raw(BADGE)}</button>
          <div class="who"><div class="name">${state.me.name}</div><div class="role">${roleOf()}</div></div>
          <button class="btn small" id="signout">Sign out</button>
        </div>
      </header>
      <main id="main"><p class="muted">Loading</p></main>
      <div class="resizer" id="dock-resize" role="separator" aria-orientation="vertical" aria-controls="dock" aria-label="Resize the HR Agent panel" tabindex="0"><span class="grip"></span></div>
      <aside class="dock" id="dock" aria-label="HR Agent">
        <div class="dock-rail"><button class="rail-open" id="dock-expand" title="Expand HR Agent"><img src="/assets/hr-agent.svg" alt=""><span class="sr-only">Expand HR Agent</span>${raw(BADGE)}</button></div>
        <div class="dock-panel" id="dock-panel"></div>
      </aside>
    </div>`;
  document.querySelectorAll('[data-nav]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    if (a.getAttribute('href') !== location.pathname) history.pushState({}, '', a.getAttribute('href'));
    uncoverPage();
    showView();
  }));
  document.getElementById('signout').onclick = async () => {
    // Ask the HR agent to drop this person's approvals and refresh tokens before the sign-in session ends.
    if (state.scopes.chat?.has('agent:access')) await api('/agent', '/disconnect', { method: 'POST', body: {} }).catch(() => {});
    sessionStorage.removeItem(CHAT_KEY);
    signOut(config);
  };
  document.getElementById('dock-toggle').onclick = () => {
    const open = !dockShown();
    setDock(open, { focus: open });
  };
  document.getElementById('dock-expand').onclick = () => setDock(true, { focus: true });
  wireResizer(document.getElementById('dock-resize'));
  applyDock();
  // The header shows right away, so the panel can be collapsed or closed while the agent loads.
  fillPanel(h`<div class="dock-head">${raw(agentHeader())}</div><div></div><div></div>`);
  showView();
  dockReady = refreshDockSession();
}

// Shows the page for the current address. Only the page changes: the header and the panel stay.
function showView() {
  const view = currentView();
  document.querySelectorAll('[data-nav]').forEach((a) => {
    if (a.getAttribute('href') === view) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  document.title = `${VIEWS[view].title} · Acme`;
  const main = document.getElementById('main');
  main.innerHTML = '<p class="muted">Loading</p>';
  main.scrollTop = 0;
  return refreshMain();
}

// Re-reads the page behind the dock, so work the agent did shows up without a reload. Each call takes a
// new turn; a render that a newer one overtook draws nothing, not even its error (see openRows).
function refreshMain() {
  const turn = ++turns;
  return VIEWS[currentView()].render().catch((err) => {
    if (turn === turns) showMainError(err);
  });
}

function showMainError(err) {
  const main = document.getElementById('main');
  if (err.status === 401 || !main) return;
  main.innerHTML = h`<div class="page"><p class="error-box">${friendlyError(err, "This page couldn't load. Try again in a moment.")}</p></div>`;
}

// --- Leave --------------------------------------------------------------------------------

function balanceStrip(b, year) {
  const cells = [];
  for (let i = 0; i < b.entitlement; i += 1) {
    cells.push(i < b.used ? 'used' : i < b.used + b.pending ? 'pending' : '');
  }
  return h`
    <div class="balance">
      <span class="year">${year}</span>
      <div class="days" role="img" aria-label="${b.used} used, ${b.pending} pending, ${b.available} of ${b.entitlement} available">${raw(cells.map((c) => `<span class="${c}"></span>`).join(''))}</div>
      <span class="left">${b.available} of ${b.entitlement} left</span>
    </div>`;
}

async function renderLeave() {
  const opened = openRows('leave');
  const manager = isManager();
  const traceId = trace(); // one trace for the whole page load
  const [me, mine, holidays, team] = await Promise.all([
    api('/hr/api', '/me', { traceId }),
    api('/hr/api', '/me/leaves', { traceId }),
    api('/hr/api', '/holidays', { traceId }),
    manager ? api('/hr/api', '/team/leaves', { traceId }) : Promise.resolve(null),
  ]);
  const thisYear = me.balance.annual.year;
  // Status is the version: a decision or a withdrawal marks the row again.
  const fresh = freshRows(opened, [...mine.map((l) => [`mine ${l.id}`, l.status]), ...(team ?? []).map((l) => [`team ${l.id}`, l.status])]);
  if (!fresh) return; // a newer render draws
  const main = drawMain(h`
    <div class="page">
      <div class="page-head"><h1>Leave</h1></div>

      <section class="block" aria-labelledby="bal">
        <div class="block-head"><h2 id="bal">Annual leave</h2><div class="legend"><span><i class="used"></i>Taken</span><span><i class="pending"></i>Requested</span><span><i></i>Left</span></div></div>
        <div class="balances">${raw(balanceStrip(me.balance.annual, thisYear))}${raw(balanceStrip(me.nextYearBalance.annual, thisYear + 1))}</div>
      </section>

      <section class="block" aria-labelledby="req">
        <h2 id="req">Request leave</h2>
        <form class="form" id="leave-form">
          <input type="hidden" name="type" value="annual">
          <div class="row">
            <div class="field"><span id="type-label">Type</span>
              <div class="segmented" role="group" aria-labelledby="type-label">
                <button type="button" data-type="annual" aria-pressed="true">Annual</button>
                <button type="button" data-type="sick" aria-pressed="false">Sick</button>
              </div>
            </div>
            <label class="field">From<input type="date" name="start" required></label>
            <label class="field">To<input type="date" name="end" required></label>
          </div>
          <label class="field">Note<input name="note" placeholder="Optional"></label>
          <div class="plan" id="plan" hidden></div>
          <div class="actions"><button class="btn primary" id="submit-leave" disabled>Request leave</button><span class="muted small" id="leave-hint"></span></div>
        </form>
      </section>

      <section class="block" aria-labelledby="mine">
        <h2 id="mine">Requests</h2>
        <div class="list">${raw(mine.length ? mine.map((l) => leaveItem(l, false, fresh.has(`mine ${l.id}`))).join('') : '<p class="empty">No requests yet.</p>')}</div>
      </section>

      ${raw(team ? h`
      <section class="block" aria-labelledby="team">
        <h2 id="team">Team</h2>
        <div class="list">${raw(team.length ? team.map((l) => leaveItem(l, true, fresh.has(`team ${l.id}`))).join('') : '<p class="empty">Nothing from your team.</p>')}</div>
      </section>` : '')}

      <section class="block" aria-labelledby="hol">
        <h2 id="hol">Holidays</h2>
        <div class="holidays">${raw(holidays.slice(0, 6).map((d) => h`<div><b>${d.name}</b><span class="muted">${fmt(d.date)}</span></div>`).join(''))}</div>
      </section>
    </div>`);
  wireLeaveForm();
  showFresh(main);
  main.querySelectorAll('[data-withdraw]').forEach((b) => b.addEventListener('click', () => act(b, () => api('/hr/api', `/me/leaves/${b.dataset.withdraw}`, { method: 'DELETE' }), 'Withdrawn')));
  main.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => act(b, () => api('/hr/api', `/team/leaves/${b.dataset.id}/${b.dataset.decide}`, { method: 'POST', body: {} }), b.dataset.decide === 'approve' ? 'Approved' : 'Rejected')));
}

function leaveItem(l, asManager, fresh = false) {
  const filed = agentChain(l.filed, l.personId, l.personName);
  const decided = agentChain(l.decided, l.decided?.by, l.decidedByName);
  const canWithdraw = !asManager && ['pending', 'approved'].includes(l.status) && l.start > new Date().toISOString().slice(0, 10);
  return h`
    <div class="item${fresh ? ' fresh' : ''}">
      <div>
        <div class="title">${raw(asManager ? h`${l.personName}, ` : '')}${fmtRange(l.start, l.end)}</div>
        <div class="meta">${l.id}, ${l.workingDays} day${l.workingDays === 1 ? '' : 's'} ${l.type}${raw(l.note ? h`, "${l.note}"` : '')}</div>
      </div>
      <div class="who-did">${raw(filed ? h`<div class="by"><span>filed</span>${raw(filed)}</div>` : '')}${raw(decided ? h`<div class="by"><span>decided</span>${raw(decided)}</div>` : '')}</div>
      <div class="end">
        <span class="status ${esc(l.status)}">${l.status}</span>
        ${raw(canWithdraw ? h`<button class="btn small quiet" data-withdraw="${l.id}">Withdraw</button>` : '')}
        ${raw(asManager && l.status === 'pending' ? h`<button class="btn small" data-decide="reject" data-id="${l.id}">Reject</button><button class="btn small primary" data-decide="approve" data-id="${l.id}">Approve</button>` : '')}
      </div>
    </div>`;
}

async function act(button, fn, done) {
  button.disabled = true;
  try {
    await fn();
    toast(done);
    // Only the form that was sent starts over; anything typed elsewhere on the page stays.
    button.form?.reset();
    button.disabled = false;
    refreshMain();
  } catch (err) {
    button.disabled = false;
    if (err.status !== 401) toast(friendlyError(err)); // after a 401 the sign-in page already says why
  }
}

function wireLeaveForm() {
  const form = document.getElementById('leave-form');
  const planBox = document.getElementById('plan');
  const submit = document.getElementById('submit-leave');
  const hint = document.getElementById('leave-hint');
  const type = form.elements.type; // a form field, so a redraw of the page keeps the choice with the dates
  let seq = 0;

  const press = () => form.querySelectorAll('[data-type]').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.type === type.value)));
  form.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => {
    type.value = b.dataset.type;
    press();
    refresh();
  }));
  form.start.addEventListener('change', () => {
    if (!form.end.value || form.end.value < form.start.value) form.end.value = form.start.value;
    refresh();
  });
  form.end.addEventListener('change', () => refresh());

  // quiet: the page drew again with dates already filled in. The plan comes back without being read
  // out, so it doesn't talk over the agent reply that caused the redraw.
  async function refresh({ quiet = false } = {}) {
    const { start, end } = form;
    if (!start.value || !end.value) return;
    const mine = ++seq;
    try {
      const p = await api('/hr/api', `/me/plan?${new URLSearchParams({ start: start.value, end: end.value, type: type.value })}`);
      if (mine !== seq || !form.isConnected) return; // a newer plan was asked for, or the page re-rendered
      planBox.hidden = false;
      const hol = p.holidays.length ? ` Includes ${p.holidays.map((x) => x.name).join(' and ')}, not counted.` : '';
      planBox.innerHTML = h`
        <p class="sum">${p.workingDays} working day${p.workingDays === 1 ? '' : 's'}, ${p.balance.availableAfter} left afterwards.${hol}</p>
        <ul class="checks">${raw(p.checks.map((c) => h`<li class="${c.ok ? (c.warning ? 'warn' : '') : 'bad'}"><span class="sr-only">${c.ok ? (c.warning ? 'Note' : 'OK') : 'Problem'}: </span>${c.message}</li>`).join(''))}</ul>`;
      submit.disabled = !p.fits;
      hint.textContent = p.fits ? '' : 'Fix the marked item first.';
      // Read the new plan out: the page is no longer a live region, so a changed date would be silent.
      // The marks are CSS, so each check carries its word (OK, Note, Problem) in hidden text.
      if (!quiet) announce(`${planBox.innerText} ${hint.textContent}`.trim());
    } catch (err) {
      if (mine !== seq || !form.isConnected) return;
      planBox.hidden = false;
      planBox.innerHTML = h`<ul class="checks"><li class="bad"><span class="sr-only">Problem: </span>${friendlyError(err)}</li></ul>`;
      submit.disabled = true;
      if (!quiet) announce(friendlyError(err));
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await act(submit, () => api('/hr/api', '/me/leaves', { method: 'POST', body: { type: type.value, start: form.start.value, end: form.end.value, note: form.note.value } }), 'Leave requested');
  });

  // A fresh form has no dates, so this does nothing; a redrawn one gets its type and plan back.
  press();
  refresh({ quiet: true });
}

// --- IT help ------------------------------------------------------------------------------

// Service status and the catalog from the last full load, so following a resolver reads tickets only.
let itCache = null;
let itTimer = null;
let itPosting = false; // a new ticket is on its way: following waits, so the form isn't drawn again under it

async function renderIt({ follow = false } = {}) {
  const opened = openRows('it');
  const traceId = trace(); // one trace for the whole page load
  const [services, catalog, tickets] = follow && itCache
    ? [itCache.services, itCache.catalog, await api('/it/api', '/me/tickets', { traceId })]
    : await Promise.all([api('/it/api', '/status', { traceId }), api('/it/api', '/catalog', { traceId }), api('/it/api', '/me/tickets', { traceId })]);
  itCache = { services, catalog };
  if (follow && itPosting) return followResolvers(tickets); // a new ticket is on its way: draw after it
  const trouble = services.filter((s) => s.status !== 'operational').length;
  const fresh = freshRows(opened, tickets.map((t) => [t.id, `${t.status} ${t.updates.length} ${t.resolver?.state ?? ''} ${t.resolver?.lifespan ?? ''}`]));
  if (!fresh) return; // a newer render draws
  // The update lists the person opened stay open when the list is drawn again.
  const openUpdates = new Set([...document.querySelectorAll('#main details.updates[open]')].map((d) => d.dataset.ticket));
  const main = drawMain(h`
    <div class="page">
      <div class="page-head">
        <h1>IT help</h1>
        <p class="muted">${trouble ? `${trouble} service${trouble === 1 ? ' has' : 's have'} a problem right now.` : 'Every service is working.'}</p>
      </div>

      <section class="block services" aria-labelledby="svc">
        <h2 id="svc">Service status</h2>
        <div class="list">${raw(services.map((s) => h`
          <div class="item">
            <div class="title">${s.name}</div>
            <div class="meta">${s.note ?? `Working since ${ago(s.since)}.`}</div>
            <div class="end"><span class="status ${s.status}">${s.status}</span></div>
          </div>`).join(''))}</div>
      </section>

      <section class="block" aria-labelledby="new">
        <h2 id="new">Open a ticket</h2>
        <form class="form" id="ticket-form">
          <div class="row two">
            <label class="field">Category<select name="category">${raw(catalog.map((c) => h`<option value="${c.id}">${c.name}</option>`).join(''))}</select></label>
            <label class="field">Title<input name="title" required minlength="3" placeholder="In a few words"></label>
          </div>
          <label class="field">Details<textarea name="description" placeholder="Optional"></textarea></label>
          <div class="actions"><button class="btn primary">Open ticket</button></div>
        </form>
      </section>

      <section class="block" aria-labelledby="tix">
        <h2 id="tix">Tickets</h2>
        <div class="list">${raw(tickets.length ? tickets.map((t) => ticketItem(t, fresh.has(t.id))).join('') : '<p class="empty">No tickets yet.</p>')}</div>
      </section>
    </div>`);
  for (const d of main.querySelectorAll('details.updates')) if (openUpdates.has(d.dataset.ticket)) d.open = true;
  showFresh(main);
  followResolvers(tickets);
  const form = document.getElementById('ticket-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    act(form.querySelector('button'), async () => {
      itPosting = true;
      try {
        return await api('/it/api', '/me/tickets', { method: 'POST', body });
      } finally {
        itPosting = false;
      }
    }, 'Ticket opened');
  });
}

// While a resolver agent is on its way or works on one of the tickets, the list follows it: every 3
// seconds until it reports, then once more after its lifespan ends, when the IT server has asked the
// identity server.
function followResolvers(tickets) {
  clearTimeout(itTimer);
  const live = tickets.map((t) => t.resolver).filter((r) => r?.state === 'onboarding' || (r?.agentId && r.lifespan !== 'EXPIRED'));
  if (!live.length) return;
  const working = live.some((r) => !['resolved', 'unresolved', 'failed'].includes(r.state));
  const wait = working ? 3000 : Math.max(3000, Math.min(...live.map((r) => Date.parse(r.validUntil))) - Date.now() + 8000);
  itTimer = setTimeout(function tick() {
    if (currentView() !== '/it-help') return;
    if (document.hidden || itPosting) {
      itTimer = setTimeout(tick, 3000);
      return;
    }
    const turn = ++turns;
    renderIt({ follow: true }).catch((err) => {
      if (turn === turns) showMainError(err);
    });
  }, wait);
}

const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// The resolver agent onboarded for a ticket: who it is, what it is doing, and where its lifespan stands.
function resolverBy(r) {
  if (!r) return '';
  if (r.state === 'unavailable') return '<div class="by"><span>resolver</span><span class="muted small">none could be onboarded</span></div>';
  if (r.state === 'onboarding') return '<div class="by"><span>resolver</span><span class="muted small">Onboarding an agent</span></div>';
  const doing = { assigned: 'Starting', working: 'Working on it', resolved: 'Resolved it', unresolved: 'Left it for the IT team', failed: "Didn't finish" }[r.state] ?? r.state;
  const life = r.lifespan === 'EXPIRED' ? 'Expired' : `Lifespan ends ${clock(r.validUntil)}`;
  return h`<div class="by"><span>resolver</span><span class="chain" role="img" aria-label="${r.name}, on its own"><span class="hand resolver">${r.name}</span></span><span class="resolver-state">${doing}. <span class="${r.lifespan === 'EXPIRED' ? 'expired' : ''}">${life}</span></span></div>`;
}

function ticketItem(t, fresh = false) {
  const filed = agentChain(t.filed, t.personId, t.personName);
  return h`
    <div class="item${fresh ? ' fresh' : ''}">
      <div>
        <div class="title">${t.title}</div>
        <div class="meta">${t.id}, opened ${ago(t.createdAt)}</div>
        <details class="updates" data-ticket="${t.id}"><summary>${t.updates.at(-1).text}</summary><ol>${raw(t.updates.map((u) => h`<li>${u.text} <span class="muted">(${ago(u.at)})</span></li>`).join(''))}</ol></details>
      </div>
      <div class="who-did">${raw(filed ? h`<div class="by"><span>filed</span>${raw(filed)}</div>` : '')}${raw(resolverBy(t.resolver))}</div>
      <div class="end"><span class="status ${esc(t.status.replace(' ', '-'))}">${t.status}</span></div>
    </div>`;
}

// --- Agents -------------------------------------------------------------------------------

// Everything an agent did for this person, newest first, from the records the HR and IT servers keep.
function doneForMe(mine, team, tickets) {
  const me = state.me.sub;
  const rows = [];
  for (const l of mine) {
    if (l.filed?.chain?.length) rows.push({ key: `filed ${l.id}`, at: l.createdAt, by: l.filed.chain, what: h`Requested leave, ${fmtRange(l.start, l.end)}` });
  }
  for (const l of team) {
    if (l.decided?.chain?.length && l.decided.by === me) rows.push({ key: `decided ${l.id}`, at: l.decided.at, by: l.decided.chain, what: h`${l.status === 'rejected' ? 'Rejected' : 'Approved'} ${l.personName}'s leave, ${l.id}` });
  }
  for (const t of tickets) {
    if (t.filed?.chain?.length) rows.push({ key: `ticket ${t.id}`, at: t.createdAt, by: t.filed.chain, what: h`Opened ${t.id}, ${t.title}` });
  }
  return rows.sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

function agentCard(cls, { role, own, forYou, peer }) {
  return h`
    <article class="agent-card ${cls}">
      <header><img src="/assets/${cls}-agent.svg" alt=""><div><h2>${config.agents[agentId(cls)]?.name ?? ''}</h2><p class="muted small">${role}</p></div></header>
      <dl>
        <dt>On its own</dt><dd>${raw(own.map((t) => h`<span class="tag">${t}</span>`).join(''))}</dd>
        <dt>For you</dt><dd>${raw(forYou)}</dd>
        <dt>${peer.label}</dt><dd><span class="chain"><span class="hand ${peer.cls}">${config.agents[agentId(peer.cls)]?.name ?? ''}</span></span></dd>
      </dl>
    </article>`;
}

async function renderAgents() {
  const opened = openRows('agents');
  const traceId = trace(); // one trace for the whole page load
  const canChat = state.scopes.chat.has('agent:access');
  const [mine, team, tickets, session] = await Promise.all([
    api('/hr/api', '/me/leaves', { traceId }),
    isManager() ? api('/hr/api', '/team/leaves', { traceId }) : Promise.resolve([]),
    api('/it/api', '/me/tickets', { traceId }),
    canChat ? api('/agent', '/session', { traceId }).catch(() => null) : Promise.resolve(null),
  ]);
  const approvals = session?.approvals ?? {};
  const granted = Object.values(approvals).some((a) => a.granted);
  const noRole = '<span class="muted small">Not part of your role</span>';
  const down = '<span class="muted small">Can\'t be reached right now</span>';
  const itOnly = { it: approvals.it ?? { granted: false, permissions: [] } };
  const rows = doneForMe(mine, team, tickets);
  const fresh = freshRows(opened, rows.map((r) => [r.key, r.what])); // what the row says is its version
  if (!fresh) return; // a newer render draws
  const main = drawMain(h`
    <div class="page">
      <div class="page-head"><h1>Agents</h1></div>

      <div class="agents">
        ${raw(agentCard('hr', {
          role: 'Your assistant for leave and IT',
          own: ['Holidays and policy', 'IT questions'],
          // The HR Agent holds both approvals, so removing them sits with its chips.
          forYou: !canChat ? noRole : session ? h`${raw(accessChips(approvals))}${raw(granted ? '<button class="btn small" id="remove-access">Remove approvals</button>' : '')}` : down,
          peer: { label: 'Brings in', cls: 'it' },
        }))}
        ${raw(agentCard('it', {
          role: 'Works behind the HR Agent',
          own: ['Service status', 'Fixes'],
          forYou: !canChat ? noRole : session ? h`${raw(accessChips(itOnly))}<span class="muted small">through the HR Agent</span>` : down,
          peer: { label: 'Called by', cls: 'hr' },
        }))}
      </div>

      <section class="block" aria-labelledby="done">
        <h2 id="done">Done for you</h2>
        <div class="list">${raw(rows.length ? rows.map((r) => h`
          <div class="item activity${fresh.has(r.key) ? ' fresh' : ''}">
            ${raw(chain(r.by, state.me.sub))}
            <div class="title">${raw(r.what)}</div>
            <span class="muted small">${r.at ? ago(r.at) : ''}</span>
          </div>`).join('') : '<p class="empty">Nothing yet.</p>')}</div>
      </section>
    </div>`);
  showFresh(main);
  document.getElementById('remove-access')?.addEventListener('click', () => forgetApprovals('Approvals removed. The chat starts over.'));
}

// --- The HR agent dock ----------------------------------------------------------------------

const SUGGESTIONS = [
  'Which days are holidays in March?',
  'Book March 10 to 14 as annual leave',
  'Is the VPN down?',
  'My VPN keeps dropping. Raise a ticket for me.',
];
const MANAGER_SUGGESTIONS = ['What is pending for me?'];

const chat = { messages: [], session: null, busy: false, lastAsk: null, approving: null };
const CHAT_KEY = 'acme.chat';

function saveChat() {
  sessionStorage.setItem(CHAT_KEY, JSON.stringify({ sub: state.me.sub, messages: chat.messages, lastAsk: chat.lastAsk, approving: chat.approving, path: location.pathname }));
}

function loadChat() {
  const saved = JSON.parse(sessionStorage.getItem(CHAT_KEY) ?? 'null');
  if (saved?.sub !== state.me.sub) return null;
  chat.messages = saved.messages ?? [];
  chat.lastAsk = saved.lastAsk ?? null;
  chat.approving = saved.approving ?? null;
  return saved;
}

// Why the panel shows no chat: 'role' when the HR Agent isn't part of the person's role, 'down' when it
// can't be reached, null while it loads or once it answers.
let dockLocked = null;
let sessionReads = 0;

// Reads the HR Agent session again and redraws the panel: the chat when the agent answers, otherwise why
// it can't be used. Runs when the shell is built, when the person opens the panel or presses Try again
// while the agent can't be reached, and after anything that changes what they approved. Only the newest
// read draws, so a slow answer never replaces a newer one. Resolves to whether the agent answered.
async function refreshDockSession() {
  const read = ++sessionReads;
  let session;
  try {
    session = await api('/agent', '/session');
  } catch (err) {
    if (read !== sessionReads) return null; // outdated: a newer read decides
    chat.session = null;
    dockLocked = err.status === 403 ? 'role' : 'down';
    const notForRole = dockLocked === 'role';
    fillPanel(h`
      <div class="dock-head">${raw(agentHeader())}</div>
      <div class="locked">
        <div class="msg ${notForRole ? 'info' : 'notice'}">
          <b>${notForRole ? "The HR Agent isn't part of your role" : "The HR Agent can't be reached right now"}</b>
          ${raw(notForRole ? '<p>Leave and IT help work as usual.</p>' : '<div><button class="btn small" id="dock-retry">Try again</button></div>')}
          ${raw(traceLink(err.trace))}
        </div>
      </div>
      <div></div>`);
    setBadge(false);
    document.getElementById('dock-retry')?.addEventListener('click', retryDock);
    return false;
  }
  if (read !== sessionReads) return null;
  chat.session = session;
  dockLocked = null;
  drawDock();
  return true;
}

async function retryDock() {
  const answered = await refreshDockSession();
  if (answered) {
    // The button went with the message: carry on in the message box, unless the person moved on meanwhile.
    if (!document.activeElement || document.activeElement === document.body) focusPanel();
  } else if (answered === false && dockLocked === 'down') {
    toast("The HR Agent still can't be reached."); // the panel looks the same, so say it tried
  }
}

const ICONS = {
  collapse: '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><rect x="2.75" y="3.75" width="14.5" height="12.5" rx="2"/><path d="M12.25 3.75v12.5M6.5 7.75 8.75 10 6.5 12.25"/></svg>',
  close: '<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5.5 5.5l9 9M14.5 5.5l-9 9"/></svg>',
};
// Marks the rail and the header button while an approval waits for the person. Hidden until then.
const BADGE = '<span class="dock-badge" hidden><span class="sr-only">, an approval is waiting</span></span>';

// Collapse shows on a wide window, close on a narrow one; app.css picks the one that applies.
function agentHeader() {
  const granted = Object.values(chat.session?.approvals ?? {}).some((a) => a.granted);
  return h`
    <div class="agent-id">
      <img src="/assets/hr-agent.svg" alt="">
      <div><div class="name">HR Agent</div><div class="note">Leave, holidays and IT help</div></div>
      <div class="dock-actions">
        ${raw(granted ? '<button class="btn small quiet" id="dock-forget" title="Takes back what you approved and clears the chat">Remove approvals</button>' : '')}
        <button class="icon-btn dock-collapse" id="dock-collapse" aria-label="Collapse HR Agent" title="Collapse HR Agent">${raw(ICONS.collapse)}</button>
        <button class="icon-btn dock-close" id="dock-close" aria-label="Close HR Agent" title="Close HR Agent">${raw(ICONS.close)}</button>
      </div>
    </div>`;
}

// Replaces what the panel shows without moving the person: what they were typing stays, and focus
// stays on the same control when it is still there.
function fillPanel(html) {
  const panel = document.getElementById('dock-panel');
  if (!panel) return null; // signed out while the agent was answering
  const before = document.activeElement;
  const keep = panel.contains(before) ? before.id : '';
  const old = document.getElementById('ask');
  const draft = old ? { value: old.value, start: old.selectionStart, end: old.selectionEnd } : null;
  panel.innerHTML = html;
  const ask = document.getElementById('ask');
  if (ask && draft) ask.value = draft.value;
  if (keep) {
    document.getElementById(keep)?.focus({ preventScroll: true });
    if (keep === 'ask' && draft && document.activeElement === ask) ask.setSelectionRange(draft.start, draft.end);
  }
  document.getElementById('dock-collapse')?.addEventListener('click', () => setDock(false, { focus: true }));
  document.getElementById('dock-close')?.addEventListener('click', () => setDock(false, { focus: true }));
  document.getElementById('dock-forget')?.addEventListener('click', async () => {
    await forgetApprovals('Approvals removed. The chat starts over.');
    focusPanel(); // the button is gone with the approvals; carry on in the message box
  });
  return panel;
}

function setBadge(waiting) {
  document.querySelectorAll('.dock-badge').forEach((b) => { b.hidden = !waiting; });
}

// A quiet link the presenter uses to open this request in the log console. The trace ID stays in the
// link's accessible name, so it can still be read out.
function traceLink(id) {
  if (!id) return '';
  return h`<p class="trace"><a href="${config.logConsole}/?trace=${encodeURIComponent(id)}" target="_blank" rel="noopener" aria-label="View in log, trace ${id}">View in log</a></p>`;
}

// Set when the person sends something, so the reply's redraw may put them back in the message box.
let askAfterSend = false;

function drawDock() {
  saveChat();
  const s = chat.session;
  // No session: the panel says why (or is still loading) until a read succeeds, then shows this chat.
  if (!s) return;
  const approvals = accessChips(s.approvals);
  const suggestions = [...SUGGESTIONS, ...(isManager() ? MANAGER_SUGGESTIONS : [])];
  // Focus is free to take when nothing holds it (the control the person used was redrawn away) or it
  // is already in the message box; anywhere else, the person has moved on.
  const active = document.activeElement;
  const focusFree = !active || active === document.body || active.id === 'ask';
  const panel = fillPanel(h`
    <div class="dock-head">
      ${raw(agentHeader())}
      <div class="approvals"><span class="muted">Your approval</span>${raw(approvals)}</div>
    </div>
    <div class="messages" id="messages">
      ${raw(chat.messages.length ? chat.messages.map(messageHtml).join('') : h`
        <div class="msg agent"><div class="text">Hi ${state.me.first}. What can I do for you?</div></div>
        <div class="suggestions">${raw(suggestions.map((t) => h`<button data-suggest="${t}">${t}</button>`).join(''))}</div>`)}
      ${raw(chat.busy ? '<div class="msg agent"><div class="thinking">Working on it</div></div>' : '')}
    </div>
    <form class="composer" id="composer">
      <label class="sr-only" for="ask">Message the HR Agent</label>
      <textarea id="ask" rows="1" placeholder="Ask the HR Agent" ${raw(chat.busy ? 'disabled' : '')}></textarea>
      <button class="btn primary" ${raw(chat.busy ? 'disabled' : '')}>Send</button>
    </form>`);
  if (!panel) return;
  setBadge(chat.messages.some((m) => m.approval && !m.approved));
  const list = document.getElementById('messages');
  list.scrollTop = list.scrollHeight;
  const ask = document.getElementById('ask');
  if (!chat.busy) {
    if (askAfterSend && focusFree && dockShown()) ask.focus({ preventScroll: true });
    askAfterSend = false;
  }
  ask.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      document.getElementById('composer').requestSubmit();
    }
  });
  document.getElementById('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ask.value.trim();
    if (!text) return;
    ask.value = ''; // sent, so the next redraw doesn't keep it as a draft
    askAfterSend = true;
    send(text);
  });
  panel.querySelectorAll('[data-suggest]').forEach((b) => b.addEventListener('click', () => {
    askAfterSend = true;
    send(b.dataset.suggest);
  }));
  panel.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', () => approve(b.dataset.approve, b.dataset.trace)));
  panel.querySelectorAll('[data-cancel-approval]').forEach((b) => b.addEventListener('click', () => cancelApproval(b.dataset.cancelApproval)));
}

// --- The HR agent panel's place on the page ---------------------------------------------------

// On a wide window the panel sits beside the page as an equal pane: the person can resize it or
// collapse it to a rail, and this browser remembers both. On a narrow window it covers the page, so it
// starts closed every time.
const DOCK_WIDTH_KEY = 'acme.dock.width';
const DOCK_OPEN_KEY = 'acme.dock.open';
const DOCK_DEFAULT = 42; // percent of the window
const DOCK_MAX = 60; // percent of the window
const DOCK_MIN_PX = 360;
const narrowWindow = window.matchMedia('(max-width: 980px)'); // the same width as in app.css

// Storage can be switched off; the panel then works the same and only forgets its layout.
function stored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function store(key, value) {
  try { localStorage.setItem(key, value); } catch { /* not remembered, nothing else changes */ }
}

const savedWidth = Number(stored(DOCK_WIDTH_KEY)); // 0 or NaN when missing or unreadable
const dockLayout = {
  width: savedWidth > 0 ? Math.min(savedWidth, DOCK_MAX) : DOCK_DEFAULT,
  open: stored(DOCK_OPEN_KEY) !== 'false',
  coverOpen: false, // the panel that covers the page on a narrow window
};

// The narrowest panel as a share of the window. The CSS clamp() holds the same limits, so the panel
// stays within them when the window is resized; these only keep the separator's numbers honest.
const minWidth = () => Math.min(DOCK_MAX, (DOCK_MIN_PX / window.innerWidth) * 100);
const clampWidth = (pct) => Math.min(DOCK_MAX, Math.max(minWidth(), pct));
const dockWidthCss = () => `clamp(${DOCK_MIN_PX}px, ${dockLayout.width}vw, ${DOCK_MAX}vw)`;
const dockShown = () => (narrowWindow.matches ? dockLayout.coverOpen : dockLayout.open);
let dockWasShown = false; // what applyDock last put on the page

// Puts the layout on the page. Runs again when the window crosses the narrow width.
// guardFocus: when focus was on a part of the panel (or the separator) that is now hidden, put it on the
// header's HR Agent button instead of losing it. setDock turns it off when it places focus itself.
function applyDock({ guardFocus = true } = {}) {
  const shell = document.getElementById('shell');
  if (!shell) return;
  const narrow = narrowWindow.matches;
  const sep = document.getElementById('dock-resize');
  const held = document.activeElement;
  const heldInDock = !!held && (document.getElementById('dock').contains(held) || held === sep);
  shell.classList.toggle('dock-collapsed', !narrow && !dockLayout.open);
  shell.classList.toggle('dock-open', narrow && dockLayout.coverOpen);
  shell.style.setProperty('--dock', dockWidthCss());
  const shown = dockShown();
  document.getElementById('dock-toggle').setAttribute('aria-expanded', String(shown));
  // The covering panel hides the page, so keyboard and screen reader users mustn't land on it either.
  document.getElementById('main').inert = narrow && dockLayout.coverOpen;
  sep.hidden = narrow || !dockLayout.open;
  syncResizer();
  // A hidden list can't scroll and shows again at the top, so a panel that shows again opens on the
  // newest messages, once it has its size.
  if (shown && !dockWasShown) {
    requestAnimationFrame(() => {
      const list = document.getElementById('messages');
      if (list && dockShown()) list.scrollTop = list.scrollHeight;
    });
  }
  dockWasShown = shown;
  if (guardFocus && heldInDock && !held.getClientRects().length) document.getElementById('dock-toggle').focus();
}

// Opens or hides the panel. focus: move focus where the person expects after using a control.
function setDock(open, { focus = false } = {}) {
  if (narrowWindow.matches) {
    dockLayout.coverOpen = open;
  } else {
    dockLayout.open = open;
    store(DOCK_OPEN_KEY, String(open));
  }
  applyDock({ guardFocus: !focus });
  if (focus) {
    if (open) focusPanel();
    else document.getElementById(narrowWindow.matches ? 'dock-toggle' : 'dock-expand').focus();
  }
  // Opened while the agent couldn't be reached: try it again. If it answers while the person is still on
  // the control opening put them on, move them on to the message box.
  if (open && dockLocked === 'down') {
    const at = focus ? document.activeElement?.id : '';
    refreshDockSession().then(() => {
      if (at && document.activeElement?.id === at) focusPanel();
    });
  }
}

// On a narrow window the panel covers the page. Moving to a page, by a section link or by back and
// forward, means the person wants to see it.
function uncoverPage() {
  if (narrowWindow.matches && dockLayout.coverOpen) setDock(false);
}

// Opening the panel puts the person in the message box, or on its first control when there is none.
function focusPanel() {
  const ask = document.getElementById('ask');
  if (ask && !ask.disabled) ask.focus();
  else document.getElementById(narrowWindow.matches ? 'dock-close' : 'dock-collapse')?.focus();
}

// The separator reports the panel's width as a share of the window: the same number the keys change.
function syncResizer() {
  const sep = document.getElementById('dock-resize');
  if (!sep) return;
  const now = Math.round(clampWidth(dockLayout.width));
  sep.setAttribute('aria-valuemin', String(Math.round(minWidth())));
  sep.setAttribute('aria-valuemax', String(DOCK_MAX));
  sep.setAttribute('aria-valuenow', String(now));
  sep.setAttribute('aria-valuetext', `${now}% of the window`);
}

function setWidth(pct, { save = true } = {}) {
  dockLayout.width = Math.round(clampWidth(pct) * 10) / 10;
  document.getElementById('shell')?.style.setProperty('--dock', dockWidthCss());
  syncResizer();
  if (save) store(DOCK_WIDTH_KEY, String(dockLayout.width));
}

// Drag, keys and double-click on the separator. Wired once, when the shell is built.
function wireResizer(sep) {
  const shell = document.getElementById('shell');
  let drag = null;
  sep.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault(); // don't start a text selection
    // Measured from where the drag starts, so grabbing the line off-centre doesn't make it jump.
    drag = { x: e.clientX, px: document.getElementById('dock').getBoundingClientRect().width };
    sep.setPointerCapture(e.pointerId);
    shell.classList.add('resizing');
  });
  sep.addEventListener('pointermove', (e) => {
    if (drag) setWidth(((drag.px + drag.x - e.clientX) / window.innerWidth) * 100, { save: false });
  });
  const stop = () => {
    if (!drag) return;
    drag = null;
    shell.classList.remove('resizing');
    store(DOCK_WIDTH_KEY, String(dockLayout.width));
  };
  sep.addEventListener('pointerup', stop);
  sep.addEventListener('pointercancel', stop);
  sep.addEventListener('lostpointercapture', stop);
  sep.addEventListener('keydown', (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return; // leave browser shortcuts such as Alt+Left alone
    const now = clampWidth(dockLayout.width);
    // The panel is on the right: moving the separator left makes it wider.
    const next = { ArrowLeft: now + 5, ArrowRight: now - 5, Home: minWidth(), End: DOCK_MAX }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    setWidth(next);
  });
  sep.addEventListener('dblclick', () => setWidth(Math.round(clampWidth(dockLayout.width)) >= DOCK_MAX ? DOCK_DEFAULT : DOCK_MAX));
}

narrowWindow.addEventListener('change', () => {
  // The covering panel belongs to one stay on a narrow window: after a wider window, it starts closed again.
  if (!narrowWindow.matches) dockLayout.coverOpen = false;
  applyDock();
});
window.addEventListener('resize', syncResizer);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.defaultPrevented || !narrowWindow.matches || !dockLayout.coverOpen || !document.getElementById('shell')) return;
  setDock(false, { focus: true });
});

// Drops every approval the HR Agent holds for this person, and the chat with it.
async function forgetApprovals(done) {
  await api('/agent', '/disconnect', { method: 'POST', body: {} }).catch(() => {});
  chat.messages = [];
  chat.lastAsk = null;
  chat.approving = null;
  saveChat();
  toast(done);
  await refreshDockSession();
  if (currentView() === '/agents') refreshMain();
}

// One chip per approval the HR Agent can ask for. The words say whether the person gave it, so the
// colour is never the only sign. The tooltip names only permissions, as the approved card does.
function accessChips(approvals) {
  return Object.entries(approvals ?? {}).map(([kind, a]) => {
    const name = kind === 'hr' ? 'Leave' : 'IT tickets';
    const allowed = a.granted ? permissionNames(a.permissions) : [];
    const title = !a.granted ? 'Asks you first' : allowed.length ? `Approved: ${allowed.join(', ')}` : 'Approved, with no permissions';
    const mark = a.granted ? raw(' <b>✓</b>') : raw(' · not yet');
    return h`<span class="approval-chip${a.granted ? ' on' : ''}" title="${title}"><span aria-hidden="true">${name}${mark}</span><span class="sr-only">${name}, ${a.granted ? 'approved' : 'not approved yet'}</span></span>`;
  }).join('');
}

// Permissions only a manager's role holds. Nobody else is granted them, so others don't see them.
const MANAGER_ONLY = new Set(['hr.team', 'hr.decide']);
const PERMISSION_NAMES = {
  'hr.plan': 'Plan leave for you',
  'hr.request': 'Request leave for you',
  'hr.team': "See your team's absences",
  'hr.decide': "Decide on your team's leave",
  'it.ticket.create': 'Open IT tickets for you',
  'it.ticket.read': 'Read your IT tickets',
};

// The plain names of the permissions in a list, for the person to read: a token can also carry scopes
// that are not permissions, so unknown names are left out, and a manager's own only show to managers.
function permissionNames(perms) {
  const manager = isManager();
  return (perms ?? []).filter((p) => Object.hasOwn(PERMISSION_NAMES, p) && (manager || !MANAGER_ONLY.has(p))).map((p) => PERMISSION_NAMES[p]);
}

// What each tool call did, in plain words. Tool and server names stay in the log console.
const STEP_NAMES = {
  company_calendar: 'Read the holiday calendar',
  plan_leave: 'Checked the leave plan',
  request_leave: 'Requested leave',
  team_absence_overview: "Read your team's leave",
  decide_leave: 'Decided on a request',
  service_health: 'Checked service status',
  troubleshoot: 'Looked up a fix',
  raise_ticket: 'Opened a ticket',
  my_ticket_updates: 'Read your tickets',
};
const NOT_ALLOWED = 'Not allowed for this request';
const onlyAgent = (name) => (name ? `Only the ${name} may do this` : NOT_ALLOWED);
const lowerFirst = (text) => text.replace(/^./, (c) => c.toLowerCase());

// Every way a check says no, each with the words the person sees. The checks: a server's gate
// (lib/gate.js, which the agents receive as "Refused: ..."), the IT Agent's door (it-agent/server.js),
// a token check (lib/tokens.js), and the identity server turning down a token exchange. What the
// check said, with permission names and agent IDs, stays in the log console.
const REFUSALS = [
  // The token lacks the permission the step needs.
  [/^missing (\S+)$/i, ([, perm]) => (Object.hasOwn(PERMISSION_NAMES, perm) ? `Not allowed to ${lowerFirst(PERMISSION_NAMES[perm])}` : NOT_ALLOWED)],
  // The wrong agent at a server's door.
  [/^current actor must be (\S+)$/i, ([, id]) => onlyAgent(Object.hasOwn(config.agents, id) ? config.agents[id].name : null)],
  [/^only (.+) may use this MCP server$/i, ([, name]) => onlyAgent(Object.values(config.agents).some((a) => a.name === name) ? name : null)],
  // Who may call in which way, the token's own checks, and a person's token handed on.
  [/^(people use the REST API|people cannot call|the caller must be|\S+ runs on .+'s own identity|\S+ acts for a person;|the person's token names|person's token:|no bearer token$|not a JWT$|token (is for|names|expired)|invalid token:)/i, () => NOT_ALLOWED],
  // The identity server's own words or OAuth error code for a token exchange it refused.
  [/\b(subject_token|actor_token|token|scopes?|grant|audience|issuer)\b|^(invalid_\w+|unauthorized_client|access_denied)$/i, () => NOT_ALLOWED, { exchangeOnly: true }],
];

// A reason written for people, as the HR and IT servers' business rules give it: full sentences, like
// "LV-2102 is already approved." Protocol errors, code errors and "fetch failed" are not shown.
const forPeople = (text) => /^[A-Z0-9][^{}<>[\]\n]*[.!?]$/.test(text) && !/\b(error|undefined|null)\b/i.test(text);

// Why a step stopped. A refusal reads "Blocked" with plain words. Anything else "Didn't finish", with
// the server's reason only when it was written for people. A "Refused:" the agents put on a call that
// failed before any check (lib/mcp.js callTool, e.g. a server that is down) matches no refusal, so it
// is not shown as one.
function stepOutcome(note) {
  const text = String(note ?? '').trim();
  const why = text.replace(/^refused:\s*/i, '');
  // A token exchange's refusal arrives in the identity server's own words, without "Refused:". A failed
  // call ("Refused: fetch failed") or a server-side failure is not a refusal.
  const failed = why !== text || /^HTTP \d|\b(internal|server error|unavailable|timed? ?out|fetch failed)\b/i.test(why);
  for (const [pattern, plain, { exchangeOnly = false } = {}] of REFUSALS) {
    if (exchangeOnly && failed) continue;
    const match = why.match(pattern);
    if (match) return { refused: true, why: plain(match) };
  }
  const shown = why === text && forPeople(text) ? text : '';
  return { refused: false, why: shown.length > 160 ? `${shown.slice(0, 157).trimEnd()}…` : shown };
}

function stepsHtml(steps) {
  if (!steps?.length) return '';
  return h`<ul class="steps" aria-label="How this was done">${raw(steps.map((st) => {
    const what = st.server === 'it-agent' ? 'Handed it to the IT Agent' : Object.hasOwn(STEP_NAMES, st.tool) ? STEP_NAMES[st.tool] : 'Worked on your request';
    const out = st.ok ? null : stepOutcome(st.note);
    const mark = !out ? '' : out.refused ? ' <span class="marker blocked">Blocked</span>' : ' <span class="marker unfinished">Didn\'t finish</span>';
    return h`
    <li>
      ${raw(chain(st.by, st.for))}
      <span class="what"><b>${what}</b>${raw(mark)}</span>
      ${raw(out?.why ? h`<span class="why">${out.why}</span>` : '')}
      ${raw(stepsHtml(st.steps))}
    </li>`;
  }).join(''))}</ul>`;
}

// 'notice' is for failures (red); 'info' is for outcomes the person chose, like a declined approval.
function messageHtml(m) {
  if (m.from === 'you') return h`<div class="msg you">${m.text}</div>`;
  if (m.from === 'notice' || m.from === 'info') return h`<div class="msg ${m.from}">${m.text}${raw(traceLink(m.trace))}</div>`;
  return h`<div class="msg agent"><div class="text">${m.text}</div>${raw(m.approval ? approvalCard(m) : '')}${raw(stepsHtml(m.steps))}${raw(traceLink(m.trace))}</div>`;
}

async function send(text, { retry = false } = {}) {
  if (!retry) chat.messages.push({ from: 'you', text });
  chat.lastAsk = text;
  chat.busy = true;
  drawDock();
  let asked = false;
  try {
    const r = await api('/agent', '/chat', { method: 'POST', body: { message: text } });
    chat.messages.push({ from: 'agent', text: r.reply, steps: r.steps, trace: r.trace, approval: r.approval, ask: r.approval ? text : undefined });
    asked = Boolean(r.approval);
    announce(`HR Agent: ${r.reply}`);
    if (r.steps?.some((st) => st.ok)) refreshMain();
  } catch (err) {
    const failure = err.status >= 500 || !err.status ? "The HR Agent couldn't finish that. Try again in a moment." : friendlyError(err);
    chat.messages.push({ from: 'notice', text: failure, trace: err.trace });
    announce(failure);
  } finally {
    chat.busy = false;
    drawDock();
  }
  // Asking for an approval means the agent holds none of that kind, though the chips may still show
  // one it has since dropped (an expired refresh, say): read what it holds now.
  if (asked) await refreshDockSession();
}

// The consent pop-up, so Cancel can close it.
let approvalWindow = null;

function approve(kind, traceId) {
  api('/agent', '/connect', { method: 'POST', body: { kind }, traceId: traceId || undefined }).then(({ url }) => {
    chat.approving = kind;
    saveChat();
    drawDock(); // the card now waits on the pop-up
    focusApproval(`approve-again-${kind}`); // before the pop-up, so coming back lands on "Open again"
    approvalWindow = window.open(url, 'hr-agent-approval', 'width=520,height=720');
    if (!approvalWindow) location.assign(url);
  }).catch((err) => toast(friendlyError(err)));
}

// The approval answers every open card of its kind. Each keeps what the person actually allowed, which
// can be less than was asked: the consent screen lets them switch permissions off.
function markApproved(kind, granted) {
  for (const m of chat.messages) if (m.approval?.kind === kind && !m.approved) Object.assign(m, { approved: true, granted });
}

// The approval came back, from the pop-up or, without one, through a redirect to the portal.
async function approvalDone({ ok, kind, trace: traceId }) {
  // Only an approval this tab is waiting for carries on the chat; a link to /?approval=ok from
  // elsewhere asks nothing again. An expired approval link comes back without a kind; it can only
  // report a failure.
  if (!kind && !ok) kind = chat.approving;
  if (!kind || chat.approving !== kind) {
    // A late answer, after the person cancelled: nothing is asked again, but what the server now
    // holds shows on the chips and, for an approval it holds, on the open cards of that kind.
    if (ok) await showHeld(kind);
    return;
  }
  chat.approving = null;
  saveChat();
  // Without a session the panel says the HR Agent can't be reached and draws no chat: read it once
  // more, and stop quietly when it still can't be read.
  let fresh = null;
  if (!chat.session) {
    await refreshDockSession();
    if (!chat.session) {
      // Keep the answer in the chat, so it shows once the HR Agent is back; the paused ask isn't retried.
      const text = ok ? 'Approved. Ask again once the HR Agent is back.' : 'Not approved, so the HR Agent did nothing.';
      if (ok) markApproved(kind);
      chat.messages.push({ from: 'info', text, trace: traceId });
      saveChat();
      announce(text);
      return;
    }
    fresh = chat.session;
  }
  const card = chat.messages.findLast((m) => m.approval?.kind === kind && !m.approved);
  if (!ok) {
    // The person said no, or the approval didn't complete: say so plainly, not as an error.
    const text = 'Not approved, so the HR Agent did nothing.';
    chat.messages.push({ from: 'info', text, trace: traceId });
    announce(text);
    drawDock();
    focusApproval(`approve-${kind}`);
    return;
  }
  // If the session can't be read now, carry on: the asked-again turn still runs, and the cards
  // must not stay waiting on a pop-up that has already answered.
  if (!fresh) {
    sessionReads += 1; // an older panel read still in flight must not redraw over this one
    fresh = await api('/agent', '/session').catch(() => null);
  }
  if (fresh) chat.session = fresh;
  markApproved(kind, fresh?.approvals?.[kind]?.permissions);
  toast('Approved');
  if (currentView() === '/agents') refreshMain();
  // The focused "Open again" went with the card: once the agent answers, the message box takes focus.
  askAfterSend = true;
  // Ask again what needed this approval; the HR agent continues that turn where it stopped.
  const ask = card?.ask ?? chat.lastAsk;
  if (ask) send(ask, { retry: true });
  else drawDock();
}

// Re-reads what the HR Agent holds after an answer the chat no longer waits for.
async function showHeld(kind) {
  await refreshDockSession();
  const approvals = chat.session?.approvals;
  if (!kind || !approvals || !Object.hasOwn(approvals, kind) || !approvals[kind].granted) return;
  markApproved(kind, approvals[kind].permissions);
  drawDock();
}

// Moves focus to an approval button the redraw just made, when focus went with the button the person
// used (redrawn away, so it fell to the page) and has not moved on. Only the newest open card of a kind
// carries these IDs.
function focusApproval(id) {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  document.getElementById(id)?.focus({ preventScroll: true });
}

// The approval a reply asked for: a request until the person answers, then a record of what they allowed.
function approvalCard(m) {
  const { kind, title, permissions: asked } = m.approval;
  const list = (perms) => {
    const names = permissionNames(perms);
    return names.length ? h`<ul>${raw(names.map((n) => h`<li>${n}</li>`).join(''))}</ul>` : '<p class="muted">No permissions</p>';
  };
  const who = chain(kind === 'it' ? [agentId('it'), agentId('hr')] : [agentId('hr')], state.me.sub);
  if (m.approved) {
    // Only what was asked and granted: the token may also carry scopes that are not permissions.
    const held = m.granted ? asked.filter((p) => m.granted.includes(p)) : asked;
    return h`<div class="ask-card done"><b><span aria-hidden="true">✓</span> Approved by you</b>${raw(who)}${raw(list(held))}</div>`;
  }
  // Only the newest open card of a kind shows the wait, so one pop-up never shows as several. Its
  // buttons carry IDs, so focus stays on them, or moves between them, when the panel redraws.
  const newest = chat.messages.findLast((x) => x.approval?.kind === kind && !x.approved) === m;
  const waiting = newest && chat.approving === kind;
  const id = (name) => raw(newest ? h` id="${name}-${kind}"` : '');
  const action = waiting
    ? h`<p>Waiting for your approval in the other window</p>
      <div class="actions"><button class="btn small"${id('approve-again')} data-approve="${kind}" data-trace="${m.trace ?? ''}">Open again</button><button class="btn small quiet"${id('cancel-approval')} data-cancel-approval="${kind}">Cancel</button></div>`
    : h`<button class="btn primary"${id('approve')} data-approve="${kind}" data-trace="${m.trace ?? ''}">Review and approve</button>`;
  return h`<div class="ask-card${waiting ? ' waiting' : ''}"><b>${title}</b>${raw(who)}${raw(list(asked))}${raw(action)}</div>`;
}

// The person gave up on the pop-up. Stop waiting, so the card offers approval again; an answer that
// still comes back from the pop-up no longer carries on the chat (see approvalDone).
function cancelApproval(kind) {
  if (chat.approving !== kind) return;
  chat.approving = null;
  approvalWindow?.close();
  approvalWindow = null;
  const text = "Approval cancelled. Ask again when you're ready.";
  chat.messages.push({ from: 'info', text });
  saveChat();
  announce(text);
  drawDock();
  focusApproval(`approve-${kind}`);
}

window.addEventListener('message', (e) => {
  if (e.data?.type !== 'hr-agent-approval' || ![location.origin, config?.agentOrigin].includes(e.origin)) return;
  approvalDone(e.data);
});

// --- Start --------------------------------------------------------------------------------

async function start() {
  config = await (await fetch('/config.json')).json();
  const { flow, returnTo } = JSON.parse(sessionStorage.getItem('acme.portal') ?? '{}');
  // After a reset the portal has a new boot ID: drop this tab's old tokens and chat. The identity
  // server's sign-in session outlives the reset, so end it too: the next person then starts clean.
  // Only a sign-in under way carries on; an old /callback address reached with Back is not one.
  if (sessionStorage.getItem('acme.boot') !== config.bootId) {
    const midSignIn = location.pathname === '/callback' && Boolean(flow);
    sessionStorage.setItem('acme.boot', config.bootId);
    if (!midSignIn) {
      sessionStorage.removeItem('acme.chat');
      if (idClaims()) return signOut(config);
      forget();
    }
  }

  // Where the person was going when they pressed Sign in (see startStep). Only a portal page counts.
  const asked = Object.hasOwn(VIEWS, returnTo) ? returnTo : null;
  // Back after signing in reaches an old /callback address. With no sign-in under way and the tokens
  // still good, the person is signed in: show the page, not a sign-in that didn't finish.
  if (location.pathname === '/callback' && !flow && tokens()) history.replaceState({}, '', asked ?? '/leave');

  if (location.pathname === '/callback') {
    renderCollecting();
    const result = await handleCallback(config);
    if (result.error) {
      renderCollecting(result.error);
      // Leave /callback once the error shows, so a reload doesn't handle the same answer again, and Sign
      // in again starts from the page the person was going to.
      history.replaceState({}, '', asked ?? '/');
      return;
    }
    await new Promise((r) => setTimeout(r, result.done ? 500 : 320));
    if (!result.done) return startStep(config, result.next, { interactive: result.interactive });
    history.replaceState({}, '', asked ?? '/leave');
  }

  const t = tokens();
  if (!t) return renderWelcome();
  const id = idClaims() ?? claimsOf(t.hr);
  state = {
    tokens: t,
    me: { sub: claimsOf(t.hr).sub, name: id.name ?? id.username, first: id.given_name ?? String(id.name ?? id.username).split(' ')[0] },
    scopes: Object.fromEntries(Object.entries(t).map(([k, v]) => [k, new Set(String(claimsOf(v).scope ?? '').split(' '))])),
  };
  const saved = loadChat();
  const params = new URLSearchParams(location.search);
  const returned = params.get('approval');
  if (returned) history.replaceState({}, '', saved?.path && saved.path !== '/' ? saved.path : '/leave');
  else if (location.pathname === '/') history.replaceState({}, '', '/leave');
  // Back from approving through a redirect: the chat carries on, so a narrow window shows it. Only a narrow
  // one: on a wide window the flag would wait there and cover the page once the window narrows.
  if (returned && narrowWindow.matches) dockLayout.coverOpen = true;
  renderShell();
  if (returned) {
    await dockReady;
    approvalDone({ ok: returned === 'ok', kind: params.get('kind'), trace: params.get('trace') });
  }
}

window.addEventListener('popstate', () => {
  if (!state.tokens || !tokens()) return; // tokens() is empty once a 401 forgot the sign-in
  uncoverPage();
  renderShell();
});
// A page brought back from the back-forward cache shows what was true when it was left: after a
// sign-out, the last person's page. Load it again, so it shows what is true now.
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});

start();
