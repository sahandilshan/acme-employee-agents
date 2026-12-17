// Decision log: reads every line the services sent, follows new ones live, and turns each into a
// sentence and a chain of hands. Filters live in the URL, so a portal link can open one trace.

const SERVICES = {
  'hr-agent': 'HR agent',
  'it-agent': 'IT agent',
  'hr-server': 'HR server',
  'it-server': 'IT server',
  'it-resolver': 'IT resolvers',
};
// Filled from /names.json before the first render: agent and people IDs are settings.
const AGENTS = {};
const SERVICE_AGENT = {};
const PEOPLE = {};
const SERVERS = { 'hr-mcp': 'HR MCP', 'it-mcp': 'IT MCP', 'hr-api': 'HR API', 'it-api': 'IT API', 'it-agent': 'the IT agent' };

const all = [];
const filters = { view: 'timeline', trace: '', person: '', modes: new Set(), decisions: new Set() };
let selected = null;
let live = false;
let queued = false;

const $ = (id) => document.getElementById(id);
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const personName = (sub) => PEOPLE[sub] ?? sub;
const isPerson = (sub) => Boolean(sub) && !AGENTS[sub];

// A person the settings don't name gets the first name their token carries. Agents onboarded while
// the sample runs (resolvers) and the IT service name themselves on their lines.
function learn(e) {
  for (const [id, a] of Object.entries(e.names ?? {})) if (id && a?.name && !AGENTS[id]) AGENTS[id] = { name: String(a.name), cls: a.cls === 'resolver' ? 'resolver' : 'other' };
  const c = e.claims;
  if (c?.sub && isPerson(c.sub) && !PEOPLE[c.sub] && (c.name || c.username)) PEOPLE[c.sub] = String(c.name ?? c.username).split(' ')[0];
}

// --- Reading a line ---------------------------------------------------------------------------

const decisionOf = (e) => (e.decision === 'ALLOW' || e.decision === 'DENY' ? e.decision : 'INFO');

function sentence(e) {
  const ok = e.decision !== 'DENY';
  const t = e.target ?? '';
  switch (e.kind) {
    case 'IN':
      if (t === 'chat') return ok ? 'Accepted a chat message' : 'Refused a chat message';
      if (t === 'task') return ok ? 'Accepted a task' : 'Refused a task';
      return ok ? `Accepted ${t}` : `Refused ${t}`;
    case 'REST':
      return `${ok ? 'Allowed' : 'Refused'} ${t}`;
    case 'MCP':
      if (t === 'connect') return 'Refused the connection';
      return `${ok ? 'Allowed' : 'Refused'} ${t}`;
    case 'TOKEN':
      if (!ok) return t === 'client_credentials' ? 'Was refused its own token' : 'Could not refresh a token';
      return {
        client_credentials: 'Got its own token',
        cached: 'Reused a token it holds',
        authorization_code: 'Got a token the person approved',
        refresh_token: 'Refreshed a token',
      }[t] ?? `Token: ${t}`;
    case 'EXCHANGE':
      return ok ? "Exchanged the person's token" : "Could not exchange the person's token";
    case 'OUT': {
      const [server, tool] = t.split(' ');
      if (server === 'it-agent') return 'Handed a task to the IT agent';
      return `Called ${tool} on ${SERVERS[server] ?? server}`;
    }
    case 'CONSENT': {
      const server = SERVERS[t.split(' ')[1]] ?? '';
      if (!ok) return 'Approval not given';
      if (t.startsWith('ask')) return `Sent the person to approve ${server}`;
      if (t.startsWith('needed')) return `Needs the person's approval for ${server}`;
      return 'Forgot what the person approved';
    }
    case 'AGENT': {
      const name = AGENTS[e.agent]?.name ?? 'an agent';
      if (t === 'onboard') return ok ? `Onboarded ${name}${e.flow ? ` through the ${e.flow} flow` : ''}` : 'Could not onboard a resolver agent';
      if (t === 'lifespan') return ok ? (e.phase === 'EXPIRED' ? `${name} has expired` : `Checked ${name}'s lifespan: ${e.phase ?? 'unknown'}`) : `Could not read ${name}`;
      if (t === 'delete') return `Deleted ${name}`;
      if (t === 'clean up') return 'Could not clean up expired resolvers';
      return 'Resolver agents are off';
    }
    case 'WORK':
      return { working: 'Started work on its ticket', resolved: 'Resolved its ticket', unresolved: 'Left its ticket for the IT team', rules: 'Decided with its rules: Gemini did not answer' }[t] ?? `Work: ${t}`;
    case 'ERROR':
      return 'Failed';
    default:
      return `${e.kind ?? ''} ${t}`.trim();
  }
}

// Who acted, and for whom: { by: [actor ids, current first], for: person or null }.
function partiesOf(e) {
  if (e.mode === 'delegated') return { by: e.act?.length ? e.act : [SERVICE_AGENT[e.service]].filter(Boolean), for: e.sub ?? null };
  if (e.mode === 'own') return { by: [e.sub ?? SERVICE_AGENT[e.service]].filter(Boolean), for: null };
  if (e.mode === 'user') return { by: [], for: e.sub ?? null };
  return null;
}

function chainHtml(e) {
  const p = partiesOf(e);
  if (!p) return '';
  if (!p.by.length && p.for) return `<span class="chain"><span class="alone">${esc(personName(p.for))}</span></span>`;
  const hands = p.by.map((id) => {
    const a = AGENTS[id] ?? { name: id, cls: 'other' };
    return `<span class="hand ${a.cls}">${esc(a.name)}</span>`;
  }).join('');
  const tail = p.for ? `<span class="for"><span class="word">for</span> ${esc(personName(p.for))}</span>` : '<span class="own">on its own</span>';
  return `<span class="chain">${hands}${tail}</span>`;
}

function permHtml(e) {
  const parts = [];
  if (e.need) parts.push(`needs <b>${esc(e.need)}</b>`);
  if (e.perms) parts.push(`got <b>${esc(e.perms.join(' ') || 'nothing')}</b>`);
  if (e.decision === 'DENY' && e.had && !e.perms) parts.push(`had ${esc(e.had.join(' ') || 'nothing')}`);
  return parts.join('<br>');
}

// --- Filtering --------------------------------------------------------------------------------

function matches(e) {
  if (filters.trace && !String(e.trace ?? '').includes(filters.trace.trim())) return false;
  if (filters.person && e.sub !== filters.person) return false;
  if (filters.modes.size && !filters.modes.has(e.mode)) return false;
  if (filters.decisions.size) {
    const tags = new Set([decisionOf(e)]);
    if (e.kind === 'TOKEN' || e.kind === 'EXCHANGE') tags.add('TOKEN');
    if (![...filters.decisions].some((d) => tags.has(d))) return false;
  }
  return true;
}

function syncUrl() {
  const q = new URLSearchParams();
  if (filters.view !== 'timeline') q.set('view', filters.view);
  if (filters.trace) q.set('trace', filters.trace);
  if (filters.person) q.set('person', filters.person);
  if (filters.modes.size) q.set('mode', [...filters.modes].join(','));
  if (filters.decisions.size) q.set('decision', [...filters.decisions].join(','));
  history.replaceState({}, '', q.size ? `?${q}` : location.pathname);
}

function readUrl() {
  const q = new URLSearchParams(location.search);
  filters.view = q.get('view') === 'services' ? 'services' : 'timeline';
  filters.trace = q.get('trace') ?? '';
  filters.person = q.get('person') ?? '';
  filters.modes = new Set((q.get('mode') ?? '').split(',').filter(Boolean));
  filters.decisions = new Set((q.get('decision') ?? '').split(',').filter(Boolean));
}

// --- Rendering --------------------------------------------------------------------------------

const time = (ts) => String(ts ?? '').slice(11, 23);

function rowHtml(e) {
  const d = decisionOf(e);
  const mark = d === 'ALLOW' ? '<span class="mark ALLOW" aria-hidden="true">✓</span>' : d === 'DENY' ? '<span class="mark DENY" aria-hidden="true">✕</span>' : '';
  return `
    <div class="row ${d}" role="button" tabindex="0" data-id="${e.id}" aria-selected="${selected === e.id}">
      <span class="rail" aria-hidden="true"></span>
      <span class="time">${esc(time(e.ts))}</span>
      <span><span class="svc ${esc(e.service)}">${esc(SERVICES[e.service] ?? e.service)}</span></span>
      <span class="what">
        <span class="sentence">${mark}${esc(sentence(e))}</span>
        ${e.reason ? `<div class="reason">${esc(e.reason)}</div>` : ''}
      </span>
      <span class="chainc">${chainHtml(e)}</span>
      <span class="perm">${permHtml(e)}</span>
      <span class="tr">${e.trace ? `<button data-trace="${esc(e.trace)}" title="Show only this trace">${esc(e.trace)}</button>` : ''}</span>
    </div>`;
}

function cardHtml(e) {
  const d = decisionOf(e);
  return `
    <div class="card ${d}" role="button" tabindex="0" data-id="${e.id}" aria-selected="${selected === e.id}">
      <div class="top"><span>${esc(time(e.ts))}</span><span>${esc(e.trace ?? '')}</span></div>
      <div class="sentence">${esc(sentence(e))}</div>
      ${e.reason ? `<div class="reason">${esc(e.reason)}</div>` : ''}
      <div>${chainHtml(e)}</div>
    </div>`;
}

function emptyHtml() {
  if (all.length) return '<p class="empty"><b>No line matches these filters.</b> Clear the filters to see everything.</p>';
  return `<p class="empty"><b>Nothing logged yet.</b> Sign in to the employee portal and ask the HR agent something. Each decision the agents and servers make shows up here as it happens: who acted, for whom, with which permission, and whether it was allowed.</p>`;
}

function render() {
  queued = false;
  const shown = all.filter(matches);
  const view = $('view');
  const atBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 40;

  if (filters.view === 'timeline') {
    let last = null;
    const parts = [];
    for (const e of shown) {
      if (e.trace !== last) parts.push(`<div class="trace-break">${esc(e.trace ?? 'no trace')}</div>`);
      last = e.trace;
      parts.push(rowHtml(e));
    }
    view.innerHTML = shown.length ? `<div class="rows">${parts.join('')}</div>` : emptyHtml();
  } else {
    // Each column scrolls on its own; one that was at its bottom keeps following new lines.
    const before = {};
    view.querySelectorAll('.col').forEach((c) => {
      before[c.dataset.key] = { top: c.scrollTop, follow: c.scrollHeight - c.scrollTop - c.clientHeight < 40 };
    });
    view.innerHTML = shown.length || all.length ? `<div class="columns">${Object.entries(SERVICES).map(([key, name]) => {
      const mine = shown.filter((e) => e.service === key);
      return `<section class="col" data-key="${key}" aria-label="${name}"><h2>${name}<small>${mine.length} line${mine.length === 1 ? '' : 's'}</small></h2>${mine.map(cardHtml).join('')}</section>`;
    }).join('')}</div>` : emptyHtml();
    view.querySelectorAll('.col').forEach((c) => {
      const b = before[c.dataset.key];
      c.scrollTop = !b || b.follow ? c.scrollHeight : b.top;
    });
  }
  if (atBottom) view.scrollTop = view.scrollHeight;

  const allowed = shown.filter((e) => e.decision === 'ALLOW').length;
  const refused = shown.filter((e) => e.decision === 'DENY').length;
  $('counts').innerHTML = `
    <span><span class="n">${shown.length}</span><span class="k">lines</span></span>
    <span class="allow"><span class="n">${allowed}</span><span class="k">allowed</span></span>
    <span class="deny"><span class="n">${refused}</span><span class="k">refused</span></span>
    <span class="live ${live ? 'on' : ''}">${live ? 'Live' : 'Reconnecting'}</span>`;

  const people = [...new Set(all.map((e) => e.sub).filter(isPerson))].sort();
  const select = $('f-person');
  const want = ['', ...people].join('|');
  if (select.dataset.options !== want) {
    select.innerHTML = `<option value="">Everyone</option>${people.map((p) => `<option value="${esc(p)}">${esc(personName(p))}</option>`).join('')}`;
    select.dataset.options = want;
  }
  select.value = filters.person;
}

const schedule = () => {
  if (!queued) {
    queued = true;
    requestAnimationFrame(render);
  }
};

// --- Details drawer ---------------------------------------------------------------------------

function jsonHtml(value) {
  return esc(JSON.stringify(value, null, 2))
    .replace(/(&quot;[^&]*?&quot;)(\s*:)/g, '<span class="k">$1</span>$2')
    .replace(/(:\s*)(&quot;.*?&quot;)/g, '$1<span class="s">$2</span>');
}

function openDrawer(id) {
  const e = all.find((x) => x.id === id);
  const drawer = $('drawer');
  if (!e) return closeDrawer();
  selected = id;
  const p = partiesOf(e);
  const rows = [
    ['Service', SERVICES[e.service] ?? e.service],
    ['Time', e.ts?.replace('T', ' ').replace('Z', ' UTC')],
    ['Trace', e.trace, true],
    ['Mode', e.mode],
    ['Subject', e.sub ? `${e.sub}${PEOPLE[e.sub] ? ` (${PEOPLE[e.sub]})` : ''}` : null, true],
    ['Acting', p?.by.length ? p.by.join(' > ') : null, true],
    ['Caller', e.caller, true],
    ['Audience', e.aud, true],
    ['Needs', e.need, true],
    ['Got', e.perms?.join(' '), true],
    ['Held', e.had?.join(' '), true],
    ['Reason', e.reason],
    ['Detail', e.detail, true],
  ].filter(([, v]) => v);
  drawer.innerHTML = `
    <button class="link close" id="close">Close</button>
    <h2>${esc(sentence(e))}</h2>
    <div>${chainHtml(e)}</div>
    <dl>${rows.map(([k, v, mono]) => `<dt>${k}</dt><dd class="${mono ? 'mono' : ''}">${esc(v)}</dd>`).join('')}</dl>
    ${e.claims ? `<h3 class="small">Token claims</h3><pre>${jsonHtml(e.claims)}</pre><p class="note">Decoded claims as the service saw them, without iat and nbf. Tokens themselves never leave the services.</p>` : '<p class="note">This line carries no token claims.</p>'}`;
  drawer.hidden = false;
  $('close').onclick = closeDrawer;
  schedule();
}

function closeDrawer() {
  selected = null;
  $('drawer').hidden = true;
  schedule();
}

// --- Wiring -----------------------------------------------------------------------------------

function wire() {
  readUrl();
  $('f-trace').value = filters.trace;
  const pressed = () => {
    document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === filters.view)));
    document.querySelectorAll('[data-mode]').forEach((b) => b.setAttribute('aria-pressed', String(filters.modes.has(b.dataset.mode))));
    document.querySelectorAll('[data-decision]').forEach((b) => b.setAttribute('aria-pressed', String(filters.decisions.has(b.dataset.decision))));
  };
  pressed();
  const changed = () => {
    pressed();
    syncUrl();
    schedule();
  };

  document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => { filters.view = b.dataset.view; changed(); }));
  const toggle = (set, value) => (set.has(value) ? set.delete(value) : set.add(value));
  document.querySelectorAll('[data-mode]').forEach((b) => b.addEventListener('click', () => { toggle(filters.modes, b.dataset.mode); changed(); }));
  document.querySelectorAll('[data-decision]').forEach((b) => b.addEventListener('click', () => { toggle(filters.decisions, b.dataset.decision); changed(); }));
  $('f-trace').addEventListener('input', (ev) => { filters.trace = ev.target.value; changed(); });
  $('f-person').addEventListener('change', (ev) => { filters.person = ev.target.value; changed(); });
  $('reset').addEventListener('click', () => {
    Object.assign(filters, { trace: '', person: '', modes: new Set(), decisions: new Set() });
    $('f-trace').value = '';
    changed();
  });
  $('wipe').addEventListener('click', async () => {
    if (!confirm('Empty the log? Every line is removed for everyone viewing it.')) return;
    await fetch('/clear', { method: 'POST', headers: { 'x-log-console': 'clear' } });
  });

  $('view').addEventListener('click', (ev) => {
    const traceBtn = ev.target.closest('[data-trace]');
    if (traceBtn) {
      ev.stopPropagation();
      filters.trace = traceBtn.dataset.trace;
      $('f-trace').value = filters.trace;
      return changed();
    }
    const item = ev.target.closest('[data-id]');
    if (item) openDrawer(Number(item.dataset.id));
  });
  $('view').addEventListener('keydown', (ev) => {
    const item = ev.target.closest('[data-id]');
    if (item && (ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      openDrawer(Number(item.dataset.id));
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && selected !== null) closeDrawer();
  });
}

async function connect() {
  const known = new Set(all.map((e) => e.id));
  try {
    for (const e of await (await fetch('/lines')).json()) if (!known.has(e.id)) { learn(e); all.push(e); }
    all.sort((a, b) => a.id - b.id);
  } catch { /* the stream retries */ }
  schedule();
  const stream = new EventSource('/stream');
  stream.onopen = () => { live = true; schedule(); };
  stream.onerror = () => { live = false; schedule(); };
  stream.onmessage = (msg) => {
    const e = JSON.parse(msg.data);
    if (e.cleared) {
      all.length = 0;
      closeDrawer();
    } else if (!all.length || all.at(-1).id < e.id) {
      learn(e);
      all.push(e);
      if (all.length > 5000) all.shift();
    }
    schedule();
  };
}

async function loadNames() {
  try {
    const names = await (await fetch('/names.json')).json();
    Object.assign(AGENTS, names.agents);
    Object.assign(SERVICE_AGENT, names.serviceAgent);
    Object.assign(PEOPLE, names.people);
  } catch { /* lines still show, with IDs instead of names */ }
}

wire();
loadNames().then(connect);
