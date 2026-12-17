// The IT server's service: company service status, help articles and tickets. The REST API and the
// MCP tools both call these functions. Data is in memory and resets on restart.

import { people as userIds } from '../lib/config.js';

const minutesAgo = (n) => new Date(Date.now() - n * 60000).toISOString();

export const services = [
  { id: 'vpn', name: 'VPN', status: 'degraded', since: minutesAgo(95), note: 'Connections through the Singapore gateway drop every few minutes. Engineers are moving traffic to Frankfurt.' },
  { id: 'email', name: 'Email and calendar', status: 'operational', since: minutesAgo(60 * 24 * 9) },
  { id: 'wifi', name: 'Office Wi-Fi', status: 'operational', since: minutesAgo(60 * 24 * 3) },
  { id: 'sso', name: 'Single sign-on', status: 'operational', since: minutesAgo(60 * 24 * 30) },
  { id: 'printing', name: 'Printing', status: 'outage', since: minutesAgo(40), note: 'The third-floor printer is offline. Use the second-floor printer meanwhile.' },
  { id: 'laptops', name: 'Laptop provisioning', status: 'operational', since: minutesAgo(60 * 24 * 12) },
];

export const catalog = [
  { id: 'hardware', name: 'Hardware problem', description: 'Laptop, monitor, dock or peripherals' },
  { id: 'access', name: 'Access request', description: 'An application, a shared drive or a group' },
  { id: 'network', name: 'Network or VPN', description: 'Connecting from the office or from home' },
  { id: 'software', name: 'Software', description: 'Install, licence or a crash' },
  { id: 'other', name: 'Something else', description: "Anything that doesn't fit above" },
];

const articles = [
  {
    id: 'KB-101', service: 'vpn', title: 'VPN keeps dropping',
    keywords: ['vpn', 'drop', 'disconnect', 'tunnel', 'remote'],
    steps: [
      'Check the status page: a degraded VPN gateway causes drops for everyone on it.',
      'In the VPN client, choose Settings, then Gateway, and pick Frankfurt instead of Automatic.',
      'Turn off Wi-Fi power saving on your laptop.',
      'If it still drops more than twice an hour, open a ticket with the times it dropped.',
    ],
  },
  {
    id: 'KB-102', service: 'email', title: 'Mail does not sync on the phone',
    keywords: ['mail', 'email', 'sync', 'phone', 'calendar', 'outlook'],
    steps: ['Remove the account from the phone and add it again.', 'Make sure the phone has the latest company profile.'],
  },
  {
    id: 'KB-103', service: 'wifi', title: 'Wi-Fi asks for a password again',
    keywords: ['wifi', 'wi-fi', 'wireless', 'network', 'password'],
    steps: ['Forget the Acme network and join it again.', 'Sign in with your company account, not your personal one.'],
  },
  {
    id: 'KB-104', service: 'printing', title: "Can't print",
    keywords: ['print', 'printer', 'printing'],
    steps: ['Check the status page for printer outages.', 'Send the job to the second-floor printer: Acme-2F.'],
  },
  {
    id: 'KB-105', service: 'laptops', title: 'Laptop is slow after an update',
    keywords: ['slow', 'laptop', 'update', 'fan', 'hot'],
    steps: ['Restart once the update finishes.', 'Leave it on power for an hour so indexing can complete.'],
  },
];

const tickets = [
  {
    id: 'IT-1041', personId: userIds.maya, category: 'hardware', title: 'Second monitor flickers',
    description: 'The left monitor flickers when the dock wakes up.', priority: 'normal', status: 'resolved',
    createdAt: minutesAgo(60 * 24 * 6), filed: { channel: 'portal', chain: [] },
    updates: [
      { at: minutesAgo(60 * 24 * 6), text: 'Ticket opened.' },
      { at: minutesAgo(60 * 24 * 5), text: 'Replaced the DisplayPort cable at desk 4.12. Resolved.' },
    ],
  },
  {
    id: 'IT-1043', personId: userIds.leo, category: 'access', title: 'Access to the design drive',
    description: 'I need read access to the Platform design drive.', priority: 'normal', status: 'in progress',
    createdAt: minutesAgo(60 * 20), filed: { channel: 'portal', chain: [] },
    updates: [{ at: minutesAgo(60 * 20), text: 'Ticket opened.' }, { at: minutesAgo(60 * 3), text: 'Waiting for the drive owner to approve.' }],
  },
];
let nextId = 1044;

export class TicketError extends Error {}

export function status() {
  return services;
}

export function troubleshoot(problem) {
  const words = String(problem ?? '').toLowerCase();
  const scored = articles
    .map((a) => ({ a, score: a.keywords.filter((k) => words.includes(k)).length }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score);
  if (!scored.length) return { found: false, message: 'No help article matches. A ticket is the next step.' };
  const { a } = scored[0];
  return { found: true, article: { id: a.id, title: a.title, steps: a.steps }, service: services.find((s) => s.id === a.service) };
}

export function myTickets(personId) {
  return tickets.filter((t) => t.personId === personId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// Opens a ticket. `filed` says how: { channel: 'portal' | 'it-agent', chain: [actor IDs] }.
export function open(personId, personName, { category = 'other', title, description = '', priority = 'normal' }, filed) {
  if (typeof title !== 'string' || title.trim().length < 3) throw new TicketError('A ticket needs a short title.');
  if (typeof description !== 'string') throw new TicketError('The details must be text.');
  if (!['low', 'normal', 'high'].includes(priority)) throw new TicketError('Priority is low, normal or high.');
  if (!catalog.some((c) => c.id === category)) throw new TicketError('Pick a category from the catalog.');
  title = title.trim().slice(0, 120);
  description = description.slice(0, 2000);
  const related = services.find((s) => s.status !== 'operational' && `${title} ${description}`.toLowerCase().includes(s.id));
  const ticket = {
    id: `IT-${nextId++}`, personId, personName, category, title, description, priority,
    status: 'open', createdAt: new Date().toISOString(), filed,
    updates: [{ at: new Date().toISOString(), text: 'Ticket opened.' }],
  };
  if (related) ticket.updates.push({ at: new Date().toISOString(), text: `Linked to the ${related.name} incident: ${related.note}` });
  tickets.push(ticket);
  return ticket;
}

export function get(id) {
  return tickets.find((t) => t.id === id) ?? null;
}

const note = (ticket, text) => ticket.updates.push({ at: new Date().toISOString(), text });

// A resolver is done with its ticket in any of these states; its lifespan may still run.
const FINISHED = ['resolved', 'unresolved', 'failed'];

// While the IT service creates the agent, so the ticket shows one is on its way.
export function resolverOnboarding(ticket) {
  ticket.resolver = { state: 'onboarding' };
}

// The resolver agent onboarded for a ticket: { agentId, name, validUntil, state, lifespan }. Only the
// agent named here may work on the ticket.
export function assignResolver(ticket, { agentId, name, validUntil }) {
  ticket.resolver = { agentId, name, validUntil, state: 'assigned', lifespan: 'ACTIVE' };
  note(ticket, `${name} was onboarded to work on this ticket.`);
}

export function resolverUnavailable(ticket) {
  ticket.resolver = { state: 'unavailable' };
  note(ticket, 'No resolver agent could be onboarded. The IT team will pick this up.');
}

// What the assigned resolver reports: working, then resolved or unresolved, with a note for the person.
export function resolverReport(ticket, { state, note: text }) {
  if (!['working', 'resolved', 'unresolved'].includes(state)) throw new TicketError('state is working, resolved or unresolved.');
  if (FINISHED.includes(ticket.resolver.state)) throw new TicketError('The resolver has already finished this ticket.');
  if (ticket.resolver.lifespan === 'EXPIRED') throw new TicketError("The resolver's lifespan has ended.");
  const words = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
  ticket.resolver.state = state;
  if (state === 'working') {
    ticket.status = 'in progress';
    note(ticket, `${ticket.resolver.name} is working on it.`);
  } else if (state === 'resolved') {
    ticket.status = 'resolved';
    note(ticket, `${ticket.resolver.name} resolved it. ${words}`.trim());
  } else {
    ticket.status = 'open';
    note(ticket, `${ticket.resolver.name} couldn't resolve it and left it for the IT team. ${words}`.trim());
  }
  return ticket;
}

// The resolver stopped before it reported a result: the IT team takes the ticket.
export function resolverFailed(ticket) {
  if (FINISHED.includes(ticket.resolver.state)) return;
  ticket.resolver.state = 'failed';
  ticket.status = 'open';
  note(ticket, `${ticket.resolver.name} couldn't finish. The IT team will pick this up.`);
}

// The identity server reports the resolver's lifespan ended: it no longer issues the agent tokens.
export function resolverExpired(ticket) {
  ticket.resolver.lifespan = 'EXPIRED';
  if (!FINISHED.includes(ticket.resolver.state)) {
    ticket.status = 'open';
    note(ticket, `${ticket.resolver.name}'s lifespan ended before it finished. The IT team will pick this up.`);
  }
}

// What a resolver may read about its ticket: the ticket, the closest help article and the service status.
export function resolverContext(ticket) {
  const { id, title, description, category, priority, personName } = ticket;
  return { ticket: { id, title, description, category, priority, personName }, help: troubleshoot(`${title} ${description}`), services };
}
