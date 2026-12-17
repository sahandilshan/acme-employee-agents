// The one place each HR or IT server decides who may come in. The REST middleware and the MCP tool
// wrapper both call it, so every decision is made and logged the same way.
//
//   REST      people only: their own portal token, no act, no agent's own token.
//   MCP       agents only: the configured agent's own token, or a person's token whose current actor
//             (act.sub) is that agent. Each tool then says which of the two it runs on.
//   assigned  a resolver agent only: its own token, holding the route's permission, and only for the
//             ticket it was onboarded for.

import { bearer, verify, describe, scopes, TokenError } from './tokens.js';
import { portalClientId, agentNames } from './config.js';
import { newTrace } from './log.js';

export function traceOf(req) {
  const value = req.headers['x-trace-id'];
  return typeof value === 'string' && /^t-[0-9a-f]{4,16}$/.test(value) ? value : newTrace();
}

export function createGate({ log, restAudience, mcpAudience, agentId }) {
  const agentName = agentNames[agentId];

  function deny(base, reason) {
    log({ ...base, decision: 'DENY', reason });
    return { ok: false, reason };
  }

  // REST: a person's own token from the portal, holding the route's permission.
  function rest(permission) {
    return async (req, res, next) => {
      const trace = traceOf(req);
      req.trace = trace;
      const target = `${req.method} ${req.route?.path ?? req.path}`;
      const base = { trace, kind: 'REST', target, need: permission };
      let claims;
      try {
        claims = await verify(bearer(req), restAudience);
      } catch (err) {
        const result = deny({ ...base, ...(err.claims ? describe(err.claims) : {}) }, err.reason ?? err.message);
        return res.status(401).json({ error: 'invalid_token', message: result.reason });
      }
      const facts = { ...base, ...describe(claims) };
      if (facts.mode !== 'user') {
        const reason = facts.mode === 'delegated'
          ? `a token with an actor (${facts.act.join(' > ')}) can't use the people's API`
          : "an agent's own token can't use the people's API";
        return res.status(403).json({ error: 'forbidden', message: deny(facts, reason).reason });
      }
      if (claims.client_id !== portalClientId) {
        return res.status(403).json({ error: 'forbidden', message: deny(facts, `token was issued to ${claims.client_id}, not the portal`).reason });
      }
      if (!scopes(claims).has(permission)) {
        return res.status(403).json({ error: 'forbidden', message: deny(facts, `missing ${permission}`).reason });
      }
      log({ ...facts, decision: 'ALLOW' });
      req.claims = claims;
      next();
    };
  }

  // MCP endpoint: runs for every MCP request before any tool. Only refusals are logged here; each
  // tool call logs its own decision.
  async function mcpEntry(req) {
    const trace = traceOf(req);
    const base = { trace, kind: 'MCP', target: 'connect' };
    let claims;
    try {
      claims = await verify(bearer(req), mcpAudience);
    } catch (err) {
      return { ...deny({ ...base, ...(err.claims ? describe(err.claims) : {}) }, err.reason ?? err.message), status: 401, trace };
    }
    const facts = { ...base, ...describe(claims) };
    if (facts.mode === 'user') {
      return { ...deny(facts, 'people use the REST API; MCP is for agents'), status: 403, trace };
    }
    if (facts.mode === 'own' && claims.sub !== agentId) {
      return { ...deny(facts, `only ${agentName} may use this MCP server`), status: 403, trace };
    }
    if (facts.mode === 'delegated' && facts.act[0] !== agentId) {
      return { ...deny(facts, `current actor must be ${agentId}`), status: 403, trace };
    }
    return { ok: true, claims, trace };
  }

  // One MCP tool call. runsAs is 'own' (the agent itself) or 'delegated' (for a person).
  function tool(ctx, name, { runsAs, need }) {
    const facts = { trace: ctx.trace, kind: 'MCP', target: name, need, ...describe(ctx.claims) };
    if (facts.mode !== runsAs) {
      const reason = runsAs === 'own'
        ? `${name} runs on ${agentName}'s own identity, not for a person`
        : `${name} acts for a person; ${agentName}'s own token can't use it`;
      return deny(facts, reason);
    }
    if (!scopes(ctx.claims).has(need)) return deny(facts, `missing ${need}`);
    log({ ...facts, decision: 'ALLOW' });
    return { ok: true };
  }

  // REST for a resolver agent: its own token, holding the route's permission, which every resolver's
  // role grants, and it must be the agent assigned to the ticket in the path.
  function assigned(permission, findTicket) {
    return async (req, res, next) => {
      const trace = traceOf(req);
      req.trace = trace;
      const ticket = findTicket(req.params.id);
      const base = { trace, kind: 'REST', target: `${req.method} ${req.route?.path ?? req.path}`, need: `${permission}, assigned to ${req.params.id}` };
      let claims;
      try {
        claims = await verify(bearer(req), restAudience);
      } catch (err) {
        const result = deny({ ...base, ...(err.claims ? describe(err.claims) : {}) }, err.reason ?? err.message);
        return res.status(401).json({ error: 'invalid_token', message: result.reason });
      }
      const facts = { ...base, ...describe(claims) };
      if (facts.mode !== 'own') {
        return res.status(403).json({ error: 'forbidden', message: deny(facts, "only a resolver agent's own token can work on a ticket").reason });
      }
      if (!scopes(claims).has(permission)) {
        return res.status(403).json({ error: 'forbidden', message: deny(facts, `missing ${permission}`).reason });
      }
      if (!ticket?.resolver?.agentId || ticket.resolver.agentId !== claims.sub) {
        return res.status(403).json({ error: 'forbidden', message: deny(facts, `${claims.sub} isn't the agent assigned to ${req.params.id}`).reason });
      }
      // The identity server stops issuing tokens at the lifespan end; one issued just before stops here.
      if (ticket.resolver.lifespan === 'EXPIRED' || Date.parse(ticket.resolver.validUntil) <= Date.now()) {
        return res.status(403).json({ error: 'forbidden', message: deny(facts, `${claims.sub}'s lifespan has ended`).reason });
      }
      log({ ...facts, decision: 'ALLOW' });
      req.claims = claims;
      req.ticket = ticket;
      next();
    };
  }

  return { rest, mcpEntry, tool, assigned };
}

export { TokenError };
