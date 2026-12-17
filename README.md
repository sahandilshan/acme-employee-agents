# Employee agents with Choreo Identity & Access Management

A small company, Acme, gives its employees an HR agent. The agent books leave, answers policy questions, and hands IT problems to an IT agent. Every agent has its own identity in Choreo Identity & Access Management, and every server it calls checks who is acting, for whom, and with which permission.

The sample shows three patterns:

| Pattern | Example | Token the server sees |
|---|---|---|
| An agent acting on its own | "Which days are holidays in March?" | The HR agent's own token (client credentials) |
| An agent acting for a person | "Book March 10 to 14 as annual leave" | Maya's token, issued to the HR agent after she approves it, with `act: HR agent` |
| An agent calling another agent | "Raise a ticket for my VPN" | Maya's token, exchanged by the IT agent, with `act: IT agent > HR agent` |

An employee portal, the two agents, an HR server and an IT server, and a log console that shows every allow and refuse decision as it happens run on your machine with Docker Compose. People and agents sign in with your organization in Choreo Identity & Access Management.

## Run it

You need Docker with Compose, and an organization in Choreo Identity & Access Management. A [Gemini API key](https://aistudio.google.com/apikey) is optional: without one, the agents use a small keyword router, and every flow below still works.

1. Set up Acme in your organization and fill in `.env`: see [docs/set-up-acme.md](docs/set-up-acme.md).
2. Start the sample:

   ```bash
   docker compose up -d --build
   ```

3. Open:

   | What | Where |
   |---|---|
   | Employee portal | http://localhost:3000 |
   | Log console | http://localhost:3100 |

If a port is taken, change `PORTAL_PORT` or `LOG_CONSOLE_PORT` in `.env`.

Sign in as one of three people, with the passwords you set for them. The portal doesn't list them, as a real company portal wouldn't.

| Username | Person | Role | What the HR agent may do for them |
|---|---|---|---|
| `maya` | Maya Chen | Employee | Plan and request her leave; open and read her IT tickets |
| `arjun` | Arjun Mehta | Manager of Maya and Leo | Everything Maya's agent may do, plus see the team's absences and decide on their leave |
| `leo` | Leo Novak | Intern | Nothing: Leo uses the portal, but may not use the HR agent |

## Try it

Sign in as Maya, open the log console in a second window, and ask the HR agent each of these.

1. **"Which days are holidays in March?"** The HR agent answers with its own identity: company holidays are not personal data, so it needs nothing from Maya.
2. **"Book March 10 to 14 as annual leave."** The agent needs Maya's approval first. It sends her to Choreo Identity & Access Management, which shows her a consent screen listing only the permissions her role holds. After she approves, the agent plans the leave, then requests it. The Leave page shows the request as filed by the HR agent for Maya.
3. **"Is the VPN down?"** The HR agent asks the IT agent. Both act on their own: service status is not personal.
4. **"My VPN keeps dropping. Raise a ticket for me."** After Maya approves IT tickets, the HR agent sends the IT agent its own token plus Maya's. The IT agent exchanges Maya's token for one that names both agents and carries only the permission it needs, then opens the ticket. The ticket shows the full chain: IT agent via the HR agent, for Maya.

Then sign out and sign in as Arjun: ask **"What is pending for me?"** and **"Approve LV-2103"**. Then try Leo: the HR Agent's panel tells him it isn't part of his role, and the log console shows the refusal.

To show two people side by side, for example Maya asking for leave and Arjun approving it, sign in the second person in a private window or another browser profile. Tabs of one browser window share one sign-in session, so a second sign-in there stops and offers to sign the first person out.

Under each agent reply, the chain of hands shows who did each step and for whom; a refused step shows **Blocked** and the reason. Drag the panel's edge to widen it, or collapse it to the side. Click **View in log** under a reply to open that request in the log console.

The Agents page shows what each agent does on its own and what you approved it to do for you, lets you remove those approvals, and lists the leave requests, decisions and tickets the agents made for you, each with its chain.

To show the sample to others, follow [docs/demo-script.md](docs/demo-script.md).

### Denials you can trigger

| Try | Refused by | Why |
|---|---|---|
| Sign in as Leo | HR agent | Leo's portal token has no `agent:access` |
| Approve IT tickets as Maya, then run `./try-bypass.sh maya` | IT MCP server | The HR agent sends Maya's IT token straight to the IT server. The token's current actor is the HR agent, and the IT server accepts person tokens only from the IT agent |
| Call `GET /hr/api/me/leaves` on the portal with an agent's token | HR server | The REST APIs are for people: tokens from the portal, with no actor |
| Call the HR MCP server with the IT agent's token | HR server | Wrong audience: the token is for the IT MCP server |
| As Arjun, ask "Approve the pending request" without naming it | HR agent | The agent approves or rejects only a request named by its ID in your own message, so text it reads elsewhere can't make it decide |

## Start over

```bash
./reset.sh
```

This rebuilds anything you changed and puts the sample back to how it started: the servers, agents and log console start empty, and open portal tabs sign out, from the portal and from Choreo Identity & Access Management, on their next load. Consents live in your organization and stay. Nothing is kept on disk, so `docker compose down` followed by `docker compose up -d` does the same.

## How it works

```
             portal tokens (one per server)
  Browser ─────────────────────────────────────►  HR server REST    IT server REST
     │
     │ chat token (agent:access)
     ▼
  HR agent ──── own token (hr.calendar) ───────►  HR MCP server
     │     ──── Maya's token, act=HR agent ────►  HR MCP server
     │
     │ own token (it-agent:invoke) + Maya's IT token
     ▼
  IT agent ──── own token (it.status, it.kb) ──►  IT MCP server
           ──── exchanged token,  ─────────────►  IT MCP server
                act=IT agent > HR agent
```

### Who may call what

Your organization holds six resource servers. Each token names exactly one of them as its audience.

| Resource server | Called by | Permissions |
|---|---|---|
| HR API `https://hr.acme.example/api` | People, through the portal | `leave:view`, `leave:apply`, `leave:approve` |
| HR MCP `https://hr.acme.example/mcp` | The HR agent | `hr.calendar` (own), `hr.plan`, `hr.request`, `hr.team`, `hr.decide` (for a person) |
| IT API `https://it.acme.example/api` | People, through the portal | `ticket:view`, `ticket:create` |
| IT MCP `https://it.acme.example/mcp` | The IT agent | `it.status`, `it.kb` (own), `it.ticket.create`, `it.ticket.read` (for a person) |
| HR agent chat `https://hr-agent.acme.example` | People, through the portal | `agent:access` |
| IT agent tasks `https://it-agent.acme.example` | The HR agent | `it-agent:invoke` |

The REST APIs and the MCP servers are separate on purpose. They expose different operations with different permissions, because what a person may click is not the same as what an agent may do for them.

Roles grant the permissions:

| Role | Holder | Permissions |
|---|---|---|
| `acme-employee` | Maya, Arjun | `leave:view`, `leave:apply`, `ticket:view`, `ticket:create`, `agent:access`, `hr.plan`, `hr.request`, `it.ticket.create`, `it.ticket.read` |
| `acme-manager` | Arjun | `leave:approve`, `hr.team`, `hr.decide` |
| `acme-intern` | Leo | `leave:view`, `leave:apply`, `ticket:view`, `ticket:create` |
| `acme-hr-agent-role` | HR agent | `hr.calendar`, `it-agent:invoke` |
| `acme-it-agent-role` | IT agent | `it.status`, `it.kb` |

The IT agent holds no ticket permission of its own. It can open a ticket only with a person's authority, which it gets by exchanging that person's token.

### What each server checks

Every service verifies a token's signature against your organization's keys, its issuer, and that its audience is the service itself. Then:

- **HR and IT REST APIs** accept a person's own token from the portal: no `act` claim, issued to the `acme-portal` client, holding the route's permission.
- **HR and IT MCP servers** accept their own agent only: the agent's own token, or a person's token whose current actor (`act.sub`) is that agent. Each tool says whether it runs as the agent or for a person, and which permission it needs.
- **The HR agent** accepts chat only with a person's portal token holding `agent:access`. It decides on leave only when your message names the request (for example `LV-2103`), and the HR server leaves team members' notes out of what the agent's model reads.
- **The IT agent** accepts tasks only with an agent's own token holding `it-agent:invoke`, which only the HR agent's role grants. An attached person token must be for the IT MCP server and name the calling agent as its current actor.

### The three kinds of token

In these examples and the log lines below, `acme-maya`, `acme-hr-agent` and `acme-it-agent` stand for the IDs your organization generated.

The agent's own token, from client credentials:

```json
{ "sub": "acme-hr-agent", "sub_type": "agent", "aud": "https://hr.acme.example/mcp", "scope": "hr.calendar" }
```

A person's token, issued to the HR agent after the person approved it:

```json
{ "sub": "acme-maya", "aud": "https://hr.acme.example/mcp", "scope": "hr.plan hr.request",
  "act": { "sub": "acme-hr-agent" } }
```

The same person's token after the IT agent exchanged it (RFC 8693) for one tool:

```json
{ "sub": "acme-maya", "aud": "https://it.acme.example/mcp", "scope": "it.ticket.create",
  "act": { "sub": "acme-it-agent", "act": { "sub": "acme-hr-agent" } } }
```

An exchanged token can carry only permissions the person's token already had. The IT agent asks for just the one each tool needs.

## Logs

Every service writes one line per decision to its terminal (`docker compose logs -f hr-server`) and sends it to the log console:

```
11:42:02.926 it-agent  t-b6e9 EXCHANGE       token-exchange         mode=delegated  sub=acme-maya  act=acme-it-agent>acme-hr-agent  aud=it-mcp  perms=it.ticket.create
11:42:02.935 it-server t-b6e9 MCP      ALLOW raise_ticket           mode=delegated  sub=acme-maya  act=acme-it-agent>acme-hr-agent  aud=it-mcp  need=it.ticket.create
```

`mode` is `own` (an agent as itself), `delegated` (a person, with agents acting for them) or `user` (a person, directly). One trace ID follows a request across every service. The log console groups lines by trace, filters by person, mode and decision, and shows the decoded claims of each token. Tokens themselves never leave the services.

| Setting | Effect |
|---|---|
| `LOG_CLAIMS=full` | Also print decoded claims in the terminal |
| `LOG_FORMAT=json` | Print JSON lines instead of text |

## Configuration

All settings live in `.env`; see `.env.example`.

| Setting | Default | Meaning |
|---|---|---|
| `IAM_URL` | none | Your organization's issuer: see [docs/set-up-acme.md](docs/set-up-acme.md) |
| `PORTAL_CLIENT_ID`, `HR_AGENT_ID`, `HR_AGENT_CLIENT_ID`, `IT_AGENT_ID`, `IT_AGENT_CLIENT_ID` | none | IDs your organization generated |
| `HR_AGENT_CLIENT_SECRET`, `IT_AGENT_CLIENT_SECRET` | none | The agents' client secrets |
| `MAYA_USER_ID`, `ARJUN_USER_ID`, `LEO_USER_ID` | empty | User IDs that link each person to their sample leave and tickets |
| `HR_AGENT_REDIRECT_URI` | `http://localhost:PORTAL_PORT/agent/callback` | Where a person comes back after they approve the HR agent: see [docs/set-up-acme.md](docs/set-up-acme.md) |
| `GEMINI_API_KEY` | empty | Gemini key for both agents. Empty: keyword router |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Gemini model |
| `PORTAL_PORT`, `LOG_CONSOLE_PORT` | `3000`, `3100` | Ports on your machine |
| `LOG_KEY` | see file | Key the services use to send lines to the log console |

## Repository layout

| Path | What |
|---|---|
| `portal/` | The employee portal: page, sign-in, and a pass-through to the servers and the HR agent |
| `hr-agent/`, `it-agent/` | The agents: token handling, tools, and the keyword router used without Gemini |
| `hr-server/`, `it-server/` | REST API and MCP server of each system, with sample data |
| `log-console/` | The log console |
| `docs/set-up-acme.md` | What to create in Choreo Identity & Access Management, and the settings that point the sample at it |
| `docs/demo-script.md` | A 15-minute walkthrough for showing the sample to others |
| `reset.sh`, `try-bypass.sh` | Start over; try the shortcut the IT server refuses |
| `lib/` | Shared code: token checks, the gate every server uses, decision logging, the MCP client, the Gemini loop |

## Not for production

This is a sample. Data lives in memory, the services talk to each other over plain HTTP, the `LOG_KEY` in `.env.example` is public, and the log console has no sign-in. Ports are published on `127.0.0.1` only, so other machines can't reach them.

## License

Apache License 2.0. See [LICENSE](LICENSE).
