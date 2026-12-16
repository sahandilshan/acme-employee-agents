// The IT server: one ticket service, two ways in.
//   /api  REST for people, with their own token from the portal (ticket:*)
//   /mcp  MCP for the IT agent only, with its own token or a person's token it obtained by
//         token exchange (it.*). A person's token held by any other agent is refused at the door.

import express from 'express';
import { z } from 'zod';
import { env, resources, agents } from '../lib/config.js';
import { createLogger } from '../lib/log.js';
import { createGate } from '../lib/gate.js';
import { actChain } from '../lib/tokens.js';
import { mountMcp, result, refused } from '../lib/mcp.js';
import * as it from './tickets.js';

const log = createLogger('it-server');
const gate = createGate({ log, restAudience: resources.itApi, mcpAudience: resources.itMcp, agentId: agents.it });
const app = express();
app.use(express.json());

const fail = (res, err) => res.status(err instanceof it.TicketError ? 400 : 500).json({ error: 'request_failed', message: err.message });

// --- REST, for people -------------------------------------------------------------------------

app.get('/api/status', gate.rest('ticket:view'), (_req, res) => res.json(it.status()));
app.get('/api/catalog', gate.rest('ticket:view'), (_req, res) => res.json(it.catalog));
app.get('/api/me/tickets', gate.rest('ticket:view'), (req, res) => res.json(it.myTickets(req.claims.sub)));
app.post('/api/me/tickets', gate.rest('ticket:create'), (req, res) => {
  try {
    const name = req.claims.name ?? req.claims.username;
    res.status(201).json(it.open(req.claims.sub, name, req.body ?? {}, { channel: 'portal', chain: [] }));
  } catch (err) {
    fail(res, err);
  }
});

// --- MCP, for the IT agent --------------------------------------------------------------------

function registerTools(server, ctx) {
  const { claims } = ctx;
  const run = (name, rule, fn) => async (args) => {
    const decision = gate.tool(ctx, name, rule);
    if (!decision.ok) return refused(decision.reason);
    try {
      return result(await fn(args));
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  };

  server.registerTool('service_health', {
    title: 'Service health',
    description: 'Status of company services such as VPN, email and printing. Runs on the IT agent\'s own identity.',
    inputSchema: { service: z.string().optional().describe('Only this service, like vpn or email') },
  }, run('service_health', { runsAs: 'own', need: 'it.status' }, ({ service }) => {
    const all = it.status();
    const q = service?.toLowerCase();
    return { services: q ? all.filter((s) => s.id.includes(q) || s.name.toLowerCase().includes(q)) : all };
  }));

  server.registerTool('troubleshoot', {
    title: 'Troubleshoot',
    description: 'Steps from the help articles for a problem, with the current status of the service involved.',
    inputSchema: { problem: z.string().describe('The problem in a few words') },
  }, run('troubleshoot', { runsAs: 'own', need: 'it.kb' }, ({ problem }) => it.troubleshoot(problem)));

  server.registerTool('raise_ticket', {
    title: 'Raise ticket',
    description: 'Opens an IT ticket for the person the token names.',
    inputSchema: {
      title: z.string().describe('A short title'),
      description: z.string().optional(),
      category: z.enum(it.catalog.map((c) => c.id)).default('other'),
      priority: z.enum(['low', 'normal', 'high']).default('normal'),
    },
  }, run('raise_ticket', { runsAs: 'delegated', need: 'it.ticket.create' }, (args) =>
    it.open(claims.sub, claims.name ?? claims.username, args, { channel: 'it-agent', chain: actChain(claims) })));

  server.registerTool('my_ticket_updates', {
    title: 'My ticket updates',
    description: "The person's tickets and their latest updates.",
    inputSchema: {},
  }, run('my_ticket_updates', { runsAs: 'delegated', need: 'it.ticket.read' }, () => ({ tickets: it.myTickets(claims.sub) })));
}

mountMcp(app, { name: 'acme-it', resource: resources.itMcp, gate, registerTools });

app.get('/health', (_req, res) => res.json({ ok: true }));
const port = Number(env('PORT', '8001'));
app.listen(port, () => console.log(`[it-server] REST /api and MCP /mcp on :${port}`));
