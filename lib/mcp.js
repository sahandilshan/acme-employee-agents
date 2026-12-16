// MCP over Streamable HTTP, stateless: every request carries its own bearer token, and every request
// gets a fresh server whose tools see that request's verified claims and trace ID.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

// Mounts an MCP endpoint. gate.mcpEntry decides who may connect; registerTools(server, ctx) adds the
// tools, each of which calls gate.tool before doing anything.
export function mountMcp(app, { path = '/mcp', name, resource, gate, registerTools }) {
  app.post(path, async (req, res) => {
    const entry = await gate.mcpEntry(req);
    if (!entry.ok) {
      res.set('WWW-Authenticate', `Bearer resource="${resource}", error="${entry.status === 401 ? 'invalid_token' : 'insufficient_scope'}"`);
      return res.status(entry.status).json({ jsonrpc: '2.0', error: { code: -32001, message: entry.reason }, id: null });
    }
    const server = new McpServer({ name, version: '1.0.0' });
    registerTools(server, { claims: entry.claims, trace: entry.trace });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  const notAllowed = (_req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST' }, id: null });
  app.get(path, notAllowed);
  app.delete(path, notAllowed);
}

// Helpers for tool results.
export const result = (data) => ({
  content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  structuredContent: data,
});
export const refused = (reason) => ({
  isError: true,
  content: [{ type: 'text', text: `Refused: ${reason}` }],
});

// Calls one tool on an MCP server with a bearer token, passing the trace ID along.
export async function callTool({ url, token, trace, name, args, clientName }) {
  const client = new Client({ name: clientName, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}`, 'x-trace-id': trace } },
  });
  try {
    await client.connect(transport);
    const res = await client.callTool({ name, arguments: args ?? {} });
    const text = res.content?.find((c) => c.type === 'text')?.text ?? '';
    return { ok: !res.isError, data: res.structuredContent ?? text, text };
  } catch (err) {
    // A refusal at the door (401/403) arrives as a transport error that wraps the server's JSON-RPC
    // error body; keep only the server's own message.
    const body = String(err.message).match(/\{.*\}/s)?.[0];
    let reason = err.message;
    try {
      reason = JSON.parse(body).error?.message ?? reason;
    } catch { /* not JSON: keep the transport's message */ }
    return { ok: false, refusedAtDoor: true, text: `Refused: ${reason}`, data: null };
  } finally {
    await client.close().catch(() => {});
  }
}
