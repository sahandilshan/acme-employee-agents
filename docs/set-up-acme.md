# Set up Acme in Choreo Identity & Access Management

The portal, the two agents, the HR and IT servers and the log console run on your machine. People and agents sign in with your organization in Choreo Identity & Access Management. Your organization generates its own IDs, so you create Acme there, note the IDs, and give them to the sample in `.env`.

## 1. Create Acme in your organization

Keep the resource server identifiers and permission strings below: the servers check them in every token. `PORTAL_URL` below is `http://localhost:3000`, or the port you set as `PORTAL_PORT`.

| What | Settings |
|---|---|
| Resource servers | HR API `https://hr.acme.example/api` (`leave:view`, `leave:apply`, `leave:approve`); HR MCP `https://hr.acme.example/mcp` (`hr.calendar`, `hr.plan`, `hr.request`, `hr.team`, `hr.decide`); IT API `https://it.acme.example/api` (`ticket:view`, `ticket:create`, `ticket:resolve`); IT MCP `https://it.acme.example/mcp` (`it.status`, `it.kb`, `it.ticket.create`, `it.ticket.read`); HR agent chat `https://hr-agent.acme.example` (`agent:access`); IT agent tasks `https://it-agent.acme.example` (`it-agent:invoke`) |
| Roles | `acme-employee`, `acme-manager`, `acme-intern`, `acme-hr-agent-role` and `acme-it-agent-role`, with the permissions in the README's [roles table](../README.md#who-may-call-what). If you set up the IT service, also IT resolver, with only `ticket:resolve`, in the IT Agent's organization unit. The servers check permissions, not role names, so other names work too |
| People | `maya` (Employee), `arjun` (Employee and Manager), `leo` (Intern), with first, last and full names and an email. Set each one's password |
| Portal | A browser application (public client): authorization code with PKCE, redirect URI `PORTAL_URL/callback`, post-logout redirect URI `PORTAL_URL/`. Access token: `username` and `name`. ID token: `username`, `name`, `given_name` and `email`, with the `profile` scope giving `name`, `given_name`, `family_name` and `username`; the portal greets people by these. Sign in with the shared sign-in flow below, and give it a sign-out flow so sign-out works |
| HR Agent | Client credentials for its own token, which must carry `sub_type`: the IT Agent accepts only callers whose `sub_type` is `agent`. To act for people: authorization code with PKCE, refresh token, redirect URI `PORTAL_URL/agent/callback` (or another name for your machine, see below), people of the person user type, and `username` and `name` in the person's token. Sign people in with the shared sign-in flow below, and set the HR Agent's consent to always prompt, so every approval shows the consent screen even when the person approved before |
| IT Agent | Client credentials for its own token, and token exchange so it can exchange a person's token from the HR Agent, with `username` and `name` in the result. It acts for people only through token exchange, so it needs no authorization code grant or redirect URI |
| IT service | Optional: without it, tickets open without a resolver agent. An application with client credentials only, for example of the Backend service type. Give it a role with the organization permission (`org`) of the identity server's own resource server, **Data Plane** in the console's permission picker: the console offers the agent permissions only as part of it, so this role can manage everything in its organization unit, not only agents. Give the same role `ticket:resolve` of the IT API: the flow gives every resolver the IT resolver role, and a caller may assign a role only when it holds every permission the role grants. Add `ouId` to its access token: the agents API acts only in the organization unit a token names. Resolver agents get the IT Agent's agent type and organization unit, and the IT resolver role from the flow |
| IT Ticket Resolver Onboarding flow | Needed with the IT service: the IT service onboards every resolver through it. In **Flows**, create a flow of the **Administration** type from the **Agent Onboarding Flow (Own Identity)** template, named IT Ticket Resolver Onboarding with the handle `it-ticket-resolver-onboarding` (another handle goes in `RESOLVER_FLOW_HANDLE`). Keep it in the same organization unit as the IT service's application, as a project flow is by default. Delete its owner prompt and owner step (`prompt_owner`, `owner_resolution`) and connect the organization unit step's success to the provisioning step: the IT service owns its resolvers, and gives the flow every value at the start. In the provisioning step, set **Assign role** to IT resolver. A flow that stops to ask for anything leaves the ticket without a resolver |
| CORS | Allow the origin `PORTAL_URL`: the portal calls the token endpoint from the browser |
| Shared sign-in flow | One authentication flow for both the portal and the HR Agent: check for a sign-in session, password, session, authorization check, then consent. Give the consent step a condition so it runs for the HR Agent only: key `{{ctx(clientId)}}`, value the HR Agent's client ID, and, when skipped, go to the step after consent. A sign-in session belongs to one flow, so sharing it means a person signed in to the portal approves the HR Agent on the consent screen alone, without the password again, and the portal gets its other two tokens from that session without a consent screen |
| Logos | Give the portal and the HR Agent a logo URL (a `data:` URL works), so the sign-in and consent pages show their pictures |

The APIs' permissions use `:` as their delimiter, for example resource `leave` with action `view`. The MCP servers' permissions use `.`, for example resource `hr` with action `plan`. If an MCP server can't group permissions that way, use `:` as its delimiter and give each tool permission the full string as its handle, for example `hr.plan`. Tokens then carry the same permission strings.

If your organization has environments, deploy your changes to the one you use. Its issuer URL and the generated client IDs apply to that environment.

### A redirect URI that isn't localhost

If your organization won't accept a `localhost` redirect URI for the HR Agent, register the HR Agent under another name for your machine. Add the name to your hosts file (`/etc/hosts` on macOS and Linux, `C:\Windows\System32\drivers\etc\hosts` on Windows):

```text
127.0.0.1 acme.test
```

Register `http://acme.test:3000/agent/callback` as the HR Agent's redirect URI, with your `PORTAL_PORT` in place of `3000`, and put the same value in `.env`:

```bash
HR_AGENT_REDIRECT_URI=http://acme.test:3000/agent/callback
```

Keep opening the portal at `http://localhost:3000`: its sign-in code runs only on `localhost` or HTTPS. Only the page that takes a person back to the portal after they approve the HR Agent uses the other name.

## 2. Point the sample at it

Copy `.env.example` to `.env` and fill in:

```bash
IAM_URL=https://your-issuer          # "issuer" in /.well-known/openid-configuration

PORTAL_CLIENT_ID=                    # the portal's client ID

HR_AGENT_ID=                         # the HR Agent's ID: the sub of its own tokens
HR_AGENT_CLIENT_ID=                  # the HR Agent's client ID
HR_AGENT_CLIENT_SECRET=
IT_AGENT_ID=
IT_AGENT_CLIENT_ID=
IT_AGENT_CLIENT_SECRET=

MAYA_USER_ID=                        # user IDs: the sub of each person's tokens
ARJUN_USER_ID=
LEO_USER_ID=

IT_SERVICE_CLIENT_ID=                # optional: the IT service's application, which onboards resolver agents
IT_SERVICE_CLIENT_SECRET=
```

The sample uses `IAM_URL` both as the issuer it checks in every token and as the base of the `/oauth2/authorize`, `/oauth2/token` and `/oauth2/jwks` endpoints. Check that the discovery document's `token_endpoint` is `IAM_URL/oauth2/token`; an issuer that differs from its endpoint base isn't supported.

An agent's ID and its client ID are different values. The servers check the ID, which tokens carry as `sub` and in `act`. The agent signs in with the client ID and secret.

The user IDs link Maya, Arjun and Leo to their leave and tickets in the HR and IT servers' sample data, and make Arjun the manager of Maya and Leo. A person whose ID isn't set still signs in, as an employee with no sample leave or tickets; without `ARJUN_USER_ID`, Arjun has no team to manage.

Compose stops if `IAM_URL`, the portal and agent IDs, or an agent secret is missing.

The IT server asks for the IT service's token with `scope=org` and `resource=IAM_URL`, the identity server's own resource server. If your organization names that permission differently, set it in `AGENT_ADMIN_SCOPES`.

## 3. Run it

```bash
docker compose up -d --build
```

Open the portal at `PORTAL_URL` and sign in with the passwords you set. `./reset.sh` starts the local services over, and open portal tabs end their sign-in session on their next load; consents live in your organization and stay.
