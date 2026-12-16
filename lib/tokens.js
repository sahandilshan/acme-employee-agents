// Token checks shared by every service. A token is verified against the issuer's keys, its issuer and
// the one audience the caller expects, and then described: whose it is, who acts, and in which mode.

import { createRemoteJWKSet, jwtVerify, decodeJwt } from 'jose';
import { iamUrl, agentNames } from './config.js';
import { audName } from './log.js';

const jwks = createRemoteJWKSet(new URL(`${iamUrl}/oauth2/jwks`));

export class TokenError extends Error {
  constructor(reason, claims) {
    super(reason);
    this.reason = reason;
    this.claims = claims;
  }
}

export function bearer(req) {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

// Verifies a token and returns its claims, or throws TokenError with a reason fit for a log line.
export async function verify(token, audience) {
  if (!token) throw new TokenError('no bearer token');
  let unverified;
  try {
    unverified = decodeJwt(token);
  } catch {
    throw new TokenError('not a JWT');
  }
  try {
    // The identity server's clock and this machine's differ a little, so a token minted a moment ago
    // can look not yet valid: allow 30 seconds either way on nbf and exp.
    const { payload } = await jwtVerify(token, jwks, { issuer: iamUrl, audience, clockTolerance: 30 });
    // One token, one resource server: a token naming several could be replayed at each of them.
    if (Array.isArray(payload.aud) && payload.aud.length !== 1) throw new TokenError(`token names ${payload.aud.length} audiences; expected only ${audName(audience)}`, payload);
    return payload;
  } catch (err) {
    if (err instanceof TokenError) throw err;
    const reason =
      err.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' && err.claim === 'aud'
        ? `token is for ${audName(unverified.aud)}, not ${audName(audience)}`
        : err.code === 'ERR_JWT_EXPIRED'
          ? 'token expired'
          : err.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED'
            ? `invalid token: ${err.message}`
            : `invalid token: ${err.code ?? err.message}`;
    throw new TokenError(reason, unverified);
  }
}

// The act chain, current actor first: act.sub, then act.act.sub, and so on.
export function actChain(claims) {
  const chain = [];
  for (let act = claims.act; act && chain.length < 10; act = act.act) chain.push(act.sub);
  return chain;
}

// own: an agent (or app) acting as itself. delegated: a person, with agents acting for them.
// user: a person, nobody acting for them.
export function modeOf(claims) {
  if (claims.act) return 'delegated';
  if (claims.sub_type || claims.grant_type === 'client_credentials') return 'own';
  return 'user';
}

export function scopes(claims) {
  return new Set(String(claims.scope ?? '').split(' ').filter(Boolean));
}

// A readable name for the subject: a person's username, or an agent's name.
export function who(claims) {
  return claims.username ?? agentNames[claims.sub] ?? claims.name ?? claims.sub;
}

// The fields every log line about a token carries.
export function describe(claims) {
  return {
    mode: modeOf(claims),
    sub: claims.sub,
    act: actChain(claims),
    aud: audName(claims.aud),
    had: [...scopes(claims)],
    claims,
  };
}
