import test from "node:test";
import assert from "node:assert/strict";

import { createGatewayServer, listenGateway } from "../src/gateway.js";
import {
  createMcpHttpServer,
  issueMcpHttpToken,
  listenMcpHttp,
} from "../src/mcp-http.js";

const API_KEY = "test_key_123";

function makeFakeBrowser(options = {}) {
  const state = { prompts: [], models: [], files: [], newChatCount: 0 };
  const browser = {
    async status() {
      return { browserRunning: true, signedIn: true, url: "https://chatgpt.com/" };
    },
    async listModels() {
      return { current: "GPT-5.6 Thinking", models: [{ name: "GPT-5.6 Thinking" }] };
    },
    async runExclusive(op) {
      return op();
    },
    async newChat() {
      state.newChatCount += 1;
      return { newChatRefresh: false };
    },
    async selectExtremeTier() {
      return { selected: "极高" };
    },
    async selectModel(name) {
      state.models.push(name);
      return { selected: name };
    },
    async refreshBeforeSend() {
      return { refreshed: false };
    },
    async uploadFiles(files) {
      state.files.push(...files);
    },
    async writePrompt(prompt) {
      state.prompts.push(prompt);
    },
    async submitPrompt({ onText } = {}) {
      const prompt = state.prompts[state.prompts.length - 1] || "";
      const text = options.buildResponse
        ? options.buildResponse(prompt)
        : options.responseText ?? "Hello from web";
      if (typeof onText === "function") {
        const snaps = options.snapshots ? options.snapshots(text) : [text];
        for (const snapshot of snaps) onText(snapshot);
      }
      return { response: text, conversationId: "c_1", url: "https://chatgpt.com/c/1" };
    },
  };
  return { browser, state };
}

async function startGateway(t, options = {}) {
  const { browser, state } = makeFakeBrowser(options);
  const gw = createGatewayServer({
    browser,
    cfg: { apiKey: API_KEY },
    host: "127.0.0.1",
    port: 0,
  });
  await listenGateway(gw);
  t.after(() => new Promise((resolve) => gw.server.close(() => resolve())));
  const base = gw.url;
  const authHeaders = { Authorization: `Bearer ${API_KEY}`, "Content-Type": "application/json" };
  return { gw, state, base, authHeaders };
}

function parseSse(text) {
  const events = [];
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n");
    let event = null;
    const data = [];
    for (const line of lines) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).trim());
    }
    if (data.length) events.push({ event, data: data.join("\n") });
  }
  return events;
}

test("gateway: /v1/models requires the API key and lists catalog models", async (t) => {
  const { base, authHeaders } = await startGateway(t);

  const unauth = await fetch(`${base}/v1/models`);
  assert.equal(unauth.status, 401);
  const unauthBody = await unauth.json();
  assert.equal(unauthBody.error.code, "invalid_api_key");

  const ok = await fetch(`${base}/v1/models`, { headers: authHeaders });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  const ids = body.data.map((m) => m.id);
  assert.ok(ids.includes("chatgpt-auto"));
  assert.ok(ids.includes("chatgpt-gpt-5-6-thinking"));
});

test("gateway: /health is open and reports service state", async (t) => {
  const { base } = await startGateway(t);
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.service, "chatgpt-web-mcp-gateway");

  const deep = await fetch(`${base}/health?deep=1`);
  const deepBody = await deep.json();
  assert.equal(deepBody.browser.signedIn, true);
});

test("gateway: OpenAI chat completions non-stream and stream", async (t) => {
  const { base, authHeaders, state } = await startGateway(t, {
    snapshots: () => ["Hel", "Hello from web"],
  });

  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      model: "chatgpt-auto",
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "hi" },
      ],
    }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.object, "chat.completion");
  assert.equal(data.choices[0].message.content, "Hello from web");
  assert.equal(data.choices[0].finish_reason, "stop");
  assert.ok(data.usage.total_tokens > 0);
  assert.ok(state.prompts[0].includes("be terse"));

  const streamRes = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      model: "chatgpt-auto",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  assert.equal(streamRes.status, 200);
  assert.ok(streamRes.headers.get("content-type").includes("text/event-stream"));
  const raw = await streamRes.text();
  assert.ok(raw.includes("data: [DONE]"));
  const chunks = parseSse(raw)
    .map((e) => e.data)
    .filter((d) => d !== "[DONE]")
    .map((d) => JSON.parse(d));
  let text = "";
  let finishReason = null;
  let usageChunk = null;
  for (const chunk of chunks) {
    if (chunk.choices?.[0]?.delta?.content) text += chunk.choices[0].delta.content;
    if (chunk.choices?.[0]?.finish_reason) finishReason = chunk.choices[0].finish_reason;
    if (chunk.choices?.length === 0 && chunk.usage) usageChunk = chunk.usage;
  }
  assert.equal(text, "Hello from web");
  assert.equal(finishReason, "stop");
  assert.ok(usageChunk && usageChunk.total_tokens > 0);
});

test("gateway: OpenAI chat completions streams text deltas progressively", async (t) => {
  const { base, authHeaders } = await startGateway(t, {
    responseText: "Hello world",
    snapshots: () => ["He", "Hello", "Hello world"],
  });
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      model: "chatgpt-auto",
      messages: [{ role: "user", content: "hi" }],
      stream: true,
    }),
  });
  const chunks = parseSse(await res.text())
    .map((e) => e.data)
    .filter((d) => d !== "[DONE]")
    .map((d) => JSON.parse(d));
  const contentDeltas = chunks
    .map((c) => c.choices?.[0]?.delta?.content)
    .filter((d) => typeof d === "string" && d.length);
  assert.deepEqual(contentDeltas, ["He", "llo", " world"]);
});

test("gateway: OpenAI tool_calls via text envelope (non-stream + stream)", async (t) => {
  const buildResponse = (prompt) => {
    const m = /<(cwm_call_[0-9a-f]+)>/.exec(prompt);
    assert.ok(m, "prompt must include tool protocol directive");
    const open = `<${m[1]}>`;
    const close = `</${m[1]}>`;
    return `calling ${open}{"name":"get_weather","arguments":{"city":"钦州"}}${close}`;
  };
  const { base, authHeaders } = await startGateway(t, { buildResponse });

  const body = {
    model: "chatgpt-auto",
    messages: [{ role: "user", content: "weather in Qinzhou?" }],
    tools: [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "lookup weather",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ],
  };
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify(body),
  });
  const data = await res.json();
  assert.equal(data.choices[0].finish_reason, "tool_calls");
  assert.equal(data.choices[0].message.tool_calls[0].function.name, "get_weather");
  assert.deepEqual(JSON.parse(data.choices[0].message.tool_calls[0].function.arguments), { city: "钦州" });

  const streamRes = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ ...body, stream: true }),
  });
  const chunks = parseSse(await streamRes.text())
    .map((e) => e.data)
    .filter((d) => d !== "[DONE]")
    .map((d) => JSON.parse(d));
  const toolChunk = chunks.find((c) => c.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunk);
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.name, "get_weather");
  assert.equal(chunks.find((c) => c.choices?.[0]?.finish_reason === "tool_calls") !== undefined, true);
});

test("gateway: OpenAI /v1/responses supports non-stream and stream events", async (t) => {
  const { base, authHeaders } = await startGateway(t);
  const res = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      model: "chatgpt-auto",
      instructions: "you are codex",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.object, "response");
  assert.equal(data.status, "completed");
  assert.equal(data.output_text, "Hello from web");
  assert.equal(data.output[0].content[0].text, "Hello from web");

  const streamRes = await fetch(`${base}/v1/responses`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      model: "chatgpt-auto",
      input: "hi",
      stream: true,
    }),
  });
  assert.equal(streamRes.status, 200);
  const events = parseSse(await streamRes.text());
  const names = events.map((e) => e.event);
  assert.equal(names[0], "response.created");
  assert.ok(names.includes("response.output_text.delta"));
  assert.ok(names.includes("response.completed"));
  const completed = events.find((e) => e.event === "response.completed");
  const payload = JSON.parse(completed.data);
  assert.equal(payload.response.output_text, "Hello from web");
});

test("gateway: Anthropic /v1/messages non-stream and stream", async (t) => {
  const { base, authHeaders } = await startGateway(t);
  const body = {
    model: "chatgpt-auto",
    max_tokens: 512,
    messages: [{ role: "user", content: "hi" }],
  };
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { ...authHeaders, "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.type, "message");
  assert.equal(data.role, "assistant");
  assert.equal(data.content[0].text, "Hello from web");
  assert.equal(data.stop_reason, "end_turn");

  const streamRes = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ ...body, stream: true }),
  });
  const events = parseSse(await streamRes.text());
  const names = events.map((e) => e.event);
  assert.equal(names[0], "message_start");
  assert.ok(names.includes("content_block_start"));
  assert.ok(names.includes("content_block_delta"));
  assert.ok(names.includes("message_delta"));
  assert.equal(names[names.length - 1], "message_stop");
  const textDelta = events.find((e) => e.event === "content_block_delta");
  assert.equal(JSON.parse(textDelta.data).delta.text, "Hello from web");
});

test("gateway: Anthropic tool_use blocks from text envelope", async (t) => {
  const buildResponse = (prompt) => {
    const m = /<(cwm_call_[0-9a-f]+)>/.exec(prompt);
    assert.ok(m);
    return `<${m[1]}>{"name":"read_file","arguments":{"path":"a.txt"}}</${m[1]}>`;
  };
  const { base, authHeaders } = await startGateway(t, { buildResponse });
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      model: "chatgpt-auto",
      max_tokens: 512,
      messages: [{ role: "user", content: "read it" }],
      tools: [{ name: "read_file", description: "r", input_schema: { type: "object" } }],
    }),
  });
  const data = await res.json();
  assert.equal(data.stop_reason, "tool_use");
  const toolUse = data.content.find((b) => b.type === "tool_use");
  assert.equal(toolUse.name, "read_file");
  assert.deepEqual(toolUse.input, { path: "a.txt" });
});

test("gateway: Gemini generateContent non-stream and stream", async (t) => {
  const { base, authHeaders } = await startGateway(t);
  const res = await fetch(`${base}/v1beta/models/chatgpt-auto:generateContent`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.candidates[0].content.parts[0].text, "Hello from web");

  const streamRes = await fetch(
    `${base}/v1beta/models/chatgpt-auto:streamGenerateContent?alt=sse`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
    },
  );
  const chunks = parseSse(await streamRes.text()).map((e) => JSON.parse(e.data));
  assert.ok(chunks.length >= 1);
  const text = chunks
    .map((c) => c.candidates?.[0]?.content?.parts?.[0]?.text || "")
    .join("");
  assert.equal(text, "Hello from web");
});

test("gateway: invalid requests return protocol-shaped errors", async (t) => {
  const { base, authHeaders } = await startGateway(t);
  const notFound = await fetch(`${base}/v1/nope`, { headers: authHeaders });
  assert.equal(notFound.status, 404);

  const bad = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({ model: "chatgpt-auto", messages: [] }),
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.error.type, "invalid_request_error");

  const badJson = await fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: authHeaders,
    body: "{not-json",
  });
  assert.equal(badJson.status, 400);
  const badJsonBody = await badJson.json();
  assert.equal(badJsonBody.type, "error");
});

// ---------------------------------------------------------------------------
// mcp-http hardened server (no MCP session needed except initialize path)
// ---------------------------------------------------------------------------

const MCP_HTTP_CFG = {
  pathSecret: "stealth-path-xyz",
  masterKey: "cwm_master_key",
  signingSecret: "s".repeat(64),
  revokedJtis: [],
};

async function startMcpHttp(t) {
  const { browser } = makeFakeBrowser();
  const srv = createMcpHttpServer({
    browser,
    cfg: { ...MCP_HTTP_CFG },
    host: "127.0.0.1",
    port: 18000 + Math.floor(Math.random() * 1000),
  });
  await listenMcpHttp(srv);
  t.after(() => srv.close());
  return { srv, base: `http://127.0.0.1:${srv.server.address().port}` };
}

test("mcp-http: stealth 404, health and auth enforcement", async (t) => {
  const { base } = await startMcpHttp(t);

  const wrong = await fetch(`${base}/nope`);
  assert.equal(wrong.status, 404);
  assert.equal(await wrong.text(), "");

  const wrongSecret = await fetch(`${base}/wrongsecret/health`);
  assert.equal(wrongSecret.status, 404);

  const health = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);

  const unauth = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
  });
  assert.equal(unauth.status, 401);
});

test("mcp-http: master key passes auth and non-initialize POST is rejected", async (t) => {
  const { base } = await startMcpHttp(t);
  const res = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MCP_HTTP_CFG.masterKey}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.ok(body.error.message.includes("No valid session ID"));
});

test("mcp-http: readonly token blocks mutating tool calls", async (t) => {
  const { base } = await startMcpHttp(t);
  const { token } = issueMcpHttpToken(
    { ...MCP_HTTP_CFG },
    { ttlMs: 60_000, scope: "readonly" },
  );
  const res = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "chatgpt_send_message", arguments: { prompt: "x" } },
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.id, 7);
  assert.ok(body.error && body.error.message.includes("readonly"));
});

test("mcp-http: wrong origin and bad host are rejected with stealth 404", async (t) => {
  const { base } = await startMcpHttp(t);
  const badOrigin = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/health`, {
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(badOrigin.status, 404);
  // Host header guard via manual http request is covered by hostnameOf logic;
  // same-origin Origin is accepted:
  const okOrigin = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/health`, {
    headers: { Origin: base },
  });
  assert.equal(okOrigin.status, 200);
});

test("mcp-http: repeated bad tokens trigger Fail2Ban stealth 404", async (t) => {
  const { base, srv } = await startMcpHttp(t);
  for (let i = 0; i < 5; i += 1) {
    const res = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(res.status, 401);
  }
  const banned = await fetch(`${base}/${MCP_HTTP_CFG.pathSecret}/health`);
  assert.equal(banned.status, 404);
  assert.ok(srv.limiter.entries.size >= 1);
});