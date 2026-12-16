// Acme Employee Portal. Plain modules, no build step.

import { STEPS, OTHER_SESSION, tokens, claimsOf, idClaims, startStep, handleCallback, signOut, forget } from './auth.js';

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

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), 2600);
}

class ApiError extends Error {
  constructor(status, body) {
    super(body.message ?? body.error ?? `HTTP ${status}`);
    this.status = status;
    this.trace = body.trace;
  }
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
function chain(by, forSub, { label, forName, big = false } = {}) {
  const hands = (by ?? []).filter(Boolean).map((id) => config.agents[id] ?? { name: id, cls: 'hr' });
  const said = [
    hands.map((a) => a.name).join(', through '),
    forSub ? `for ${firstName(forSub, forName)}` : 'on its own',
  ].join(' ');
  const tail = forSub ? h`<span class="for"><span class="word">for</span> ${firstName(forSub, forName)}</span>` : '<span class="own">on its own</span>';
  return h`<span class="chain${big ? ' big' : ''}" role="img" aria-label="${label ?? said}">${raw(hands.map((a) => h`<span class="hand ${a.cls}">${a.name}</span>`).join(''))}${raw(tail)}</span>`;
}

// The agent ID for 'hr' or 'it', from the names the portal was given.
const agentId = (cls) => Object.keys(config.agents).find((id) => config.agents[id].cls === cls);

// The chain on a record, when an agent was involved; nothing when the person did it themselves.
function agentChain(part, personSub, personName) {
  return part?.chain?.length ? chain(part.chain, personSub, { forName: personName }) : '';
}

// --- Sign-in ------------------------------------------------------------------------------

function renderWelcome(error) {
  document.title = 'Acme Employee Portal';
  app.innerHTML = h`
    <div class="welcome">
      <div class="story">
        <div class="brand"><img src="/assets/acme.svg" alt=""> Acme</div>
        <h1>Agents that act for you, only as far as you allow.</h1>
        ${raw(error ? h`<p class="error-box">${error}</p>` : '')}
        <div><button class="btn primary" id="signin">Sign in</button></div>
      </div>
      ${raw(aboutPortal())}
    </div>`;
  document.getElementById('signin').onclick = () => startStep(config, 0);
}

// The three ways an agent acts, beside the sign-in.
function aboutPortal() {
  const hr = agentId('hr');
  const it = agentId('it');
  const you = { forName: 'you', big: true };
  return h`
    <aside class="about" aria-label="How the agents act">
      <div class="mode">${raw(chain([hr], null, { big: true }))}<p>Answers company questions with its own access.</p></div>
      <div class="mode">${raw(chain([hr], 'you', you))}<p>Works with your leave once you approve.</p></div>
      <div class="mode">${raw(chain([it, hr], 'you', you))}<p>Hands IT work to the IT Agent, still within your approval.</p></div>
    </aside>`;
}

function renderCollecting(collected, now, error) {
  // Someone else's sign-in session is still in this browser: the identity server keeps it when another
  // person signs in, so it has to end before this person can get the rest of their tokens.
  const other = error === OTHER_SESSION;
  const message = other ? 'Someone else is still signed in to Acme in this browser.' : error;
  app.innerHTML = h`
    <div class="welcome">
      <div class="story">
        <div class="brand"><img src="/assets/acme.svg" alt=""> Acme</div>
        <h1>${error ? "Sign-in didn't finish" : 'Signing you in'}</h1>
        ${raw(error
          ? h`<p class="error-box">${message}</p><div><button class="btn primary" id="again">${other ? 'Sign them out' : 'Sign in again'}</button></div>`
          : h`<div class="progress" role="progressbar" aria-label="Signing in" aria-valuemin="0" aria-valuemax="${STEPS.length}" aria-valuenow="${collected}">${raw(STEPS.map((_, i) => `<span class="${i < collected ? 'done' : i === now ? 'now' : ''}"></span>`).join(''))}</div>`)}
      </div>
      ${raw(aboutPortal())}
    </div>`;
  document.getElementById('again')?.addEventListener('click', () => (other ? signOut(config) : startStep(config, 0)));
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

function renderShell() {
  const view = currentView();
  app.innerHTML = h`
    <div class="shell" id="shell">
      <header class="topbar">
        <div class="brand"><img src="/assets/acme.svg" alt="Acme"><span class="brand-name" aria-hidden="true">Acme</span></div>
        <nav aria-label="Sections">
          ${raw(Object.entries(VIEWS).map(([path, v]) => h`<a href="${path}" data-nav ${raw(view === path ? 'aria-current="page"' : '')}>${v.title}</a>`).join(''))}
        </nav>
        <div class="me">
          <button class="btn small dock-toggle" id="dock-toggle" aria-controls="dock" aria-expanded="false"><img src="/assets/hr-agent.svg" alt="">HR Agent</button>
          <div><div class="name">${state.me.name}</div><div class="role">${roleOf()}</div></div>
          <button class="btn small" id="signout">Sign out</button>
        </div>
      </header>
      <main id="main"><p class="muted">Loading</p></main>
      <aside class="dock" id="dock" aria-label="HR Agent"></aside>
    </div>`;
  document.querySelectorAll('[data-nav]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault();
    history.pushState({}, '', a.getAttribute('href'));
    renderShell();
  }));
  document.getElementById('signout').onclick = async () => {
    // Ask the HR agent to drop this person's approvals and refresh tokens before the sign-in session ends.
    if (state.scopes.chat?.has('agent:access')) await api('/agent', '/disconnect', { method: 'POST', body: {} }).catch(() => {});
    sessionStorage.removeItem(CHAT_KEY);
    signOut(config);
  };
  document.getElementById('dock-toggle').onclick = (e) => {
    const open = document.getElementById('shell').classList.toggle('dock-open');
    e.currentTarget.setAttribute('aria-expanded', String(open));
  };
  document.title = `${VIEWS[view].title} · Acme`;
  refreshMain();
  dockReady = renderDock();
}

// Re-reads the page behind the dock, so work the agent did shows up without a reload.
function refreshMain() {
  return VIEWS[currentView()].render().catch(showMainError);
}

function showMainError(err) {
  if (err.status === 401) return;
  document.getElementById('main').innerHTML = h`<div class="page"><p class="error-box">${err.message}</p></div>`;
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
  const manager = isManager();
  const traceId = trace(); // one trace for the whole page load
  const [me, mine, holidays, team] = await Promise.all([
    api('/hr/api', '/me', { traceId }),
    api('/hr/api', '/me/leaves', { traceId }),
    api('/hr/api', '/holidays', { traceId }),
    manager ? api('/hr/api', '/team/leaves', { traceId }) : Promise.resolve(null),
  ]);
  const thisYear = me.balance.annual.year;
  const main = document.getElementById('main');
  main.innerHTML = h`
    <div class="page">
      <div class="page-head"><h1>Leave</h1></div>

      <section class="block" aria-labelledby="bal">
        <div class="block-head"><h2 id="bal">Annual leave</h2><div class="legend"><span><i class="used"></i>Taken</span><span><i class="pending"></i>Requested</span><span><i></i>Left</span></div></div>
        <div class="balances">${raw(balanceStrip(me.balance.annual, thisYear))}${raw(balanceStrip(me.nextYearBalance.annual, thisYear + 1))}</div>
      </section>

      <section class="block" aria-labelledby="req">
        <h2 id="req">Request leave</h2>
        <form class="form" id="leave-form">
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
        <div class="list">${raw(mine.length ? mine.map((l) => leaveItem(l, false)).join('') : '<p class="empty">No requests yet.</p>')}</div>
      </section>

      ${raw(team ? h`
      <section class="block" aria-labelledby="team">
        <h2 id="team">Team</h2>
        <div class="list">${raw(team.length ? team.map((l) => leaveItem(l, true)).join('') : '<p class="empty">Nothing from your team.</p>')}</div>
      </section>` : '')}

      <section class="block" aria-labelledby="hol">
        <h2 id="hol">Holidays</h2>
        <div class="holidays">${raw(holidays.slice(0, 6).map((d) => h`<div><b>${d.name}</b><span class="muted">${fmt(d.date)}</span></div>`).join(''))}</div>
      </section>
    </div>`;
  wireLeaveForm();
  main.querySelectorAll('[data-withdraw]').forEach((b) => b.addEventListener('click', () => act(b, () => api('/hr/api', `/me/leaves/${b.dataset.withdraw}`, { method: 'DELETE' }), 'Withdrawn')));
  main.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => act(b, () => api('/hr/api', `/team/leaves/${b.dataset.id}/${b.dataset.decide}`, { method: 'POST', body: {} }), b.dataset.decide === 'approve' ? 'Approved' : 'Rejected')));
}

function leaveItem(l, asManager) {
  const filed = agentChain(l.filed, l.personId, l.personName);
  const decided = agentChain(l.decided, l.decided?.by, l.decidedByName);
  const canWithdraw = !asManager && ['pending', 'approved'].includes(l.status) && l.start > new Date().toISOString().slice(0, 10);
  return h`
    <div class="item">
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
    renderShell();
  } catch (err) {
    button.disabled = false;
    toast(err.message);
  }
}

function wireLeaveForm() {
  const form = document.getElementById('leave-form');
  const planBox = document.getElementById('plan');
  const submit = document.getElementById('submit-leave');
  const hint = document.getElementById('leave-hint');
  let type = 'annual';
  let seq = 0;

  form.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => {
    type = b.dataset.type;
    form.querySelectorAll('[data-type]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    refresh();
  }));
  form.start.addEventListener('change', () => {
    if (!form.end.value || form.end.value < form.start.value) form.end.value = form.start.value;
    refresh();
  });
  form.end.addEventListener('change', refresh);

  async function refresh() {
    const { start, end } = form;
    if (!start.value || !end.value) return;
    const mine = ++seq;
    try {
      const p = await api('/hr/api', `/me/plan?${new URLSearchParams({ start: start.value, end: end.value, type })}`);
      if (mine !== seq) return;
      planBox.hidden = false;
      const hol = p.holidays.length ? ` Includes ${p.holidays.map((x) => x.name).join(' and ')}, not counted.` : '';
      planBox.innerHTML = h`
        <p class="sum">${p.workingDays} working day${p.workingDays === 1 ? '' : 's'}, ${p.balance.availableAfter} left afterwards.${hol}</p>
        <ul class="checks">${raw(p.checks.map((c) => h`<li class="${c.ok ? (c.warning ? 'warn' : '') : 'bad'}">${c.message}</li>`).join(''))}</ul>`;
      submit.disabled = !p.fits;
      hint.textContent = p.fits ? '' : 'Fix the marked item first.';
    } catch (err) {
      planBox.hidden = false;
      planBox.innerHTML = h`<ul class="checks"><li class="bad">${err.message}</li></ul>`;
      submit.disabled = true;
    }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await act(submit, () => api('/hr/api', '/me/leaves', { method: 'POST', body: { type, start: form.start.value, end: form.end.value, note: form.note.value } }), 'Leave requested');
  });
}

// --- IT help ------------------------------------------------------------------------------

async function renderIt() {
  const traceId = trace(); // one trace for the whole page load
  const [services, catalog, tickets] = await Promise.all([api('/it/api', '/status', { traceId }), api('/it/api', '/catalog', { traceId }), api('/it/api', '/me/tickets', { traceId })]);
  const main = document.getElementById('main');
  const trouble = services.filter((s) => s.status !== 'operational').length;
  main.innerHTML = h`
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
        <div class="list">${raw(tickets.length ? tickets.map(ticketItem).join('') : '<p class="empty">No tickets yet.</p>')}</div>
      </section>
    </div>`;
  const form = document.getElementById('ticket-form');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form));
    act(form.querySelector('button'), () => api('/it/api', '/me/tickets', { method: 'POST', body }), 'Ticket opened');
  });
}

function ticketItem(t) {
  const filed = agentChain(t.filed, t.personId, t.personName);
  return h`
    <div class="item">
      <div>
        <div class="title">${t.title}</div>
        <div class="meta">${t.id}, opened ${ago(t.createdAt)}</div>
        <details class="updates"><summary>${t.updates.at(-1).text}</summary><ol>${raw(t.updates.map((u) => h`<li>${u.text} <span class="muted">(${ago(u.at)})</span></li>`).join(''))}</ol></details>
      </div>
      <div class="by">${raw(filed ? h`<span>filed</span>${raw(filed)}` : '')}</div>
      <div class="end"><span class="status ${esc(t.status.replace(' ', '-'))}">${t.status}</span></div>
    </div>`;
}

// --- Agents -------------------------------------------------------------------------------

// Everything an agent did for this person, newest first, from the records the HR and IT servers keep.
function doneForMe(mine, team, tickets) {
  const me = state.me.sub;
  const rows = [];
  for (const l of mine) {
    if (l.filed?.chain?.length) rows.push({ at: l.createdAt, by: l.filed.chain, what: h`Requested leave, ${fmtRange(l.start, l.end)}` });
  }
  for (const l of team) {
    if (l.decided?.chain?.length && l.decided.by === me) rows.push({ at: l.decided.at, by: l.decided.chain, what: h`${l.status === 'rejected' ? 'Rejected' : 'Approved'} ${l.personName}'s leave, ${l.id}` });
  }
  for (const t of tickets) {
    if (t.filed?.chain?.length) rows.push({ at: t.createdAt, by: t.filed.chain, what: h`Opened ${t.id}, ${t.title}` });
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
  const main = document.getElementById('main');
  main.innerHTML = h`
    <div class="page">
      <div class="page-head"><h1>Agents</h1></div>

      <div class="agents">
        ${raw(agentCard('hr', {
          role: 'Your assistant for leave and IT',
          own: ['Holidays and policy', 'IT questions'],
          forYou: !canChat ? noRole : session ? accessChips(approvals) : down,
          peer: { label: 'Brings in', cls: 'it' },
        }))}
        ${raw(agentCard('it', {
          role: 'Works behind the HR Agent',
          own: ['Service status', 'Fixes'],
          forYou: !canChat ? noRole : session ? h`${raw(accessChips(itOnly))}<span class="muted small">through the HR Agent</span>` : down,
          peer: { label: 'Called by', cls: 'hr' },
        }))}
      </div>
      ${raw(granted ? '<div><button class="btn small" id="remove-access">Remove your approvals</button></div>' : '')}

      <section class="block" aria-labelledby="done">
        <h2 id="done">Done for you</h2>
        <div class="list">${raw(rows.length ? rows.map((r) => h`
          <div class="item activity">
            ${raw(chain(r.by, state.me.sub))}
            <div class="title">${raw(r.what)}</div>
            <span class="muted small">${r.at ? ago(r.at) : ''}</span>
          </div>`).join('') : '<p class="empty">Nothing yet.</p>')}</div>
      </section>
    </div>`;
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

async function renderDock() {
  const dock = document.getElementById('dock');
  try {
    chat.session = await api('/agent', '/session');
  } catch (err) {
    chat.session = null;
    const notForRole = err.status === 403;
    dock.innerHTML = h`
      <div class="dock-head">${raw(agentHeader('Can bring in the IT Agent'))}</div>
      <div class="locked">
        <div class="msg ${notForRole ? 'info' : 'notice'}">
          <b>${notForRole ? "The HR Agent isn't part of your role" : "The HR Agent can't be reached right now"}</b>
          <p>${notForRole ? 'Leave and IT help work as usual.' : 'Try again later.'}</p>
          ${raw(traceLink(err.trace))}
        </div>
      </div>
      <div></div>`;
    return;
  }
  drawDock();
}

function agentHeader(note) {
  return h`<div class="agent-id"><img src="/assets/hr-agent.svg" alt=""><div><div class="name">HR Agent</div><div class="note">${note}</div></div>${raw(chat.session ? '<button class="btn small quiet" id="forget" title="Forget what you approved and start over">Reset</button>' : '')}</div>`;
}

function traceLink(id) {
  if (!id) return '';
  return h`<p class="trace">Trace <a href="${config.logConsole}/?trace=${id}" target="_blank" rel="noopener">${id}</a></p>`;
}

function drawDock() {
  saveChat();
  const dock = document.getElementById('dock');
  const s = chat.session;
  const approvals = accessChips(s.approvals);
  const suggestions = [...SUGGESTIONS, ...(isManager() ? MANAGER_SUGGESTIONS : [])];
  dock.innerHTML = h`
    <div class="dock-head">
      ${raw(agentHeader('Can bring in the IT Agent'))}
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
    </form>`;
  const list = document.getElementById('messages');
  list.scrollTop = list.scrollHeight;
  const ask = document.getElementById('ask');
  if (!chat.busy) ask.focus({ preventScroll: true });
  ask.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      document.getElementById('composer').requestSubmit();
    }
  });
  document.getElementById('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ask.value.trim();
    if (text) send(text);
  });
  dock.querySelectorAll('[data-suggest]').forEach((b) => b.addEventListener('click', () => send(b.dataset.suggest)));
  dock.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', () => approve(b.dataset.approve, b.dataset.trace)));
  document.getElementById('forget')?.addEventListener('click', () => forgetApprovals('Approvals forgotten'));
}

// Drops every approval the HR Agent holds for this person, and the chat with it.
async function forgetApprovals(done) {
  await api('/agent', '/disconnect', { method: 'POST', body: {} }).catch(() => {});
  chat.messages = [];
  chat.lastAsk = null;
  chat.approving = null;
  saveChat();
  toast(done);
  await renderDock();
  if (currentView() === '/agents') refreshMain();
}

// One chip per approval the HR Agent can ask for, filled when the person gave it.
function accessChips(approvals) {
  return Object.entries(approvals ?? {}).map(([kind, a]) => h`<span class="approval-chip ${a.granted ? 'on' : ''}" title="${a.granted ? `Approved: ${a.permissions.map((p) => PERMISSION_NAMES[p] ?? p).join(', ')}` : 'Asks you first'}">${kind === 'hr' ? 'Leave' : 'IT tickets'}<span class="sr-only">${a.granted ? ', approved' : ', not approved'}</span></span>`).join('');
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

// What each tool call did, in plain words. The tool and system stay in the tooltip.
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
const SYSTEMS = { 'hr-mcp': 'HR MCP', 'it-mcp': 'IT MCP' };

function stepsHtml(steps) {
  if (!steps?.length) return '';
  return h`<ul class="steps" aria-label="How this was done">${raw(steps.map((st) => h`
    <li>
      ${raw(chain(st.by, st.for))}
      <span class="what" title="${st.server === 'it-agent' ? '' : `${st.tool} on ${SYSTEMS[st.server] ?? st.server}`}"><b>${st.server === 'it-agent' ? 'Handed it to the IT Agent' : STEP_NAMES[st.tool] ?? st.tool}</b>${raw(st.ok ? '' : h` <span class="refused">refused</span>`)}</span>
      ${raw(stepsHtml(st.steps))}
    </li>`).join(''))}</ul>`;
}

function messageHtml(m) {
  if (m.from === 'you') return h`<div class="msg you">${m.text}</div>`;
  if (m.from === 'notice') return h`<div class="msg notice">${m.text}${raw(traceLink(m.trace))}</div>`;
  const manager = isManager();
  const permissions = m.approval?.permissions.filter((p) => manager || !MANAGER_ONLY.has(p)) ?? [];
  const ask = m.approval && !m.approved ? h`
    <div class="ask-card">
      <b>${m.approval.title}</b>
      ${raw(chain(m.approval.kind === 'it' ? [agentId('it'), agentId('hr')] : [agentId('hr')], state.me.sub))}
      <ul>${raw(permissions.map((p) => h`<li>${PERMISSION_NAMES[p] ?? p}</li>`).join(''))}</ul>
      <button class="btn primary" data-approve="${m.approval.kind}" data-trace="${m.trace ?? ''}">Review and approve</button>
    </div>` : '';
  return h`<div class="msg agent"><div class="text">${m.text}</div>${raw(ask)}${raw(stepsHtml(m.steps))}${raw(traceLink(m.trace))}</div>`;
}

async function send(text, { retry = false } = {}) {
  if (!retry) chat.messages.push({ from: 'you', text });
  chat.lastAsk = text;
  chat.busy = true;
  drawDock();
  try {
    const r = await api('/agent', '/chat', { method: 'POST', body: { message: text } });
    chat.messages.push({ from: 'agent', text: r.reply, steps: r.steps, trace: r.trace, approval: r.approval, ask: r.approval ? text : undefined });
    if (r.steps?.some((st) => st.ok)) refreshMain();
  } catch (err) {
    chat.messages.push({ from: 'notice', text: err.status >= 500 || !err.status ? "The HR Agent couldn't finish that. Try again in a moment." : err.message, trace: err.trace });
  } finally {
    chat.busy = false;
    drawDock();
  }
}

function approve(kind, traceId) {
  api('/agent', '/connect', { method: 'POST', body: { kind }, traceId: traceId || undefined }).then(({ url }) => {
    chat.approving = kind;
    saveChat();
    const w = window.open(url, 'hr-agent-approval', 'width=520,height=720');
    if (!w) location.assign(url);
  }).catch((err) => toast(err.message));
}

// The approval came back, from the pop-up or, without one, through a redirect to the portal.
async function approvalDone({ ok, kind, trace: traceId }) {
  // Only an approval this tab started counts; a link to /?approval=ok from elsewhere does nothing.
  // An expired approval link comes back without a kind; it can only report a failure.
  if (!kind && !ok) kind = chat.approving;
  if (!kind || chat.approving !== kind) return;
  chat.approving = null;
  saveChat();
  const card = chat.messages.findLast((m) => m.approval?.kind === kind && !m.approved);
  if (!ok) {
    chat.messages.push({ from: 'notice', text: 'Not approved, so the HR Agent did nothing.', trace: traceId });
    drawDock();
    return;
  }
  if (card) card.approved = true;
  chat.session = await api('/agent', '/session');
  toast('Approved');
  if (currentView() === '/agents') refreshMain();
  // Ask again what needed this approval; the HR agent continues that turn where it stopped.
  const ask = card?.ask ?? chat.lastAsk;
  if (ask) send(ask, { retry: true });
  else drawDock();
}

window.addEventListener('message', (e) => {
  if (e.data?.type !== 'hr-agent-approval' || ![location.origin, config?.agentOrigin].includes(e.origin)) return;
  approvalDone(e.data);
});

// --- Start --------------------------------------------------------------------------------

async function start() {
  config = await (await fetch('/config.json')).json();
  // After a reset the portal has a new boot ID: drop this tab's old tokens and chat. The identity
  // server's sign-in session outlives the reset, so end it too: the next person then starts clean.
  if (sessionStorage.getItem('acme.boot') !== config.bootId) {
    const midSignIn = location.pathname === '/callback';
    sessionStorage.setItem('acme.boot', config.bootId);
    if (!midSignIn) {
      sessionStorage.removeItem('acme.chat');
      if (idClaims()) return signOut(config);
      forget();
    }
  }

  if (location.pathname === '/callback') {
    const pendingIndex = Number(JSON.parse(sessionStorage.getItem('acme.portal') ?? '{}').flow?.index ?? 0);
    renderCollecting(pendingIndex, pendingIndex);
    const result = await handleCallback(config);
    if (result.error) return renderCollecting(pendingIndex, -1, result.error);
    renderCollecting(result.collected, result.done ? -1 : result.next);
    await new Promise((r) => setTimeout(r, result.done ? 500 : 320));
    if (!result.done) return startStep(config, result.next, { interactive: result.interactive });
    history.replaceState({}, '', '/leave');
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
  renderShell();
  if (returned) {
    await dockReady;
    approvalDone({ ok: returned === 'ok', kind: params.get('kind'), trace: params.get('trace') });
  }
}

window.addEventListener('popstate', () => state.tokens && renderShell());
start();
