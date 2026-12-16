// The employee portal's web server. It serves the page and passes calls through to the HR server, the
// IT server and the HR agent on the Compose network. It never sees a token it would keep: the browser
// holds the portal's tokens and sends them with each call.

import express from 'express';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { env, iamUrl, resources, portalClientId, agentDisplay, hrAgentOrigin } from '../lib/config.js';

const app = express();
// Changes on every start, so a browser tab can tell the demo was reset and drop its old session.
const bootId = randomUUID();
const publicDir = fileURLToPath(new URL('./public/', import.meta.url));
const assetsDir = fileURLToPath(new URL('../assets/', import.meta.url));

const targets = {
  '/hr': env('HR_SERVER_URL', 'http://localhost:8000'),
  '/it': env('IT_SERVER_URL', 'http://localhost:8001'),
  '/agent': env('HR_AGENT_URL', 'http://localhost:5001'),
};
const PASS_HEADERS = ['authorization', 'content-type', 'x-trace-id', 'accept'];
const AGENT_ROUTES = new Set(['GET /session', 'POST /connect', 'GET /callback', 'POST /disconnect', 'POST /chat']);

// The pass-through reaches only the paths it is for. A "..", plain or encoded, could otherwise walk
// from /hr/api to the HR server's MCP endpoint, which is meant for the Compose network only.
function safePath(url) {
  let path;
  try {
    path = decodeURIComponent(url.split('?')[0]);
  } catch {
    return false;
  }
  return !path.split(/[\\/]/).some((segment) => segment === '..' || segment === '.');
}

async function pass(req, res, base, path) {
  if (!safePath(req.url)) return res.status(400).json({ error: 'bad_path' });
  const headers = {};
  for (const name of PASS_HEADERS) if (req.headers[name]) headers[name] = req.headers[name];
  const hasBody = !['GET', 'HEAD'].includes(req.method);
  try {
    const upstream = await fetch(`${base}${path}`, {
      method: req.method,
      headers,
      body: hasBody ? req : undefined,
      duplex: hasBody ? 'half' : undefined,
    });
    res.status(upstream.status);
    for (const name of ['content-type', 'www-authenticate']) {
      const value = upstream.headers.get(name);
      if (value) res.set(name, value);
    }
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.warn(`[portal] ${base} is not reachable: ${err.message}`);
    res.status(502).json({ error: 'unavailable', message: 'This service is unavailable right now. Try again in a moment.' });
  }
}

app.use('/hr/api', (req, res) => pass(req, res, targets['/hr'], `/api${req.url}`));
app.use('/it/api', (req, res) => pass(req, res, targets['/it'], `/api${req.url}`));
app.use('/agent', (req, res) => {
  if (!AGENT_ROUTES.has(`${req.method} ${req.path}`)) return res.status(404).json({ error: 'not_found' });
  return pass(req, res, targets['/agent'], req.url);
});

app.get('/config.json', (_req, res) => res.json({
  iam: iamUrl,
  clientId: portalClientId,
  bootId,
  resources,
  agents: agentDisplay,
  // The HR Agent's approval page reports back from here, which can differ from the portal's address.
  agentOrigin: hrAgentOrigin,
  logConsole: env('LOG_CONSOLE_PUBLIC_URL', 'http://localhost:3100'),
}));

app.use('/assets', express.static(assetsDir));
app.use(express.static(publicDir));
app.get(['/callback', '/leave', '/it-help', '/agents'], (_req, res) => res.sendFile('index.html', { root: publicDir }));

const port = Number(env('PORT', '3000'));
app.listen(port, () => console.log(`[portal] on :${port}`));
