// The IT agent. People can't call it; other agents send it tasks.
//
//   POST /tasks   Authorization: the calling agent's own token (aud it-agent-tasks, it-agent:invoke)
//                 body.subjectToken: optional, a person's token for the IT MCP server whose current
//                 actor is the caller. It is the authority to act for that person.
//
// For company-wide work the IT agent uses its own token. For a person's tickets it exchanges the
// person's token at the token endpoint: the new token keeps the person as sub, puts the IT agent in front of the
// caller in act, and carries only the one permission the tool needs.

import express from 'express';
import { env, resources, agents, agentClientIds, agentNames } from '../lib/config.js';
import { createLogger, audName } from '../lib/log.js';
import { traceOf } from '../lib/gate.js';
import { bearer, verify, describe, scopes, actChain, who } from '../lib/tokens.js';
import { createClient } from '../lib/iam.js';
import { callTool } from '../lib/mcp.js';
import { createModel } from '../lib/llm.js';
import { tools, router } from './router.js';

const log = createLogger('it-agent');
const iam = createClient({ clientId: agentClientIds.it, clientSecret: env('CLIENT_SECRET') });
const itMcpUrl = env('IT_MCP_URL', 'http://localhost:8001/mcp');
const model = createModel({ apiKey: process.env.GEMINI_API_KEY, model: env('GEMINI_MODEL', 'gemini-3.8-flash'), tools, router });

const OWN_TOOLS = { service_health: 'it.status', troubleshoot: 'it.kb' };
const PERSON_TOOLS = { raise_ticket: 'it.ticket.create', my_ticket_updates: 'it.ticket.read' };
const isPersonTool = (name) => Object.hasOwn(PERSON_TOOLS, name);

// The IT agent's own token for the IT MCP server, reused until shortly before it expires.
let own = null;
async function ownToken(trace) {
  if (own && own.exp - 60 > Date.now() / 1000) {
    log({ trace, kind: 'TOKEN', decision: 'INFO', target: 'cached', mode: 'own', sub: agents.it, aud: 'it-mcp', perms: own.perms });
    return own.token;
  }
  const res = await iam.clientCredentials({ resource: resources.itMcp, scope: 'it.status it.kb' });
  const claims = JSON.parse(Buffer.from(res.access_token.split('.')[1], 'base64url'));
  own = { token: res.access_token, exp: claims.exp, perms: [...scopes(claims)] };
  log({ trace, kind: 'TOKEN', decision: 'INFO', target: 'client_credentials', ...describe(claims), perms: own.perms });
  return own.token;
}

// Swaps the person's token for one the IT agent may use, with only `scope`.
async function exchange(subjectToken, subjectClaims, scope, trace) {
  const before = describe(subjectClaims);
  try {
    const res = await iam.exchange({ subjectToken, resource: resources.itMcp, scope });
    const claims = JSON.parse(Buffer.from(res.access_token.split('.')[1], 'base64url'));
    const after = describe(claims);
    log({
      trace, kind: 'EXCHANGE', decision: 'INFO', target: 'token-exchange', mode: 'delegated', sub: claims.sub,
      act: after.act, aud: after.aud, perms: after.had, claims,
      detail: `from act=${before.act.join('>')} perms=${before.had.join(',')}`,
    });
    return { token: res.access_token, claims };
  } catch (err) {
    log({ trace, kind: 'EXCHANGE', decision: 'DENY', target: 'token-exchange', sub: subjectClaims.sub, act: before.act, need: scope, reason: err.message });
    throw err;
  }
}

const app = express();
app.use(express.json());

app.post('/tasks', async (req, res) => {
  const trace = traceOf(req);

  // 1. The caller must be an agent, with its own token, allowed to send the IT agent tasks.
  let caller;
  try {
    caller = await verify(bearer(req), resources.itAgentTasks);
  } catch (err) {
    log({ trace, kind: 'IN', decision: 'DENY', target: 'task', ...(err.claims ? describe(err.claims) : {}), need: 'it-agent:invoke', reason: err.reason ?? err.message });
    return res.status(401).json({ error: 'invalid_token', message: err.reason ?? err.message });
  }
  const callerFacts = { trace, kind: 'IN', target: 'task', need: 'it-agent:invoke', ...describe(caller), caller: caller.sub };
  if (callerFacts.mode !== 'own' || caller.sub_type !== 'agent') {
    const reason = callerFacts.mode === 'user' ? 'people cannot call the IT agent' : 'the caller must be an agent using its own token';
    log({ ...callerFacts, decision: 'DENY', reason });
    return res.status(403).json({ error: 'forbidden', message: reason });
  }
  if (!scopes(caller).has('it-agent:invoke')) {
    log({ ...callerFacts, decision: 'DENY', reason: 'missing it-agent:invoke' });
    return res.status(403).json({ error: 'forbidden', message: 'missing it-agent:invoke' });
  }

  // 2. An attached person token must be for the IT MCP server and name this caller as its current actor.
  const { task, subjectToken } = req.body ?? {};
  let person = null;
  if (subjectToken) {
    try {
      const claims = await verify(subjectToken, resources.itMcp);
      const chain = actChain(claims);
      if (chain[0] !== caller.sub) {
        const reason = `the person's token names ${chain[0] ?? 'no actor'}, not the caller ${caller.sub}`;
        log({ ...callerFacts, decision: 'DENY', sub: claims.sub, act: chain, reason });
        return res.status(403).json({ error: 'forbidden', message: reason });
      }
      person = { token: subjectToken, claims };
    } catch (err) {
      log({ ...callerFacts, decision: 'DENY', reason: `person's token: ${err.reason ?? err.message}` });
      return res.status(403).json({ error: 'forbidden', message: `person's token: ${err.reason ?? err.message}` });
    }
  }
  // With a person attached, the request is the caller acting for that person: say so on the line.
  log({
    ...callerFacts, decision: 'ALLOW',
    ...(person
      ? { mode: 'delegated', sub: person.claims.sub, act: actChain(person.claims), detail: `for ${who(person.claims)}: caller's own token plus the person's token` }
      : { mode: 'own', detail: 'no person: agents only' }),
    claims: caller,
  });

  // 3. Do the work. Each tool call picks its token: own, or the person's after exchange.
  const steps = [];
  const exchanged = {};
  async function execTool(name, args) {
    if (isPersonTool(name) && !person) {
      return { result: { refused: `${name} needs a person's authority, and this task came without one.` } };
    }
    let token;
    let by = [agents.it];
    if (isPersonTool(name)) {
      const need = PERSON_TOOLS[name];
      exchanged[need] ??= await exchange(person.token, person.claims, need, trace).catch((err) => ({ error: err.message }));
      if (exchanged[need].error) {
        steps.push({ tool: name, server: 'it-mcp', by, for: person.claims.sub, ok: false, note: exchanged[need].error });
        return { result: { refused: exchanged[need].error } };
      }
      token = exchanged[need].token;
      by = actChain(exchanged[need].claims);
    } else {
      token = await ownToken(trace);
    }
    const mode = isPersonTool(name) ? 'delegated' : 'own';
    log({ trace, kind: 'OUT', decision: 'INFO', target: `it-mcp ${name}`, mode, ...(person && mode === 'delegated' ? { sub: person.claims.sub, act: by } : {}) });
    const out = await callTool({ url: itMcpUrl, token, trace, name, args, clientName: 'acme-it-agent' });
    steps.push({ tool: name, server: 'it-mcp', by, for: mode === 'delegated' ? person.claims.sub : null, ok: out.ok, note: out.ok ? undefined : out.text });
    return { result: out.ok ? out.data : { refused: out.text } };
  }

  const personName = person ? person.claims.name ?? person.claims.username : null;
  const system = [
    "You are Acme's IT agent. Another agent sends you tasks; answer it in two or three plain sentences.",
    `Today is ${new Date().toISOString().slice(0, 10)}.`,
    person
      ? `This task is for ${personName}. You may use raise_ticket and my_ticket_updates for them, and service_health and troubleshoot for context.`
      : 'This task is for nobody in particular: use only service_health and troubleshoot.',
    'Raise a ticket only when the task asks for one. Mention ticket IDs and service status plainly.',
    'A new ticket may come back with a resolver agent onboarded for it: name that agent and say it is working on the ticket.',
  ].join(' ');
  try {
    const out = await model.run({ system, history: [], text: String(task ?? ''), context: { person: person?.claims, personName }, execTool });
    res.json({ trace, reply: out.reply, steps });
  } catch (err) {
    log({ trace, kind: 'ERROR', decision: 'INFO', target: 'task', reason: err.message });
    res.status(500).json({ trace, error: 'task_failed', message: "The IT Agent couldn't finish the task.", steps });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true, model: model.kind }));
const port = Number(env('PORT', '5002'));
app.listen(port, () => console.log(`[it-agent] tasks on :${port}, model: ${model.kind}, own scopes ${Object.values(OWN_TOOLS).join(' ')}, as ${agentNames[agents.it]} for ${audName(resources.itMcp)}`));
