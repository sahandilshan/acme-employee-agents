// The HR server: one leave service, two ways in.
//   /api  REST for people, with their own token from the portal (leave:*)
//   /mcp  MCP for the HR agent, with its own token or a person's token it acts with (hr.*)

import express from 'express';
import { z } from 'zod';
import { env, resources, agents } from '../lib/config.js';
import { createLogger } from '../lib/log.js';
import { createGate } from '../lib/gate.js';
import { mountMcp, result, refused } from '../lib/mcp.js';
import * as hr from './leave.js';

const log = createLogger('hr-server');
const gate = createGate({ log, restAudience: resources.hrApi, mcpAudience: resources.hrMcp, agentId: agents.hr });
const app = express();
app.use(express.json());

const nameOf = (claims) => claims.name ?? claims.username;
const me = (req) => hr.person(req.claims.sub, nameOf(req.claims)).id;
const fail = (res, err) => res.status(err instanceof hr.LeaveError ? 400 : 500).json({ error: 'request_failed', message: err.message });

// --- REST, for people -------------------------------------------------------------------------

app.get('/api/holidays', gate.rest('leave:view'), (req, res) => res.json(hr.holidaysFor(req.query)));
app.get('/api/policy', gate.rest('leave:view'), (_req, res) => res.json(hr.policy));
app.get('/api/me', gate.rest('leave:view'), (req, res) => res.json(hr.profile(me(req), nameOf(req.claims))));
app.get('/api/me/leaves', gate.rest('leave:view'), (req, res) => res.json(hr.myLeaves(me(req))));
app.get('/api/me/plan', gate.rest('leave:view'), (req, res) => {
  try {
    res.json(hr.plan(me(req), req.query));
  } catch (err) {
    fail(res, err);
  }
});
app.post('/api/me/leaves', gate.rest('leave:apply'), (req, res) => {
  try {
    res.status(201).json(hr.request(me(req), req.body ?? {}, { channel: 'portal', chain: [] }));
  } catch (err) {
    fail(res, err);
  }
});
app.delete('/api/me/leaves/:id', gate.rest('leave:apply'), (req, res) => {
  try {
    res.json(hr.withdraw(me(req), req.params.id));
  } catch (err) {
    fail(res, err);
  }
});
app.get('/api/team/leaves', gate.rest('leave:approve'), (req, res) => res.json(hr.teamLeaves(me(req))));
for (const decision of ['approve', 'reject']) {
  app.post(`/api/team/leaves/:id/${decision}`, gate.rest('leave:approve'), (req, res) => {
    try {
      res.json(hr.decide(me(req), req.params.id, { decision, reason: req.body?.reason }, { channel: 'portal', chain: [] }));
    } catch (err) {
      fail(res, err);
    }
  });
}

// --- MCP, for the HR agent --------------------------------------------------------------------

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('A date as YYYY-MM-DD');
const leaveType = z.enum(['annual', 'sick']).default('annual').describe('annual or sick');

// Notes are free text written by team members. Tools that return someone else's request leave the
// note out, so a note can't steer the agent's model; the manager reads notes in the portal.
const withoutNote = ({ note, ...rest }) => rest;

function registerTools(server, ctx) {
  const { claims } = ctx;
  // What an agent did for a person is recorded with the whole chain of actors.
  const viaAgent = () => ({ channel: 'hr-agent', chain: [claims.act?.sub, claims.act?.act?.sub].filter(Boolean) });
  const run = (name, rule, fn) => async (args) => {
    const decision = gate.tool(ctx, name, rule);
    if (!decision.ok) return refused(decision.reason);
    if (rule.runsAs === 'delegated') hr.person(claims.sub, nameOf(claims));
    try {
      return result(await fn(args));
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  };

  server.registerTool('company_calendar', {
    title: 'Company calendar',
    description: "Acme's public holidays and the leave policy. Company-wide data: runs on the HR agent's own identity.",
    inputSchema: {
      year: z.number().int().optional().describe('Only this year'),
      month: z.number().int().min(1).max(12).optional().describe('Only this month, 1 to 12'),
    },
  }, run('company_calendar', { runsAs: 'own', need: 'hr.calendar' }, (args) => ({
    holidays: hr.holidaysFor(args),
    policy: hr.policy.summary,
  })));

  server.registerTool('plan_leave', {
    title: 'Plan leave',
    description: "Works out what a leave request would cost the person and whether it fits the policy. Writes nothing.",
    inputSchema: { start: isoDate, end: isoDate, type: leaveType },
  }, run('plan_leave', { runsAs: 'delegated', need: 'hr.plan' }, (args) => hr.plan(claims.sub, args)));

  server.registerTool('request_leave', {
    title: 'Request leave',
    description: 'Files a leave request for the person. Their manager decides on it.',
    inputSchema: { start: isoDate, end: isoDate, type: leaveType, note: z.string().optional() },
  }, run('request_leave', { runsAs: 'delegated', need: 'hr.request' }, (args) => hr.request(claims.sub, args, viaAgent())));

  server.registerTool('team_absence_overview', {
    title: 'Team absence overview',
    description: "For a manager: who in their team is out, and which leave requests wait for their decision.",
    inputSchema: { from: isoDate.optional(), to: isoDate.optional() },
  }, run('team_absence_overview', { runsAs: 'delegated', need: 'hr.team' }, (args) => {
    const overview = hr.teamOverview(claims.sub, args);
    return { ...overview, out: overview.out.map(withoutNote), pending: overview.pending.map(withoutNote) };
  }));

  server.registerTool('decide_leave', {
    title: 'Decide on leave',
    description: "For a manager: approves or rejects a team member's pending leave request.",
    inputSchema: {
      request_id: z.string().describe('The request ID, like LV-2102'),
      decision: z.enum(['approve', 'reject']),
      reason: z.string().optional(),
    },
  }, run('decide_leave', { runsAs: 'delegated', need: 'hr.decide' }, (args) =>
    withoutNote(hr.decide(claims.sub, args.request_id, args, viaAgent()))));
}

mountMcp(app, { name: 'acme-hr', resource: resources.hrMcp, gate, registerTools });

app.get('/health', (_req, res) => res.json({ ok: true }));
const port = Number(env('PORT', '8000'));
app.listen(port, () => console.log(`[hr-server] REST /api and MCP /mcp on :${port}`));
