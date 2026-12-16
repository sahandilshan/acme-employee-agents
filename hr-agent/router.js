// The HR agent's tools, as the model sees them, and the keyword router used without a Gemini key.

import { findRange, findMonth } from '../lib/when.js';
import { formatDate } from '../lib/dates.js';

export const tools = [
  {
    name: 'company_calendar',
    description: "Acme's public holidays and the leave policy. Company-wide data, no personal data.",
    parameters: {
      type: 'object',
      properties: { year: { type: 'integer' }, month: { type: 'integer', description: '1 to 12' } },
    },
  },
  {
    name: 'plan_leave',
    description: "Works out what leave would cost the person (working days, holidays, balance, policy checks, team overlap). Writes nothing.",
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'string', description: 'YYYY-MM-DD' },
        end: { type: 'string', description: 'YYYY-MM-DD' },
        type: { type: 'string', enum: ['annual', 'sick'] },
      },
      required: ['start', 'end'],
    },
  },
  {
    name: 'request_leave',
    description: 'Files a leave request for the person. Plan it first.',
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'string', description: 'YYYY-MM-DD' },
        end: { type: 'string', description: 'YYYY-MM-DD' },
        type: { type: 'string', enum: ['annual', 'sick'] },
        note: { type: 'string' },
      },
      required: ['start', 'end'],
    },
  },
  {
    name: 'team_absence_overview',
    description: "For managers: who in their team is out and which requests wait for their decision. The HR server decides who is a manager.",
    parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } } },
  },
  {
    name: 'decide_leave',
    description: "For managers: approves or rejects a pending request by its ID, like LV-2102. The HR server decides who may.",
    parameters: {
      type: 'object',
      properties: {
        request_id: { type: 'string' },
        decision: { type: 'string', enum: ['approve', 'reject'] },
        reason: { type: 'string' },
      },
      required: ['request_id', 'decision'],
    },
  },
  {
    name: 'ask_it_agent',
    description: "Hands a general IT question to the IT agent: service status, outages, how to fix something. The IT agent acts on its own identity, so leave out the person's details.",
    parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
  },
  {
    name: 'it_for_me',
    description: "Hands IT work for this person to the IT agent, with the person's authority: open a ticket for them, or read their tickets.",
    parameters: { type: 'object', properties: { request: { type: 'string' } }, required: ['request'] },
  },
];

const range = (p) => (p.start === p.end ? formatDate(p.start) : `${formatDate(p.start)} to ${formatDate(p.end)}`);

function planSummary(p) {
  const hol = p.holidays.length ? ` It includes ${p.holidays.map((h) => `${h.name} (${formatDate(h.date)})`).join(' and ')}, which is not counted.` : '';
  const problems = p.checks.filter((c) => !c.ok || c.warning).map((c) => c.message).join(' ');
  return `${range(p)} costs ${p.workingDays} working day${p.workingDays === 1 ? '' : 's'} of ${p.type} leave.${hol} ${p.balance.availableAfter} days left afterwards.${problems ? ` ${problems}` : ''}`;
}

const refusedText = (r) => `The HR system refused: ${String(r.refused).replace(/^Refused:\s*/, '')}`;

export async function router({ text, context, execTool }) {
  const t = text.toLowerCase();
  const dates = findRange(text);
  const type = /sick/.test(t) ? 'sick' : 'annual';

  // IT work for this person: their tickets.
  if (/ticket|raise|report|keeps|broken|not working|drop|my laptop|my vpn|my monitor/.test(t) && !/\bholiday/.test(t)) {
    const out = await execTool('it_for_me', { request: text });
    if (out.stop) return out;
    const { result } = out;
    return { reply: result.reply ?? refusedText(result) };
  }

  // General IT questions: the agents' own identities.
  if (/\b(vpn|wi-?fi|email|e-mail|printer|printing|laptop|outage|it)\b/.test(t) && /down|status|working|up\b|outage|slow|how do i|fix|problem/.test(t)) {
    const { result } = await execTool('ask_it_agent', { request: text });
    return { reply: result.reply ?? refusedText(result) };
  }

  if (/approve|reject|decline/.test(t)) {
    const id = text.match(/LV-\d+/i)?.[0]?.toUpperCase();
    if (!id) return { reply: 'Tell me the request ID. Ask "What is pending?" to see them.' };
    const decision = /reject|decline/.test(t) ? 'reject' : 'approve';
    const out = await execTool('decide_leave', { request_id: id, decision });
    if (out.stop) return out;
    const { result } = out;
    if (result.refused) return { reply: refusedText(result) };
    return { reply: `${result.id} for ${result.personName} (${range(result)}) is now ${result.status}.` };
  }

  if (/pending|team|who('s| is)? (out|off|away)|waiting/.test(t)) {
    const out = await execTool('team_absence_overview', {});
    if (out.stop) return out;
    const { result } = out;
    if (result.refused) return { reply: refusedText(result) };
    const pending = result.pending.map((l) => `${l.id}: ${l.personName}, ${range(l)} (${l.workingDays} days)`);
    const away = result.out.map((l) => `${l.personName}, ${range(l)}`);
    return {
      reply: [
        pending.length ? `Waiting for you:\n${pending.join('\n')}` : 'Nothing is waiting for your decision.',
        away.length ? `Out in the next weeks:\n${away.join('\n')}` : '',
      ].filter(Boolean).join('\n\n'),
    };
  }

  if (dates && /book|apply|request|take|file|put in/.test(t)) {
    const plan = await execTool('plan_leave', { ...dates, type });
    if (plan.stop) return plan;
    if (plan.result.refused) return { reply: refusedText(plan.result) };
    if (!plan.result.fits) return { reply: `I didn't file it. ${planSummary(plan.result)}` };
    const filed = await execTool('request_leave', { ...dates, type });
    if (filed.stop) return filed;
    if (filed.result.refused) return { reply: refusedText(filed.result) };
    return { reply: `Filed ${filed.result.id}: ${planSummary(plan.result)} It now waits for your manager.` };
  }

  if (dates) {
    const plan = await execTool('plan_leave', { ...dates, type });
    if (plan.stop) return plan;
    if (plan.result.refused) return { reply: refusedText(plan.result) };
    return { reply: `${planSummary(plan.result)}${plan.result.fits ? ' Say "book it" with the dates to file it.' : ''}` };
  }

  if (/holiday|calendar|policy|day off|days off|bank/.test(t)) {
    const month = findMonth(text);
    const { result } = await execTool('company_calendar', month ? { month } : {});
    if (result.refused) return { reply: refusedText(result) };
    if (/policy/.test(t)) return { reply: result.policy.join('\n') };
    const list = result.holidays.slice(0, month ? 10 : 5).map((h) => `${formatDate(h.date)}: ${h.name}`);
    return { reply: list.length ? `${month ? 'Public holidays then' : 'Next public holidays'}:\n${list.join('\n')}` : 'No public holidays then.' };
  }

  return {
    reply: [
      `Hi ${context.firstName}. I can:`,
      '- list holidays ("Which days are holidays in March?")',
      '- plan or book leave ("Book March 10 to 14 as annual leave")',
      '- check IT status with the IT Agent ("Is the VPN down?")',
      '- raise IT tickets for you ("My VPN keeps dropping, raise a ticket")',
      context.manager ? '- show your team\'s requests ("What is pending?") and approve or reject one by its ID' : '',
    ].filter(Boolean).join('\n'),
  };
}
