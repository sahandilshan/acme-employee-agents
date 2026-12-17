// Resolver agents. For every new ticket the IT server onboards a new agent in Choreo Identity &
// Access Management, with a lifespan of RESOLVER_LIFESPAN_SECONDS (five minutes by default), and
// hands it the ticket:
//
//   1. The IT service signs in with its own application, whose role grants the organization permission
//      (org) on the identity server's own resource server, and registers the agent with POST /agents:
//      client credentials only, its own secret, and a validUntil.
//   2. The new agent signs in with that secret, reads its ticket and reports through the IT server's
//      resolver API, which lets in only the agent assigned to the ticket. It asks for a new token at
//      every step, so the identity server decides at every step whether it may still act.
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
import { iamUrl, itService, resolverLifespanSeconds, agentAdminScopes, agents, resources } from '../lib/config.js';
import { createClient } from '../lib/iam.js';
import { createLogger } from '../lib/log.js';
import { describe, scopes } from '../lib/tokens.js';
import * as it from './tickets.js';

const NAME_PREFIX = 'IT Resolver';
const WORK_PAUSE_MS = 4000; // long enough for "working on it" to show before the answer
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class AdminError extends Error {
  constructor(status, body) {
    const text = body?.description?.defaultValue ?? body?.message?.defaultValue ?? body?.message ?? `HTTP ${status}`;
    super(body?.code ? `${body.code}: ${text}` : text);
    this.status = status;
  }
}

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
  let template = null; // where resolvers go: the IT Agent's type, organization unit and project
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

  // Resolvers sit next to the IT Agent: same agent type, organization unit and project.
  async function placement(trace) {
    if (template) return template;
    const itAgent = await agentsApi('GET', `/agents/${encodeURIComponent(agents.it)}`, null, trace);
    template = { type: itAgent.type || 'default', ouId: itAgent.ouId, projectId: itAgent.projectId };
    return template;
  }

  // The lifespan end, at whole seconds in UTC as the identity server stores it.
  const lifespanEnd = () => new Date(Math.floor(Date.now() / 1000) * 1000 + resolverLifespanSeconds * 1000).toISOString().replace('.000Z', 'Z');

  async function register(ticket, trace) {
    await cleaned;
    const where = await placement(trace);
    const validUntil = lifespanEnd();
    const body = (name) => ({
      type: where.type,
      ...(where.ouId ? { ouId: where.ouId } : {}),
      ...(where.projectId ? { projectId: where.projectId } : {}),
      description: `Works on ${ticket.id} for ${ticket.personName}. Onboarded by the IT service.`,
      attributes: { name },
      validUntil,
      inboundAuthConfig: [{ type: 'oauth2', config: { grantTypes: ['client_credentials'], tokenEndpointAuthMethod: 'client_secret_basic' } }],
    });
    // Names are unique in the organization, and ticket numbers start again after a reset.
    let created;
    try {
      created = await agentsApi('POST', '/agents', body(`${NAME_PREFIX} for ${ticket.id}`), trace);
    } catch (err) {
      if (err.status !== 409) throw err;
      created = await agentsApi('POST', '/agents', body(`${NAME_PREFIX} for ${ticket.id} (${randomBytes(2).toString('hex')})`), trace);
    }
    const oauth = created.inboundAuthConfig?.find((c) => c.type === 'oauth2')?.config ?? {};
    if (!oauth.clientId || !oauth.clientSecret) {
      // Nothing could sign in as it, so it shouldn't stay behind.
      await agentsApi('DELETE', `/agents/${encodeURIComponent(created.id)}`, null, trace).catch(() => {});
      throw new Error('the identity server returned no client credentials for the new agent');
    }
    return { id: created.id, name: created.attributes?.name ?? `${NAME_PREFIX} for ${ticket.id}`, validUntil: created.validUntil ?? validUntil, clientId: oauth.clientId, clientSecret: oauth.clientSecret };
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
    log({ trace, kind: 'AGENT', decision: 'INFO', target: 'onboard', mode: 'own', sub: own.sub, agent: agent.id, names, detail: `${agent.name}, lifespan ends ${agent.validUntil}` });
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
      const res0 = await client.clientCredentials({ resource: resources.itApi });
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
      const res = await client.clientCredentials({ resource: resources.itApi });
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
