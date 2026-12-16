// One decision logger for every service. Each line says who acted, for whom, in which mode, and
// whether it was allowed. Lines go to the terminal and to the log console.
//
// Never pass a token, secret or code here: only decoded claims.

import { randomBytes } from 'node:crypto';
import { resourceNames } from './config.js';

const consoleUrl = process.env.LOG_CONSOLE_URL;
const logKey = process.env.LOG_KEY;
const format = process.env.LOG_FORMAT === 'json' ? 'json' : 'text';
const fullClaims = process.env.LOG_CLAIMS === 'full';

export function newTrace() {
  return `t-${randomBytes(2).toString('hex')}`;
}

// Short readable form of a token's parties, for the line itself.
export function audName(aud) {
  const value = Array.isArray(aud) ? aud[0] : aud;
  return resourceNames[value] ?? value;
}

const pad = (value, width) => String(value ?? '').padEnd(width);

// Text from a request (a reason, an error) stays on one terminal line, so it can't pose as a log line.
const oneLine = (value) => String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ');

function textLine(e) {
  const time = e.ts.slice(11, 23);
  const decision = pad(e.decision && e.decision !== 'INFO' ? e.decision : '', 6);
  const fields = [];
  if (e.mode) fields.push(`mode=${e.mode}`);
  if (e.sub) fields.push(`sub=${e.sub}`);
  if (e.act?.length) fields.push(`act=${e.act.join('>')}`);
  if (e.caller) fields.push(`caller=${e.caller}`);
  if (e.aud) fields.push(`aud=${e.aud}`);
  if (e.need) fields.push(`need=${e.need}`);
  if (e.perms) fields.push(`perms=${e.perms.join(',') || '(none)'}`);
  if (e.had && e.decision === 'DENY') fields.push(`had=${e.had.join(',') || '(none)'}`);
  // Reasons can quote the identity server's text, so its double quotes become single quotes here.
  if (e.reason) fields.push(`reason="${String(e.reason).replaceAll('"', "'")}"`);
  if (e.detail) fields.push(e.detail);
  // Claims of a refused token are unverified, so every field is kept to one line.
  let line = oneLine(`${time} ${pad(e.service, 9)} ${pad(e.trace ?? '-', 6)} ${pad(e.kind, 8)} ${decision}${pad(e.target, 22)} ${fields.join('  ')}`);
  if (fullClaims && e.claims) line += `\n${' '.repeat(13)}claims ${JSON.stringify(e.claims)}`;
  return line.trimEnd();
}

let queue = [];
let timer = null;
let warned = false;

function flush() {
  timer = null;
  if (!consoleUrl || queue.length === 0) return;
  const batch = queue;
  queue = [];
  fetch(`${consoleUrl}/ingest`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-log-key': logKey ?? '' },
    body: JSON.stringify(batch),
  }).then((res) => {
    if (!res.ok && !warned) console.warn(`[log] The log console refused the lines (${res.status}${res.status === 401 ? ': check LOG_KEY' : ''}). Lines go to the terminal only`);
    warned ||= !res.ok;
  }, () => {
    if (!warned) console.warn('[log] The log console is not reachable; lines go to the terminal only');
    warned = true;
  });
}

export function createLogger(service) {
  return function log(event) {
    const e = { ts: new Date().toISOString(), service, ...event };
    if (e.claims) e.claims = withoutTimes(e.claims);
    if (format === 'json') console.log(JSON.stringify(e));
    else console.log(textLine(e));
    queue.push(e);
    timer ??= setTimeout(flush, 80);
  };
}

function withoutTimes(claims) {
  const copy = { ...claims };
  for (const key of ['iat', 'nbf']) delete copy[key];
  return copy;
}
