// Resolver agents. For every new ticket the IT server onboards a new agent in Choreo Identity &
// Access Management, with a lifespan of RESOLVER_LIFESPAN_SECONDS (five minutes by default), and
// hands it the ticket:
//
//   1. The IT service signs in with its own application, whose role grants the organization permission
//      (org) on the identity server's own resource server, and runs the IT Ticket Resolver Onboarding
//      flow (RESOLVER_FLOW_HANDLE), an administration flow, with POST /flow/execute. It gives the flow
//      every value at the start: agent type, organization unit, name, description, model provider and
//      the lifespan end (validUntil). The flow creates the agent with client credentials only, owned
//      by the IT service, assigns it the IT resolver role, and returns its secret once.
//   2. The new agent signs in with that secret and asks for ticket:resolve, the one permission its
//      role grants. It reads its ticket and reports through the IT server's resolver API, which lets
//      in only a token with ticket:resolve from the agent assigned to the ticket. It asks for a new
//      token at every step, so the identity server decides at every step whether it may still act.
//   3. It decides on its own whether it can resolve the ticket (Gemini, or a few rules without a key).
//   4. When the lifespan ends, the identity server reports the agent EXPIRED and refuses it tokens.
//      The IT server checks both, and marks the resolver expired on the ticket once the identity
//      server reports it so.
//
// Expired resolvers stay in your organization until the IT server next starts (./reset.sh): it then
// deletes the expired resolvers it owns.

import { randomBytes } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { decodeJwt } from 'jose';
import { iamUrl, itService, resolverLifespanSeconds, agentAdminScopes, resolverFlowHandle, agents, resources } from '../lib/config.js';
import { createClient } from '../lib/iam.js';
import { createLogger } from '../lib/log.js';
import { describe, scopes } from '../lib/tokens.js';
import * as it from './tickets.js';

const NAME_PREFIX = 'IT Resolver';
// What a resolver asks for: the IT resolver role, which the onboarding flow assigns, grants it.
const RESOLVE = 'ticket:resolve';
const WORK_PAUSE_MS = 4000; // long enough for "working on it" to show before the answer
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class AdminError extends Error {
  constructor(status, body) {
    const text = body?.description?.defaultValue ?? body?.message?.defaultValue ?? body?.message ?? `HTTP ${status}`;
    super(body?.code ? `${body.code}: ${text}` : text);
    this.status = status;
    this.code = body?.code;
  }
}

// The flow errors for attributes, such as the name, that already belong to another agent: the flow
// finds an agent with all the same attributes before creating one (FET-1007, or FET-1024 in the
// target organization unit), or, when another attribute such as the model provider differs, the
// create itself is refused (FET-1080). Then the error for a flow ID that no longer exists.
const NAME_TAKEN = new Set(['FET-1007', 'FET-1024', 'FET-1080']);
const FLOW_NOT_FOUND = 'FLM-1003';

export function createResolvers({ log, selfUrl }) {
  const rlog = createLogger('it-resolver');
  if (!itService.enabled) {
    log({ kind: 'AGENT', decision: 'INFO', target: 'resolvers off', detail: 'IT_SERVICE_CLIENT_ID and IT_SERVICE_CLIENT_SECRET are not set, so no resolver agents are onboarded' });
    return { enabled: false, onboard: async () => null, cleanUp: async () => {} };
  }

  const service = createClient({ clientId: itService.clientId, clientSecret: itService.clientSecret });
  const gemini = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }) : null;
  const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
  let own = null; // the IT service's token: { token, exp, sub }
  let template = null; // where resolvers go: the IT Agent's agent type and organization unit
  let flow = null; // the onboarding flow: { id, name }
  let cleaned = Promise.resolve(); // the startup clean-up: onboarding waits for it, so names are free again

  // The IT service's own token, for the agents API.
  async function serviceToken(trace) {
    if (own && own.exp - 30 > Date.now() / 1000) return own;
    const res = await service.clientCredentials({ scope: agentAdminScopes, resource: iamUrl });
    const claims = decodeJwt(res.access_token);
    own = { token: res.access_token, exp: claims.exp, sub: claims.sub };
    log({ trace, kind: 'TOKEN', decision: 'INFO', target: 'client_credentials', ...describe(claims), perms: [...scopes(claims)], names: { [claims.sub]: { name: 'IT service', cls: 'other' } } });
    return own;
  }

  async function agentsApi(method, path, body, trace) {
    const { token } = await serviceToken(trace);
    const res = await fetch(`${iamUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new AdminError(res.status, out);
    return out;
  }

  // Resolvers sit next to the IT Agent: same agent type and organization unit.
  async function placement(trace) {
    if (template) return template;
    const itAgent = await agentsApi('GET', `/agents/${encodeURIComponent(agents.it)}`, null, trace);
    template = { type: itAgent.type || 'default', ouId: itAgent.ouId };
    return template;
  }

  // The onboarding flow, found by its handle among the organization's administration flows.
  async function onboardingFlow(trace) {
    if (flow) return flow;
    for (let offset = 0; ; offset += 100) {
      const page = await agentsApi('GET', `/flows?flowType=ADMINISTRATION&limit=100&offset=${offset}`, null, trace);
      const found = (page?.flows ?? []).find((f) => f.handle === resolverFlowHandle);
      if (found) {
        flow = { id: found.id, name: found.name ?? resolverFlowHandle };
        return flow;
      }
      if (!page?.flows?.length || offset + page.flows.length >= (page.totalResults ?? 0)) break;
    }
    throw new Error(`no administration flow has the handle ${resolverFlowHandle}`);
  }

  // Runs the onboarding flow with every value at the start, and returns what it created and the flow's
  // name. It finishes in one step, or stops: a flow that pauses to ask for something (a value the sample
  // didn't give) counts as a failure too. A flow deleted and created again while the IT server ran has
  // a new ID, so a flow that isn't found is looked up again once.
  async function runFlow(inputs, trace, retry = true) {
    const current = await onboardingFlow(trace);
    let step;
    try {
      step = await agentsApi('POST', '/flow/execute', { flowId: current.id, verbose: true, inputs }, trace);
    } catch (err) {
      if (!retry || err.code !== FLOW_NOT_FOUND) throw err;
      if (flow === current) flow = null;
      return runFlow(inputs, trace, false);
    }
    const data = step?.data?.additionalData ?? {};
    if (step?.flowStatus === 'COMPLETE') return { created: data, flowName: current.name };
    // A step after provisioning that stops the flow would leave an agent nobody can sign in as.
    if (data.agentId) await agentsApi('DELETE', `/agents/${encodeURIComponent(data.agentId)}`, null, trace).catch(() => {});
    if (step?.flowStatus === 'ERROR') throw new AdminError(null, step.error ?? { message: `the ${resolverFlowHandle} flow stopped with an error` });
    const asks = (step?.data?.inputs ?? []).map((i) => i.identifier).join(', ');
    throw new Error(`the ${resolverFlowHandle} flow stopped${asks ? ` to ask for ${asks}` : ''}`);
  }

  // The lifespan end, at whole seconds in UTC as the identity server stores it.
  const lifespanEnd = () => new Date(Math.floor(Date.now() / 1000) * 1000 + resolverLifespanSeconds * 1000).toISOString().replace('.000Z', 'Z');

  async function register(ticket, trace) {
    await cleaned;
    const where = await placement(trace);
    const validUntil = lifespanEnd();
    const inputs = (name) => ({
      agentType: where.type,
      ...(where.ouId ? { ouId: where.ouId } : {}),
      name,
      description: `Works on ${ticket.id} for ${ticket.personName}. Onboarded by the IT service.`,
      modelProvider: gemini ? 'gemini' : 'custom', // without a Gemini key it decides with rules
      validUntil,
    });
    // Names are unique in the organization, and ticket numbers start again after a reset.
    let name = `${NAME_PREFIX} for ${ticket.id}`;
    let run;
    try {
      run = await runFlow(inputs(name), trace);
    } catch (err) {
      if (!NAME_TAKEN.has(err.code)) throw err;
      name = `${NAME_PREFIX} for ${ticket.id} (${randomBytes(2).toString('hex')})`;
      run = await runFlow(inputs(name), trace);
    }
    const { created, flowName } = run;
    if (!created.agentId || !created.clientId || !created.clientSecret) {
      // Nothing could sign in as it, so it shouldn't stay behind.
      if (created.agentId) await agentsApi('DELETE', `/agents/${encodeURIComponent(created.agentId)}`, null, trace).catch(() => {});
      throw new Error(`the ${resolverFlowHandle} flow returned no client credentials for the new agent`);
    }
    return { id: created.agentId, name, validUntil, flowName, clientId: created.clientId, clientSecret: created.clientSecret };
  }

  // Onboards a resolver for a new ticket and starts it. Resolves once the agent exists (or failed), so
  // the caller can say who is on the ticket; the agent then works in the background.
  async function onboard(ticket, trace) {
    it.resolverOnboarding(ticket);
    let agent;
    try {
      agent = await register(ticket, trace);
    } catch (err) {
      log({ trace, kind: 'AGENT', decision: 'DENY', target: 'onboard', reason: err.message, detail: `no resolver for ${ticket.id}` });
      it.resolverUnavailable(ticket);
      return null;
    }
    const names = { [agent.id]: { name: agent.name, cls: 'resolver' }, [own.sub]: { name: 'IT service', cls: 'other' } };
    log({ trace, kind: 'AGENT', decision: 'INFO', target: 'onboard', mode: 'own', sub: own.sub, agent: agent.id, names, flow: agent.flowName, detail: `${agent.name} through the ${agent.flowName} flow, lifespan ends ${agent.validUntil}` });
    it.assignResolver(ticket, { agentId: agent.id, name: agent.name, validUntil: agent.validUntil });
    work(agent, ticket, trace, names);
    const wait = Math.max(0, Date.parse(agent.validUntil) - Date.now()) + 5000;
    setTimeout(() => afterLifespan(agent, ticket, trace, names), wait).unref();
    return ticket.resolver;
  }

  // The resolver itself: its own credentials, its own token at every step, and its own decision.
  async function work(agent, ticket, trace, names) {
    const client = createClient({ clientId: agent.clientId, clientSecret: agent.clientSecret });
    async function call(method, path, body) {
      const res0 = await client.clientCredentials({ resource: resources.itApi, scope: RESOLVE });
      const claims = decodeJwt(res0.access_token);
      rlog({ trace, kind: 'TOKEN', decision: 'INFO', target: 'client_credentials', ...describe(claims), perms: [...scopes(claims)], names });
      const res = await fetch(`${selfUrl}/resolver/tickets/${encodeURIComponent(ticket.id)}${path}`, {
        method,
        headers: { authorization: `Bearer ${res0.access_token}`, 'x-trace-id': trace, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.message ?? `HTTP ${res.status}`);
      return out;
    }
    try {
      const context = await call('GET', '');
      await call('POST', '/report', { state: 'working' });
      rlog({ trace, kind: 'WORK', decision: 'INFO', target: 'working', mode: 'own', sub: agent.id, names, detail: ticket.id });
      const [decision] = await Promise.all([decide(context, trace, agent, names), sleep(WORK_PAUSE_MS)]);
      await call('POST', '/report', { state: decision.resolved ? 'resolved' : 'unresolved', note: decision.note });
      rlog({ trace, kind: 'WORK', decision: 'INFO', target: decision.resolved ? 'resolved' : 'unresolved', mode: 'own', sub: agent.id, names, detail: `${ticket.id} (decided by ${decision.by})` });
    } catch (err) {
      rlog({ trace, kind: 'ERROR', decision: 'DENY', target: 'work', mode: 'own', sub: agent.id, names, reason: err.message });
      it.resolverFailed(ticket);
    }
  }

  const SYSTEM = [
    'You are an IT resolver agent at Acme, onboarded for one ticket only. You get the ticket, the closest help article and the current service status.',
    "Resolve the ticket only when the help article's steps fix the person's problem and the service involved is working.",
    "Don't resolve it when the service involved has an outage or is degraded, when no article fits, or when it needs access or hardware that a person must approve or replace: say why, and that the IT team takes over.",
    'Reply as JSON: resolved (boolean) and note, one or two plain sentences to the person. When you resolve it, give the steps briefly.',
  ].join(' ');

  async function decide(context, trace, agent, names) {
    if (gemini) {
      try {
        const res = await gemini.models.generateContent({
          model,
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(context) }] }],
          config: {
            systemInstruction: SYSTEM,
            temperature: 0.2,
            responseMimeType: 'application/json',
            responseJsonSchema: { type: 'object', properties: { resolved: { type: 'boolean' }, note: { type: 'string' } }, required: ['resolved', 'note'] },
            abortSignal: AbortSignal.timeout(20000), // then the rules decide
          },
        });
        const out = JSON.parse(res.text);
        if (typeof out.resolved === 'boolean' && typeof out.note === 'string' && out.note.trim()) return { resolved: out.resolved, note: out.note, by: 'Gemini' };
      } catch (err) {
        rlog({ trace, kind: 'WORK', decision: 'INFO', target: 'rules', mode: 'own', sub: agent.id, names, reason: `Gemini failed, rules decide: ${err.message}` });
      }
    }
    return { ...rules(context), by: 'rules' };
  }

  function rules({ help }) {
    const svc = help.found ? help.service : null;
    if (svc && svc.status !== 'operational') return { resolved: false, note: `${svc.name} has ${svc.status === 'outage' ? 'an outage' : 'a problem'} right now, so the IT team takes over. ${svc.note ?? ''}`.trim() };
    if (help.found) return { resolved: true, note: `${help.article.title}: ${help.article.steps.join(' ')}` };
    return { resolved: false, note: 'No help article covers this, so the IT team takes over.' };
  }

  // After the lifespan: how the identity server sees the agent now, and one token request it refuses.
  // The ticket shows the resolver expired only once the identity server says so; until then it asks
  // again, a few times, ten seconds apart.
  async function afterLifespan(agent, ticket, trace, names, attempt = 1) {
    let phase = null;
    try {
      const now = await agentsApi('GET', `/agents/${encodeURIComponent(agent.id)}`, null, trace);
      phase = now.lifespan?.phase ?? 'unknown';
      log({ trace, kind: 'AGENT', decision: 'INFO', target: 'lifespan', mode: 'own', sub: own.sub, agent: agent.id, names, phase, detail: `${agent.name}: the identity server reports its lifespan ${phase}` });
    } catch (err) {
      log({ trace, kind: 'AGENT', decision: 'DENY', target: 'lifespan', mode: 'own', sub: own.sub, agent: agent.id, names, reason: err.message });
    }
    if (phase !== 'EXPIRED') {
      if (attempt < 4) setTimeout(() => afterLifespan(agent, ticket, trace, names, attempt + 1), 10000).unref();
      return;
    }
    try {
      const client = createClient({ clientId: agent.clientId, clientSecret: agent.clientSecret });
      const res = await client.clientCredentials({ resource: resources.itApi, scope: RESOLVE });
      rlog({ trace, kind: 'TOKEN', decision: 'INFO', target: 'client_credentials', ...describe(decodeJwt(res.access_token)), names, detail: 'still issued after the lifespan ended' });
    } catch (err) {
      rlog({ trace, kind: 'TOKEN', decision: 'DENY', target: 'client_credentials', mode: 'own', sub: agent.id, names, reason: `its lifespan ended: ${err.message}` });
    }
    agent.clientSecret = null; // nothing left to sign in with
    it.resolverExpired(ticket);
  }

  // Deletes the expired resolvers this IT service owns. Runs when the IT server starts.
  function cleanUp() {
    cleaned = removeExpired();
    return cleaned;
  }

  async function removeExpired() {
    const trace = 't-start';
    try {
      const { sub } = await serviceToken(trace);
      const owned = [];
      for (let offset = 0; ; offset += 100) {
        const page = await agentsApi('GET', `/agents?limit=100&offset=${offset}&filter=${encodeURIComponent(`owner eq "${sub}"`)}`, null, trace);
        owned.push(...(page?.agents ?? []));
        if (!page?.agents?.length || owned.length >= (page.totalResults ?? 0)) break;
      }
      for (const listed of owned) {
        if (!String(listed.attributes?.name ?? '').startsWith(NAME_PREFIX)) continue;
        const a = listed.lifespan || listed.validUntil ? listed : await agentsApi('GET', `/agents/${encodeURIComponent(listed.id)}`, null, trace);
        const ended = a.lifespan?.phase === 'EXPIRED' || (a.validUntil && Date.parse(a.validUntil) <= Date.now());
        if (!ended) continue;
        await agentsApi('DELETE', `/agents/${encodeURIComponent(a.id)}`, null, trace);
        log({ trace, kind: 'AGENT', decision: 'INFO', target: 'delete', mode: 'own', sub, agent: a.id, names: { [a.id]: { name: a.attributes?.name, cls: 'resolver' } }, detail: `${a.attributes?.name}, expired` });
      }
    } catch (err) {
      log({ trace, kind: 'AGENT', decision: 'DENY', target: 'clean up', reason: err.message });
    }
  }

  return { enabled: true, onboard, cleanUp };
}
