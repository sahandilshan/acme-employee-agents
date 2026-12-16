// Sign-in for the portal: authorization code with PKCE, as a public client.
//
// Every access token is bound to one resource server, so the portal collects three tokens:
// the HR API with a normal sign-in, then the IT API and the HR agent chat with prompt=none, which
// are answered from the sign-in session without asking again.
//
// The silent requests carry the first sign-in's ID token as id_token_hint. If this browser's sign-in
// session belongs to someone else (another tab signed in as another person), the answer is
// login_required instead of that person's tokens, and every token is also checked to name one person.

export const OTHER_SESSION = 'otherSession';
const SIGN_IN_FAILED = "The sign-in couldn't be completed. Try again.";

const KEY = 'acme.portal';

export const STEPS = [
  { key: 'hr', resource: 'hrApi', scope: 'openid profile email leave:view leave:apply leave:approve', prompt: 'login' },
  { key: 'it', resource: 'itApi', scope: 'ticket:view ticket:create', prompt: 'none' },
  { key: 'chat', resource: 'hrAgentChat', scope: 'agent:access', prompt: 'none' },
];

const read = () => JSON.parse(sessionStorage.getItem(KEY) ?? '{"tokens":{}}');
const write = (value) => sessionStorage.setItem(KEY, JSON.stringify(value));
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));

export function claimsOf(token) {
  if (!token) return null;
  const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(decodeURIComponent(escape(atob(part))));
}

export function tokens() {
  const { tokens: t } = read();
  const now = Date.now() / 1000;
  const live = STEPS.every((s) => t[s.key] && claimsOf(t[s.key]).exp > now + 10);
  return live ? t : null;
}

export function idClaims() {
  return claimsOf(read().idToken);
}

const redirectUri = () => `${location.origin}/callback`;

export async function startStep(config, index) {
  const step = STEPS[index];
  const verifier = random();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const state = random();
  const stored = read();
  stored.flow = { index, state, verifier };
  if (index === 0) {
    stored.tokens = {};
    delete stored.idToken;
  }
  write(stored);
  const url = new URL(`${config.iam}/oauth2/authorize`);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: redirectUri(),
    scope: step.scope,
    resource: config.resources[step.resource],
    state,
    code_challenge: b64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    prompt: step.prompt,
    ...(step.prompt === 'none' && stored.idToken ? { id_token_hint: stored.idToken } : {}),
  }).toString();
  location.assign(url);
}

function fail(stored, error) {
  stored.tokens = {};
  delete stored.flow;
  write(stored);
  return { error };
}

// Handles /callback. Returns { done } after the last token, { next } when another step follows,
// or { error } when the sign-in was refused.
export async function handleCallback(config) {
  const params = new URLSearchParams(location.search);
  const stored = read();
  const flow = stored.flow;
  if (!flow || params.get('state') !== flow.state) return { error: 'This sign-in link is stale. Sign in again.' };
  if (params.get('error') === 'login_required' && flow.index > 0) return fail(stored, OTHER_SESSION);
  if (params.get('error') === 'access_denied') return { error: 'Sign-in was cancelled.' };
  if (params.get('error')) return { error: SIGN_IN_FAILED };
  const step = STEPS[flow.index];
  const res = await fetch(`${config.iam}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: config.clientId,
      code: params.get('code'),
      redirect_uri: redirectUri(),
      code_verifier: flow.verifier,
      resource: config.resources[step.resource],
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return { error: SIGN_IN_FAILED };
  const first = stored.idToken ?? stored.tokens.hr;
  const person = first ? claimsOf(first).sub : null;
  if (person && claimsOf(body.access_token).sub !== person) return fail(stored, OTHER_SESSION);
  stored.tokens[step.key] = body.access_token;
  if (body.id_token) stored.idToken = body.id_token;
  delete stored.flow;
  write(stored);
  const nextIndex = flow.index + 1;
  return nextIndex < STEPS.length ? { next: nextIndex, done: false, collected: nextIndex } : { done: true, collected: STEPS.length };
}

export function signOut(config) {
  const { idToken } = read();
  sessionStorage.removeItem(KEY);
  const url = new URL(`${config.iam}/oauth2/logout`);
  url.search = new URLSearchParams({
    client_id: config.clientId,
    post_logout_redirect_uri: `${location.origin}/`,
    ...(idToken ? { id_token_hint: idToken } : {}),
  }).toString();
  location.assign(url);
}

export function forget() {
  sessionStorage.removeItem(KEY);
}
