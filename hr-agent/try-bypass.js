// Run by ./try-bypass.sh inside the HR agent's container: asks the agent's loopback-only check to send
// a person's IT token straight to the IT MCP server. See "A check you run from a terminal" in server.js.
const username = (process.argv[2] || 'maya').toLowerCase();
try {
  const res = await fetch(`http://127.0.0.1:${process.env.CHECKS_PORT ?? '5091'}/bypass`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username }),
  });
  const body = await res.json().catch(() => ({ message: `The HR agent answered ${res.status}.` }));
  console.log(body.message);
  if (body.trace) console.log(`Trace ${body.trace}: open it in the log console to see each decision.`);
  process.exitCode = res.ok && body.refused ? 0 : 1;
} catch (err) {
  console.log(`Couldn't reach the HR agent's check (${err.cause?.code ?? err.message}). Is the stack up? Run docker compose up -d --build`);
  process.exitCode = 1;
}
