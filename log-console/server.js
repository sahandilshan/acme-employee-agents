// The log console. Every service sends its decision lines here (POST /ingest with the shared key);
// the page reads them back and follows new ones live. Lines are kept in memory only.
// Viewing needs no sign-in: it is a local tool, published on 127.0.0.1 only. It answers only to
// localhost names (so a DNS-rebinding page can't read it), and empties the log only when its own page
// asks, with a header a cross-site form or no-cors fetch can't send.

import express from 'express';
import { fileURLToPath } from 'node:url';
import { env, agents, agentDisplay, people } from '../lib/config.js';

const MAX = 5000;
const key = env('LOG_KEY', 'log-key-change-me');
const lines = [];
const listeners = new Set();
let seq = 0;

const app = express();
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'log-console']);
app.use((req, res, next) => {
  const host = String(req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return res.status(421).json({ error: 'unknown host' });
  next();
});
app.use(express.json({ limit: '1mb' }));

app.post('/ingest', (req, res) => {
  if (req.headers['x-log-key'] !== key) return res.status(401).json({ error: 'wrong log key' });
  const batch = (Array.isArray(req.body) ? req.body : [req.body]).filter((e) => e && typeof e === 'object').slice(0, 500);
  for (const e of batch) {
    const line = { ...e, id: ++seq };
    lines.push(line);
    if (lines.length > MAX) lines.shift();
    for (const send of listeners) send(line);
  }
  res.status(204).end();
});

app.get('/lines', (_req, res) => res.json(lines));

// Who the IDs on the lines are. They come from settings, because your organization generates them.
app.get('/names.json', (_req, res) => res.json({
  agents: agentDisplay,
  serviceAgent: { 'hr-agent': agents.hr, 'it-agent': agents.it },
  people: { [people.maya]: 'Maya', [people.arjun]: 'Arjun', [people.leo]: 'Leo' },
}));

app.post('/clear', (req, res) => {
  if (req.headers['x-log-console'] !== 'clear') return res.status(403).json({ error: 'use the Empty log button' });
  lines.length = 0;
  for (const send of listeners) send({ cleared: true });
  res.status(204).end();
});

app.get('/stream', (req, res) => {
  res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  res.flushHeaders();
  const send = (line) => res.write(`data: ${JSON.stringify(line)}\n\n`);
  const ping = setInterval(() => res.write(': ping\n\n'), 20000);
  listeners.add(send);
  req.on('close', () => {
    clearInterval(ping);
    listeners.delete(send);
  });
});

app.use('/assets', express.static(fileURLToPath(new URL('../assets/', import.meta.url))));
app.use(express.static(fileURLToPath(new URL('./public/', import.meta.url))));

const port = Number(env('PORT', '3100'));
app.listen(port, () => console.log(`[log-console] on :${port}`));
