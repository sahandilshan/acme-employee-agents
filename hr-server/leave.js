// The HR server's leave service. Both the REST API and the MCP tools call these functions, so people
// and agents get the same answers and the same rules. Data is in memory and resets on restart.

import { toDate, today, addDays, eachDay, isWeekend, holidayOn, holidays, workingDaysBetween, nextWeekday } from '../lib/dates.js';
import { people as userIds } from '../lib/config.js';

export const policy = {
  entitlement: { annual: 18, sick: 7 },
  noticeWorkingDays: 5,
  maxWorkingDaysPerRequest: 10,
  maxCalendarDaysPerRequest: 31,
  summary: [
    'Annual leave: 18 working days a year. Sick leave: 7 working days a year.',
    'Apply for annual leave at least 5 working days ahead.',
    'One request covers at most 10 working days.',
    'Weekends and public holidays are not counted.',
    "Your manager approves or rejects each request.",
  ],
};

const MANAGER = userIds.arjun;

// Keyed by user ID. Nina and Tomás have no accounts; they fill out Arjun's team.
const people = new Map([
  [userIds.maya, { id: userIds.maya, name: 'Maya Chen', title: 'Software engineer', team: 'Platform', managerId: MANAGER }],
  [userIds.arjun, { id: userIds.arjun, name: 'Arjun Mehta', title: 'Engineering manager', team: 'Platform', managerId: null }],
  [userIds.leo, { id: userIds.leo, name: 'Leo Novak', title: 'Engineering intern', team: 'Platform', managerId: MANAGER }],
  ['nina', { id: 'nina', name: 'Nina Okafor', title: 'Site reliability engineer', team: 'Platform', managerId: MANAGER }],
  ['tomas', { id: 'tomas', name: 'Tomás Ruiz', title: 'Software engineer', team: 'Platform', managerId: MANAGER }],
]);

const leaves = [];
let nextId = 2101;

function seed(personId, type, start, end, status, note) {
  leaves.push({
    id: `LV-${nextId++}`, personId, type, start, end, status, note,
    workingDays: workingDaysBetween(start, end),
    createdAt: new Date().toISOString(),
    filed: { channel: 'portal', chain: [] },
    decided: status === 'approved' ? { by: MANAGER, channel: 'portal', chain: [] } : null,
  });
}

// Seed dates follow today's date, so the demo always has upcoming leave to look at.
{
  const ninaStart = nextWeekday(1, 18);
  seed('nina', 'annual', ninaStart, addDays(ninaStart, 4), 'approved', 'Family trip');
  const tomasStart = nextWeekday(1, 50);
  seed('tomas', 'annual', tomasStart, addDays(tomasStart, 2), 'pending', 'Moving house');
  const leoStart = nextWeekday(4, 30);
  seed(userIds.leo, 'annual', leoStart, addDays(leoStart, 1), 'pending', 'University exams');
  const mayaStart = addDays(nextWeekday(1, 0), -42);
  seed(userIds.maya, 'annual', mayaStart, addDays(mayaStart, 1), 'approved', 'Long weekend');
}

export class LeaveError extends Error {}

// Finds the person, or adds someone who signed in but isn't in the sample data, to Arjun's team.
// A name from their token replaces a stand-in ID.
export function person(id, nameHint) {
  if (!people.has(id)) {
    people.set(id, { id, name: nameHint ?? id, title: 'Employee', team: 'Platform', managerId: MANAGER });
  } else if (nameHint && people.get(id).name === id) {
    people.get(id).name = nameHint;
  }
  return people.get(id);
}

const nameOf = (id) => people.get(id)?.name ?? id;
const reportsOf = (managerId) => [...people.values()].filter((p) => p.managerId === managerId);
const view = (leave) => ({ ...leave, personName: nameOf(leave.personId), decidedByName: leave.decided ? nameOf(leave.decided.by) : null });

export function isManager(id) {
  return reportsOf(id).length > 0;
}

export function balance(personId, year) {
  const mine = leaves.filter((l) => l.personId === personId && l.start.startsWith(String(year)));
  const sum = (type, status) => mine.filter((l) => l.type === type && l.status === status).reduce((n, l) => n + l.workingDays, 0);
  return Object.fromEntries(
    Object.entries(policy.entitlement).map(([type, entitlement]) => {
      const used = sum(type, 'approved');
      const pending = sum(type, 'pending');
      return [type, { year, entitlement, used, pending, available: entitlement - used - pending }];
    }),
  );
}

export function holidaysFor({ year, month } = {}) {
  const y = Number(year) || Number(today().slice(0, 4));
  let list = [...holidays(y), ...holidays(y + 1)].filter((h) => h.date >= today() || year);
  if (year) list = list.filter((h) => h.date.startsWith(String(y)));
  if (month) list = list.filter((h) => Number(h.date.slice(5, 7)) === Number(month));
  return list;
}

const overlaps = (a, b) => a.start <= b.end && b.start <= a.end;

// What a request would cost and whether it fits the policy. Writes nothing.
export function plan(personId, { type = 'annual', start, end }) {
  const checks = [];
  const fail = (rule, message) => checks.push({ rule, ok: false, message });
  const pass = (rule, message) => checks.push({ rule, ok: true, message });
  const warn = (rule, message) => checks.push({ rule, ok: true, warning: true, message });

  if (typeof type !== 'string' || !Object.hasOwn(policy.entitlement, type)) throw new LeaveError('Use annual or sick as the leave type.');
  if (typeof start !== 'string' || typeof end !== 'string' || !toDate(start) || !toDate(end)) throw new LeaveError('Give dates as YYYY-MM-DD.');
  if (end < start) throw new LeaveError('The end date is before the start date.');
  // Bound the work before walking the days: one request is short, and plans stay within two years.
  if (start > addDays(today(), 730)) throw new LeaveError('Plan leave at most two years ahead.');
  if (end > addDays(start, policy.maxCalendarDaysPerRequest - 1)) throw new LeaveError(`One request spans at most ${policy.maxCalendarDaysPerRequest} calendar days.`);

  const days = [...eachDay(start, end)];
  const holidayList = days.map(holidayOn).filter(Boolean);
  const workingDays = workingDaysBetween(start, end);
  const weekendDays = days.filter(isWeekend).length;
  const year = Number(start.slice(0, 4));
  const before = balance(personId, year)[type];
  const after = before.available - workingDays;

  if (start < today()) fail('dates', 'The leave starts in the past.');
  if (workingDays === 0) fail('working-days', 'Every day in this range is a weekend or a public holiday.');
  else pass('working-days', `${workingDays} working day${workingDays === 1 ? '' : 's'} counted.`);
  if (type === 'annual' && start >= today()) {
    const notice = workingDaysBetween(today(), addDays(start, -1));
    if (notice < policy.noticeWorkingDays) fail('notice', `Annual leave needs ${policy.noticeWorkingDays} working days' notice; this gives ${notice}.`);
    else pass('notice', `Notice is fine: ${notice} working days ahead.`);
  }
  if (workingDays > policy.maxWorkingDaysPerRequest) fail('length', `One request covers at most ${policy.maxWorkingDaysPerRequest} working days.`);
  if (after < 0) fail('balance', `Not enough ${type} leave: ${before.available} available, ${workingDays} needed.`);
  else pass('balance', `${after} ${type} day${after === 1 ? '' : 's'} left afterwards.`);

  const own = leaves.filter((l) => l.personId === personId && ['pending', 'approved'].includes(l.status) && overlaps(l, { start, end }));
  if (own.length) fail('overlap', `You already have ${own.map((l) => `${l.id} (${l.start} to ${l.end})`).join(', ')} in this range.`);

  const me = person(personId);
  const teamOut = leaves
    .filter((l) => l.personId !== personId && people.get(l.personId)?.team === me.team && ['pending', 'approved'].includes(l.status) && overlaps(l, { start, end }))
    .map((l) => ({ name: nameOf(l.personId), start: l.start, end: l.end, status: l.status }));
  if (teamOut.length) warn('team', `${teamOut.map((t) => t.name).join(' and ')} ${teamOut.length === 1 ? 'is' : 'are'} also out then.`);

  return {
    person: me.name, type, start, end,
    calendarDays: days.length, workingDays, weekendDays, holidays: holidayList,
    balance: { year, entitlement: before.entitlement, availableBefore: before.available, availableAfter: after },
    checks, teamOut,
    fits: checks.every((c) => c.ok),
  };
}

// Files a request. `filed` says how: { channel: 'portal' | 'hr-agent', chain: [actor IDs] }.
export function request(personId, { type = 'annual', start, end, note }, filed) {
  if (note != null && typeof note !== 'string') throw new LeaveError('The note must be text.');
  const p = plan(personId, { type, start, end });
  const failed = p.checks.filter((c) => !c.ok);
  if (failed.length) throw new LeaveError(failed.map((c) => c.message).join(' '));
  const leave = {
    id: `LV-${nextId++}`, personId, type, start, end, status: 'pending', note: (note ?? '').slice(0, 200),
    workingDays: p.workingDays, createdAt: new Date().toISOString(), filed, decided: null,
  };
  leaves.push(leave);
  return view(leave);
}

export function myLeaves(personId) {
  return leaves.filter((l) => l.personId === personId).sort((a, b) => b.start.localeCompare(a.start)).map(view);
}

export function withdraw(personId, id) {
  const leave = leaves.find((l) => l.id === id && l.personId === personId);
  if (!leave) throw new LeaveError(`You have no request ${id}.`);
  if (!['pending', 'approved'].includes(leave.status) || leave.start <= today()) throw new LeaveError(`${id} can't be withdrawn.`);
  leave.status = 'withdrawn';
  return view(leave);
}

export function teamLeaves(managerId) {
  const team = new Set(reportsOf(managerId).map((p) => p.id));
  return leaves.filter((l) => team.has(l.personId)).sort((a, b) => a.start.localeCompare(b.start)).map(view);
}

export function teamOverview(managerId, { from = today(), to } = {}) {
  const reports = reportsOf(managerId);
  if (!reports.length) throw new LeaveError("You don't manage a team, so there is no team overview.");
  const until = to ?? addDays(from, 60);
  const team = new Set(reports.map((p) => p.id));
  const inRange = leaves.filter((l) => team.has(l.personId) && overlaps(l, { start: from, end: until }) && ['pending', 'approved'].includes(l.status));
  return {
    from, to: until,
    team: reports.map((p) => ({ name: p.name, title: p.title })),
    out: inRange.filter((l) => l.status === 'approved').map(view),
    pending: inRange.filter((l) => l.status === 'pending').map(view),
  };
}

export function decide(managerId, id, { decision, reason }, decided) {
  const leave = leaves.find((l) => l.id === id);
  if (!leave) throw new LeaveError(`There is no request ${id}.`);
  if (people.get(leave.personId)?.managerId !== managerId) throw new LeaveError(`${id} belongs to someone outside your team.`);
  if (leave.status !== 'pending') throw new LeaveError(`${id} is already ${leave.status}.`);
  if (!['approve', 'reject'].includes(decision)) throw new LeaveError('Decide with approve or reject.');
  if (reason != null && typeof reason !== 'string') throw new LeaveError('The reason must be text.');
  leave.status = decision === 'approve' ? 'approved' : 'rejected';
  leave.decided = { by: managerId, reason: (reason ?? '').slice(0, 200), at: new Date().toISOString(), ...decided };
  return view(leave);
}

export function profile(personId, nameHint) {
  const me = person(personId, nameHint);
  const year = Number(today().slice(0, 4));
  return {
    ...me,
    managerName: me.managerId ? nameOf(me.managerId) : null,
    isManager: isManager(personId),
    balance: balance(personId, year),
    nextYearBalance: balance(personId, year + 1),
  };
}
