# Demo script

A walkthrough for showing the sample to others, in about 20 minutes. It assumes you set up Acme as in [set-up-acme.md](set-up-acme.md) and have the three people's passwords.

## Before you start

- Run `./reset.sh`, so the request IDs match the ones below. Run it at least five minutes after the last ticket you opened: a resolver whose lifespan hasn't ended stays in your organization, and a new ticket with its number gets a resolver whose name ends in a short code, such as **IT Resolver for IT-1045 (3267)**.
- At least five minutes before you start, sign in as Maya, open **IT help** and open a ticket: category Hardware problem, title "The third-floor printer doesn't print". Its resolver agent leaves it for the IT team, because printing has an outage, and by the time you start its lifespan has ended. Sign out.
- Put the portal (http://localhost:3000) and the log console (http://localhost:3100) side by side.
- On each consent screen, switch on the permissions and attributes the person gives, then click **Allow** once.

## The walkthrough

1. **Sign-in page.** Acme's own portal: leave, IT help and the HR Agent. *"Watch the label under each answer. It says whether an agent acted on its own, for Maya, or through another agent for her."* Sign in as Maya.
2. **"Which days are holidays in March?"** In the log console, point at the HR server's line: allowed, HR Agent on its own, `hr.calendar`. *"Company data, so the agent uses its own identity."*
3. **"Book March 10 to 14 as annual leave"**. Maya gives the agent consent: **Review and approve**, then **Allow**. This lets the agent work with her leave; the request itself waits for her manager. Point at the **Approved by you** card, which lists only the permissions her role holds, and at LV-2105, "filed HR Agent for Maya". *"It acts for Maya only after she consents, and only for what she allowed."*
4. **"Is the VPN down?"** Point at the steps: the HR Agent hands the question to the IT Agent, both on their own. *"Agent to agent, each with its own identity."*
5. **"My VPN keeps dropping. Raise a ticket for me."** Maya consents again, for IT tickets this time. In the log console, point at "Exchanged the person's token": IT Agent, through the HR Agent, for Maya, with only `it.ticket.create`. *"The IT Agent exchanges Maya's token for one that names both agents and carries only the permission this step needs."*
6. **IT help page.** IT-1045, the VPN ticket the agents just opened, has a resolver agent of its own, **IT Resolver for IT-1045**: it left the ticket for the IT team, because the VPN is degraded. Open a ticket here too: category Software, title "Mail does not sync on my phone". The new ticket shows **IT Resolver for IT-1046**, "Working on it" and when its lifespan ends, then "Resolved it" with the steps. In the log console, point at "Onboarded IT Resolver for IT-1046 through the IT Ticket Resolver Onboarding flow" by the IT service on its own, then at the resolver's own lines: its token carries only `ticket:resolve`, from the IT resolver role the flow gave it, and the IT server let it in because it is also the agent assigned to IT-1046. *"Every ticket gets a new agent, onboarded for that ticket alone, with a five-minute lifespan. The IT service doesn't create agents by hand: it runs an onboarding flow the administrator owns and passes in a description that names the ticket, and the lifespan. The flow gives the agent one role, with one permission. The agent decides on its own whether it can fix the problem."* Then point at IT-1044, the printer ticket from before you started: its resolver shows **Expired**. Click **Refused** in the log console: "Was refused its own token: its lifespan ended". *"When the lifespan ends, Choreo Identity & Access Management stops issuing the agent tokens. Nobody has to remember to switch it off."*
7. **Agents page.** Show "Done for you", then click **Remove approvals** in the HR Agent card. Ask **"Book March 22 to 25 as annual leave"** and consent with only `hr.plan` switched on. "Requested leave" shows **Blocked**: not allowed to request leave for her. *"Maya decides how far the agent goes, and the HR server enforces it."* Sign out.
8. **Arjun.** Ask **"What is pending for me?"** and consent: his card lists four permissions. Then ask **"Approve LV-2103"**: as Leo's manager, Arjun approves Leo's leave. Point at "decided HR Agent for Arjun". *"Same agent. What it may do depends on whose consent it holds."* Sign out.
9. **Leo.** The HR Agent panel says "The HR Agent isn't part of your role". *"Leo's role doesn't include the agent, so it turns him away at the door."*

Show Arjun before Leo, so Leo's Leave page shows his request decided by Arjun's agent.

**In five minutes:** steps 2, 3, 5 and 6, then the Agents page.

## If something goes wrong

- **"Another person is signed in to Acme in this browser":** click **Sign out the other person**, then sign in again. To show two people at once, sign the second one in to a private window.
- **A slow answer, or "The HR Agent couldn't finish that":** ask again.
- **A ticket says the resolver "none could be onboarded":** the IT service's application, its role (`org` and `ticket:resolve`), its secret or the IT Ticket Resolver Onboarding flow is missing. See the IT service and the flow in [set-up-acme.md](set-up-acme.md).
- **A ticket's resolver says "Didn't finish" and the log says "missing ticket:resolve":** the flow's provisioning step doesn't assign the IT resolver role, or that role lacks `ticket:resolve`. See the flow in [set-up-acme.md](set-up-acme.md).
- **A step is refused right after consent:** the permissions weren't switched on. Click **Remove approvals** in the HR Agent panel and ask again.
