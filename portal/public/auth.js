// Sign-in for the portal: authorization code with PKCE, as a public client.
//
// Every access token is bound to one resource server, so the portal collects three tokens:
// the HR API with a normal sign-in, then the IT API and the HR agent chat with prompt=none, which
// are answered from the sign-in session without asking again. When a silent request needs the
// person after all (to consent, or to sign in again because the session ended), that step is asked
// once more as a normal request.
//
// The silent requests carry the first sign-in's ID token as id_token_hint. If this browser's sign-in
// session belongs to someone else (another tab signed in as another person), the answer is
// login_required instead of that person's tokens. The normal retry would then get that person's
// tokens, so every token is also checked to name the one person who signed in first.

export const OTHER_SESSION = 'otherSession';
const SIGN_IN_FAILED = "The sign-in couldn't be completed. Try again.";
// Answers to prompt=none that mean the step needs the person, for example to sign in or consent.
const NEEDS_PERSON = ['login_required', 'consent_required', 'interaction_required'];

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

export async function startStep(config, index, { interactive = false } = {}) {
  const step = STEPS[index];
  const verifier = random();
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const state = random();
  const stored = read();
  stored.flow = { index, state, verifier, interactive };
  if (index === 0) {
    stored.tokens = {};
    delete stored.idToken;
    // The page the person was on when they pressed Sign in, to land on once the last step is done.
    stored.returnTo = location.pathname;
  }
  write(stored);
  const url = new URL(`${config.iam}/oauth2/authorize`);
  const prompt = interactive ? null : step.prompt;
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: redirectUri(),
    scope: step.scope,
    resource: config.resources[step.resource],
    state,
    code_challenge: b64url(new Uint8Array(digest)),
    code_challenge_method: 'S256',
    ...(prompt ? { prompt } : {}),
    ...(prompt === 'none' && stored.idToken ? { id_token_hint: stored.idToken } : {}),
  }).toString();
  // The later steps replace the address they leave, so the sign-in adds no /callback pages to the
  // history: Back from the portal goes past the sign-in, not through each step of it.
  if (index > 0) location.replace(url);
  else location.assign(url);
}

function fail(stored, error) {
  stored.tokens = {};
  delete stored.flow;
  write(stored);
  return { error };
}

// Handles /callback. Returns { done } after the last token, { next } when another step follows
// (with interactive: true to ask the same step again as a normal request), or { error } when the
// sign-in was refused or failed. It never throws: an answer it can't read is a sign-in that failed.
export async function handleCallback(config) {
  try {
    return await callback(config);
  } catch {
    return fail(read(), SIGN_IN_FAILED);
  }
}

async function callback(config) {
  const params = new URLSearchParams(location.search);
  const stored = read();
  const flow = stored.flow;
  if (!flow || params.get('state') !== flow.state) return { error: 'That sign-in is no longer valid.' };
  if (NEEDS_PERSON.includes(params.get('error')) && flow.index > 0) {
    if (!flow.interactive) return { next: flow.index, interactive: true, done: false };
    return fail(stored, OTHER_SESSION);
  }
  if (params.get('error') === 'access_denied') return { error: 'Sign-in was cancelled.' };
  if (params.get('error')) return { error: SIGN_IN_FAILED };
  const step = STEPS[flow.index];
  // A network failure is a sign-in that didn't finish, not one that waits forever.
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
  }).catch(() => null);
  if (!res) return { error: SIGN_IN_FAILED };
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
  return nextIndex < STEPS.length ? { next: nextIndex, done: false } : { done: true };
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
