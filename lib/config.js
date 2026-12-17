// Names every service agrees on. Your organization in Choreo Identity & Access Management generates
// the IDs: set them in .env (see docs/set-up-acme.md).

export function env(name, fallback) {
  const value = process.env[name] || fallback; // an empty setting means "use the default"
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

// The issuer of every token, and the base of the /oauth2 endpoints the browser and the services call.
export const iamUrl = (() => {
  const value = env('IAM_URL').replace(/\/+$/, '');
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('IAM_URL must be an http or https address: the issuer in your organization\'s /.well-known/openid-configuration');
  }
  return value;
})();

// Resource server identifiers: the aud of every token.
export const resources = {
  hrApi: 'https://hr.acme.example/api',
  hrMcp: 'https://hr.acme.example/mcp',
  itApi: 'https://it.acme.example/api',
  itMcp: 'https://it.acme.example/mcp',
  hrAgentChat: 'https://hr-agent.acme.example',
  itAgentTasks: 'https://it-agent.acme.example',
};

// Short names for the log lines.
export const resourceNames = {
  [resources.hrApi]: 'hr-api',
  [resources.hrMcp]: 'hr-mcp',
  [resources.itApi]: 'it-api',
  [resources.itMcp]: 'it-mcp',
  [resources.hrAgentChat]: 'hr-agent-chat',
  [resources.itAgentTasks]: 'it-agent-tasks',
};

// Each agent's ID: the sub of its own token, and the act.sub of every token it acts with.
export const agents = {
  hr: env('HR_AGENT_ID'),
  it: env('IT_AGENT_ID'),
};

// What each agent signs in with: a client ID of its own, which differs from the agent's ID.
export const agentClientIds = {
  hr: env('HR_AGENT_CLIENT_ID'),
  it: env('IT_AGENT_CLIENT_ID'),
};

export const agentNames = {
  [agents.hr]: 'HR Agent',
  [agents.it]: 'IT Agent',
};

// What the portal and the log console show for each agent ID.
export const agentDisplay = {
  [agents.hr]: { name: agentNames[agents.hr], cls: 'hr' },
  [agents.it]: { name: agentNames[agents.it], cls: 'it' },
};

// The IT service's own application: the IT server signs in with it to onboard a resolver agent for each
// new ticket. Without both values the IT server onboards none, and tickets wait for the IT team.
export const itService = (() => {
  const clientId = process.env.IT_SERVICE_CLIENT_ID || '';
  const clientSecret = process.env.IT_SERVICE_CLIENT_SECRET || '';
  return { clientId, clientSecret, enabled: Boolean(clientId && clientSecret) };
})();

// How long each resolver agent may live, in seconds. The identity server stops issuing it tokens then.
export const resolverLifespanSeconds = (() => {
  const value = Number(process.env.RESOLVER_LIFESPAN_SECONDS || 300);
  if (!Number.isInteger(value) || value < 30 || value > 86400) throw new Error('RESOLVER_LIFESPAN_SECONDS must be a whole number from 30 to 86400');
  return value;
})();

// What the IT service asks for, on the identity server's own resource server (its address): the
// organization permission its role grants, which covers listing, creating and deleting agents.
export const agentAdminScopes = process.env.AGENT_ADMIN_SCOPES || 'org';

// The handle of the administration flow the IT service runs to onboard each resolver agent.
export const resolverFlowHandle = process.env.RESOLVER_FLOW_HANDLE || 'it-ticket-resolver-onboarding';

export const portalClientId = env('PORTAL_CLIENT_ID');

// The address people open the portal at. The HR Agent's approval page reports back to it.
export const portalUrl = env('PORTAL_URL', 'http://localhost:3000');

// Where a person comes back after they approve the HR Agent: the portal, which passes it on to the
// HR Agent. It defaults to the portal's address; another name for this machine also works
// (see docs/set-up-acme.md).
export const hrAgentRedirectUri = env('HR_AGENT_REDIRECT_URI', `${portalUrl}/agent/callback`);
export const hrAgentOrigin = (() => {
  const url = URL.canParse(hrAgentRedirectUri) ? new URL(hrAgentRedirectUri) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.pathname !== '/agent/callback') {
    throw new Error(`HR_AGENT_REDIRECT_URI must be an http or https address ending in /agent/callback, for example http://acme.test:3000/agent/callback`);
  }
  return url.origin;
})();

// The people the HR and IT systems have records for, by their user ID. Unset, a person's sample
// records stay under a placeholder that no token carries, so they sign in with none.
export const people = {
  maya: env('MAYA_USER_ID', 'acme-maya'),
  arjun: env('ARJUN_USER_ID', 'acme-arjun'),
  leo: env('LEO_USER_ID', 'acme-leo'),
};
