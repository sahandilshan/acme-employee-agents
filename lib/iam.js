// The calls the agents make to the token endpoint of Choreo Identity & Access Management.

import { createHash, randomBytes } from 'node:crypto';
import { iamUrl } from './config.js';

export class TokenRequestError extends Error {
  constructor(status, body) {
    super(body.error_description ?? body.error ?? `HTTP ${status}`);
    this.status = status;
    this.error = body.error;
  }
}

export function createClient({ clientId, clientSecret }) {
  const basic = Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64');

  async function token(params) {
    const res = await fetch(`${iamUrl}/oauth2/token`, {
      method: 'POST',
      headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
      // A parameter left out stays out, rather than going as the text "undefined".
      body: new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined)),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new TokenRequestError(res.status, body);
    return body;
  }

  return {
    clientId,

    // The client's own token: for one resource server, or for the permissions in scope.
    clientCredentials({ resource, scope }) {
      return token({ grant_type: 'client_credentials', resource, scope });
    },

    // A person's token, from the code sent to the agent's redirect URI.
    authorizationCode({ code, redirectUri, verifier, resource }) {
      return token({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier, resource });
    },

    refresh({ refreshToken, resource }) {
      return token({ grant_type: 'refresh_token', refresh_token: refreshToken, resource });
    },

    // RFC 8693: swaps a person's token for one this client may use. The new token keeps only permissions
    // the subject token already has and puts this client in front of the token's act chain.
    exchange({ subjectToken, resource, scope }) {
      return token({
        grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
        subject_token: subjectToken,
        subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
        resource,
        scope,
      });
    },

    // Where to send a person's browser to approve this client.
    authorizeUrl({ redirectUri, scope, resource, state, challenge }) {
      const url = new URL(`${iamUrl}/oauth2/authorize`);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope,
        resource,
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      }).toString();
      return url.toString();
    },
  };
}

export function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}
