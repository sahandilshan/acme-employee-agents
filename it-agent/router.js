// The IT agent's tools, as the model sees them, and the keyword router used without a Gemini key.

export const tools = [
  {
    name: 'service_health',
    description: 'Status of company services such as VPN, email, Wi-Fi and printing.',
    parameters: { type: 'object', properties: { service: { type: 'string', description: 'Only this service, like vpn' } } },
  },
  {
    name: 'troubleshoot',
    description: 'Steps from the help articles for a problem, with the current status of the service involved.',
    parameters: { type: 'object', properties: { problem: { type: 'string' } }, required: ['problem'] },
  },
  {
    name: 'raise_ticket',
    description: 'Opens an IT ticket for the person the task is for.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        category: { type: 'string', enum: ['hardware', 'access', 'network', 'software', 'other'] },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
      },
      required: ['title'],
    },
  },
  {
    name: 'my_ticket_updates',
    description: "The person's tickets and their latest updates.",
    parameters: { type: 'object', properties: {} },
  },
];

const SERVICES = ['vpn', 'email', 'wifi', 'wi-fi', 'printing', 'printer', 'laptop'];
const serviceIn = (text) => {
  const found = SERVICES.find((s) => text.includes(s));
  return found === 'wi-fi' ? 'wifi' : found === 'printer' ? 'printing' : found === 'laptop' ? 'laptops' : found;
};
const categoryOf = (text) =>
  /vpn|wifi|wi-fi|network|internet/.test(text) ? 'network'
    : /monitor|laptop|dock|keyboard|mouse|screen/.test(text) ? 'hardware'
      : /access|permission|drive|group/.test(text) ? 'access'
        : /install|licen|crash|app\b|software/.test(text) ? 'software' : 'other';

const statusLine = (s) => `${s.name} is ${s.status}${s.note ? `: ${s.note}` : '.'}`;

export async function router({ text, context, execTool }) {
  const t = text.toLowerCase();

  if (context.person && /my tickets|ticket status|tickets? updates?|status of my|any news|open tickets/.test(t)) {
    const { result } = await execTool('my_ticket_updates', {});
    if (result.refused) return { reply: `I couldn't read the tickets: ${result.refused}` };
    if (!result.tickets.length) return { reply: `${context.personName} has no IT tickets.` };
    const lines = result.tickets.slice(0, 4).map((k) => `${k.id} "${k.title}" is ${k.status}. Latest: ${k.updates.at(-1).text}`);
    return { reply: lines.join('\n') };
  }

  if (context.person && /ticket|raise|report|log it|open one|file|keeps|broken|not working|drop/.test(t)) {
    const service = serviceIn(t);
    const health = service ? (await execTool('service_health', { service })).result : null;
    const title = service === 'vpn' ? 'VPN keeps dropping' : text.replace(/^(please\s+)?(raise|open|file)\s+(a\s+)?ticket\s+(for\s+\w+\s*)?(:|about|for)?\s*/i, '').slice(0, 80) || 'IT problem';
    const { result } = await execTool('raise_ticket', { title, description: text, category: categoryOf(t), priority: 'normal' });
    if (result.refused) return { reply: `I couldn't open the ticket: ${result.refused}` };
    const known = health?.services?.find((s) => s.status !== 'operational');
    return {
      reply: `Opened ${result.id} "${result.title}" for ${context.personName}.${result.resolver?.name ? ` ${result.resolver.name} was onboarded to work on it.` : ''}${known ? ` ${statusLine(known)}` : ''}`,
    };
  }

  if (/down|status|working|outage|up\?|slow|issue with/.test(t) || serviceIn(t)) {
    const service = serviceIn(t);
    const { result } = await execTool('service_health', service ? { service } : {});
    if (result.refused) return { reply: `I couldn't check the status: ${result.refused}` };
    const list = result.services;
    if (service && list.length) {
      const tips = list[0].status !== 'operational' ? (await execTool('troubleshoot', { problem: t })).result : null;
      const steps = tips?.found ? ` Meanwhile: ${tips.article.steps.slice(1, 3).join(' ')}` : '';
      return { reply: `${statusLine(list[0])}${steps}` };
    }
    const bad = list.filter((s) => s.status !== 'operational');
    return { reply: bad.length ? bad.map(statusLine).join('\n') : 'Every company service is working normally.' };
  }

  const { result } = await execTool('troubleshoot', { problem: t });
  if (result.refused) return { reply: `I couldn't look that up: ${result.refused}` };
  if (!result.found) return { reply: result.message };
  return { reply: `${result.article.title} (${result.article.id}):\n${result.article.steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}` };
}
