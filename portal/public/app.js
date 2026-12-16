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
function chain(by, forSub, { label, forName } = {}) {
  const hands = (by ?? []).filter(Boolean).map((id) => config.agents[id] ?? { name: id, cls: 'hr' });
  const said = [
    hands.map((a) => a.name).join(', through '),
    forSub ? `for ${firstName(forSub, forName)}` : 'on its own',
  ].join(' ');
  const tail = forSub ? h`<span class="for"><span class="word">for</span> ${firstName(forSub, forName)}</span>` : '<span class="own">on its own</span>';
  return h`<span class="chain" role="img" aria-label="${label ?? said}">${raw(hands.map((a) => h`<span class="hand ${a.cls}">${a.name}</span>`).join(''))}${raw(tail)}</span>`;
}

function filedBy(record, personSub) {
  const f = record.filed ?? {};
  if (!f.chain?.length) return h`<span>${personSub === state.me.sub ? 'You' : record.personName ?? 'They'}, in the portal</span>`;
  return chain(f.chain, record.personId ?? personSub, { forName: record.personName });
}

// --- Sign-in ------------------------------------------------------------------------------

function renderWelcome(error) {
  document.title = 'Acme Employee Portal';
  app.innerHTML = h`
    <div class="welcome">
      <div class="story">
        <div class="brand"><img src="/assets/acme.svg" alt=""> Acme</div>
        <h1>Leave, IT help, and an HR Agent that acts only for you.</h1>
        <p class="lede">Book leave and raise IT tickets yourself, or ask the HR Agent to do it for you.</p>
        ${raw(error ? h`<p class="error-box">${error}</p>` : '')}
        <div><button class="btn primary" id="signin">Sign in</button></div>
      </div>
      ${raw(aboutPortal())}
    </div>`;
  document.getElementById('signin').onclick = () => startStep(config, 0);
}

const GLYPHS = {
  leave: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4M9 15l2 2 4-4"/></svg>',
  it: '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="5" width="15" height="10.5" rx="1.5"/><path d="M2.5 19h19"/></svg>',
};

// What the portal offers, beside the sign-in.
function aboutPortal() {
  return h`
    <aside class="about" aria-label="In the portal">
      <div class="feature">
        <span class="glyph leave" aria-hidden="true">${raw(GLYPHS.leave)}</span>
        <div><h2>Leave</h2><p>Your balance for this year and next, new requests, and your team's requests if you manage people.</p></div>
      </div>
      <div class="feature">
        <span class="glyph it" aria-hidden="true">${raw(GLYPHS.it)}</span>
        <div><h2>IT help</h2><p>Live service status, and the tickets you open yourself or through the agent.</p></div>
      </div>
      <div class="feature">
        <img class="glyph" src="/assets/hr-agent.svg" alt="">
        <div>
          <h2>HR Agent</h2>
          <p>Ask in plain words. It works with your leave and tickets only after you approve, and marks everything it does for you.</p>
          <p class="example"><span>Filed by</span><span class="chain" role="img" aria-label="HR Agent for you"><span class="hand hr">HR Agent</span><span class="for"><span class="word">for</span> you</span></span></p>
        </div>
      </div>
    </aside>`;
}

function renderCollecting(collected, now, error) {
  const message = error === OTHER_SESSION
    ? 'Sign-in has to start again. This usually means someone else is signed in to Acme in this browser: sign them out in their tab, or use a private window.'
    : error;
  app.innerHTML = h`
    <div class="welcome">
      <div class="story">
        <div class="brand"><img src="/assets/acme.svg" alt=""> Acme</div>
        <h1>${error ? "Sign-in didn't finish" : 'Signing you in'}</h1>
        ${raw(error
          ? h`<p class="error-box">${message}</p><div><button class="btn primary" id="again">Sign in again</button></div>`
          : h`<div class="progress" role="progressbar" aria-label="Signing in" aria-valuemin="0" aria-valuemax="${STEPS.length}" aria-valuenow="${collected}">${raw(STEPS.map((_, i) => `<span class="${i < collected ? 'done' : i === now ? 'now' : ''}"></span>`).join(''))}</div>`)}
      </div>
      ${raw(aboutPortal())}
    </div>`;
  document.getElementById('again')?.addEventListener('click', () => startStep(config, 0));
}

// --- The signed-in shell ------------------------------------------------------------------

// Managers' portal tokens carry leave:approve; their role also holds the agent's team permissions.
const isManager = () => state.scopes.hr.has('leave:approve');

function roleOf() {
  if (isManager()) return 'Manager';
  if (!state.scopes.chat.has('agent:access')) return 'Intern';
  return 'Employee';
}

function renderShell() {
  const view = location.pathname === '/it-help' ? 'it' : 'leave';
  app.innerHTML = h`
    <div class="shell" id="shell">
      <header class="topbar">
        <div class="brand"><img src="/assets/acme.svg" alt="Acme"><span class="brand-name" aria-hidden="true">Acme</span></div>
        <nav aria-label="Sections">
          <a href="/leave" data-nav ${raw(view === 'leave' ? 'aria-current="page"' : '')}>Leave</a>
          <a href="/it-help" data-nav ${raw(view === 'it' ? 'aria-current="page"' : '')}>IT help</a>
        </nav>
        <div class="me">
          <button class="btn small dock-toggle" id="dock-toggle" aria-controls="dock" aria-expanded="false">HR Agent</button>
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
  document.title = `${view === 'it' ? 'IT help' : 'Leave'} · Acme`;
  refreshMain();
  dockReady = renderDock();
}

// Re-reads the page behind the dock, so work the agent did shows up without a reload.
function refreshMain() {
  const view = location.pathname === '/it-help' ? 'it' : 'leave';
  return (view === 'it' ? renderIt : renderLeave)().catch(showMainError);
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
      <div class="page-head">
        <h1>Leave</h1>
        <p class="muted">${me.title}, ${me.team} team${raw(me.managerName ? h`, reporting to ${me.managerName}` : '')}</p>
      </div>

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
          <label class="field">Note for your manager<input name="note" placeholder="Optional"></label>
          <div class="plan" id="plan" hidden></div>
          <div class="actions"><button class="btn primary" id="submit-leave" disabled>Request leave</button><span class="muted small" id="leave-hint">Pick dates to see what it costs.</span></div>
        </form>
      </section>

      <section class="block" aria-labelledby="mine">
        <h2 id="mine">Your requests</h2>
        <div class="list">${raw(mine.length ? mine.map((l) => leaveItem(l, false)).join('') : '<p class="empty">No requests yet.</p>')}</div>
      </section>

      ${raw(team ? h`
      <section class="block" aria-labelledby="team">
        <h2 id="team">Your team's requests</h2>
        <div class="list">${raw(team.length ? team.map((l) => leaveItem(l, true)).join('') : '<p class="empty">Nothing from your team.</p>')}</div>
      </section>` : '')}

      <section class="block" aria-labelledby="hol">
        <h2 id="hol">Coming public holidays</h2>
        <div class="holidays">${raw(holidays.slice(0, 8).map((d) => h`<div><b>${d.name}</b><span class="muted">${fmt(d.date)}</span></div>`).join(''))}</div>
      </section>
    </div>`;
  wireLeaveForm();
  main.querySelectorAll('[data-withdraw]').forEach((b) => b.addEventListener('click', () => act(b, () => api('/hr/api', `/me/leaves/${b.dataset.withdraw}`, { method: 'DELETE' }), 'Withdrawn')));
  main.querySelectorAll('[data-decide]').forEach((b) => b.addEventListener('click', () => act(b, () => api('/hr/api', `/team/leaves/${b.dataset.id}/${b.dataset.decide}`, { method: 'POST', body: {} }), b.dataset.decide === 'approve' ? 'Approved' : 'Rejected')));
}

function leaveItem(l, asManager) {
  const decided = l.decided?.chain?.length ? h`<div class="by"><span>decided</span>${raw(chain(l.decided.chain, l.decided.by, { forName: l.decidedByName }))}</div>` : '';
  const canWithdraw = !asManager && ['pending', 'approved'].includes(l.status) && l.start > new Date().toISOString().slice(0, 10);
  return h`
    <div class="item">
      <div>
        <div class="title">${raw(asManager ? h`${l.personName}: ` : '')}${fmtRange(l.start, l.end)}</div>
        <div class="meta">${l.id}, ${l.workingDays} working day${l.workingDays === 1 ? '' : 's'} of ${l.type} leave${raw(l.note ? h`, "${l.note}"` : '')}</div>
      </div>
      <div class="who-did"><div class="by"><span>filed</span>${raw(filedBy(l, l.personId))}</div>${raw(decided)}</div>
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
      hint.textContent = p.fits ? 'Your manager decides on it.' : 'Fix the marked item to request it.';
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
            <label class="field">Title<input name="title" required minlength="3" placeholder="What is wrong, in a few words"></label>
          </div>
          <label class="field">Details<textarea name="description" placeholder="What happened, and since when"></textarea></label>
          <div class="actions"><button class="btn primary">Open ticket</button></div>
        </form>
      </section>

      <section class="block" aria-labelledby="tix">
        <h2 id="tix">Your tickets</h2>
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
  return h`
    <div class="item">
      <div>
        <div class="title">${t.title}</div>
        <div class="meta">${t.id}, opened ${ago(t.createdAt)}</div>
        <details class="updates"><summary>${t.updates.at(-1).text}</summary><ol>${raw(t.updates.map((u) => h`<li>${u.text} <span class="muted">(${ago(u.at)})</span></li>`).join(''))}</ol></details>
      </div>
      <div class="by"><span>filed</span>${raw(filedBy(t, t.personId))}</div>
      <div class="end"><span class="status ${esc(t.status.replace(' ', '-'))}">${t.status}</span></div>
    </div>`;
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
      <div class="dock-head">${raw(agentHeader('Takes requests from employees and managers'))}</div>
      <div class="locked">
        <div class="msg ${notForRole ? 'info' : 'notice'}">
          <b>${notForRole ? "The HR Agent isn't part of your role" : "The HR Agent can't be reached right now"}</b>
          <p>${notForRole ? 'Leave and IT help work as usual. Ask your manager if you need the agent.' : 'Leave and IT help work as usual. Try the agent again later.'}</p>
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
  const approvals = Object.entries(s.approvals).map(([kind, a]) => h`<span class="approval-chip ${a.granted ? 'on' : ''}" title="${a.granted ? `Approved: ${a.permissions.map((p) => PERMISSION_NAMES[p] ?? p).join(', ')}` : 'Not approved yet'}">${kind === 'hr' ? 'Leave' : 'IT tickets'}${a.granted ? '' : ': ask first'}</span>`).join('');
  const suggestions = [...SUGGESTIONS, ...(isManager() ? MANAGER_SUGGESTIONS : [])];
  dock.innerHTML = h`
    <div class="dock-head">
      ${raw(agentHeader('Acts for you only with what you approve'))}
      <div class="approvals"><span class="muted">You approved:</span>${raw(approvals)}</div>
    </div>
    <div class="messages" id="messages">
      ${raw(chat.messages.length ? chat.messages.map(messageHtml).join('') : h`
        <div class="msg agent"><div class="text">Hi ${state.me.first}. Ask about holidays, book leave, or get IT help. I use my own access for company-wide answers, and yours only after you approve.</div></div>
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
  document.getElementById('forget')?.addEventListener('click', async () => {
    await api('/agent', '/disconnect', { method: 'POST', body: {} }).catch(() => {});
    chat.messages = [];
    chat.lastAsk = null;
    chat.approving = null;
    saveChat();
    toast('Approvals forgotten');
    renderDock();
  });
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

function stepsHtml(steps) {
  if (!steps?.length) return '';
  return h`<ul class="steps" aria-label="How this was done">${raw(steps.map((st) => h`
    <li>
      ${raw(chain(st.by, st.for))}
      <span class="what"><b>${st.server === 'it-agent' ? 'asked the IT Agent' : st.tool}</b>${raw(st.server !== 'it-agent' ? h` on ${st.server === 'hr-mcp' ? 'HR MCP' : 'IT MCP'}` : '')}${raw(st.ok ? '' : h` <span class="refused">refused</span>`)}</span>
      ${raw(st.ok || !st.note ? '' : h`<span class="refused small">${st.note.replace(/^Refused:\s*/, '')}</span>`)}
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
      <span class="small">Let the HR Agent:</span>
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
  // After a reset the portal has a new boot ID: drop this tab's old tokens and chat.
  if (sessionStorage.getItem('acme.boot') !== config.bootId) {
    const midSignIn = location.pathname === '/callback';
    if (!midSignIn) {
      forget();
      sessionStorage.removeItem('acme.chat');
    }
    sessionStorage.setItem('acme.boot', config.bootId);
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
