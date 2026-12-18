import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  StreamingToolCallParser,
  StopSequenceFilter,
  IncrementalTextTracker,
  buildToolProtocolDirective,
  normalizeAnthropicTools,
  normalizeGeminiTools,
  normalizeOpenAITools,
  newToolCallNonce,
  makeToolTags,
  parseSingleToolCallJson,
  estimateTokens,
  slugifyModelName,
  stripBuiltinCodeExecTail,
} from "../src/tool-protocol.js";

import {
  compileAnthropicMessagesToPrompt,
  compileGeminiGenerateToPrompt,
  compileOpenAIChatToPrompt,
  compileOpenAIResponsesToPrompt,
} from "../src/prompt-compiler.js";

import {
  GatewayModelCatalog,
  TurnStream,
  verifyGatewayKey,
  generateGatewayApiKey,
} from "../src/gateway.js";

import { parseCookieInput } from "../src/cookie-import.js";

import {
  Fail2BanLimiter,
  issueMcpHttpToken,
  verifyMcpHttpToken,
  revokeMcpHttpToken,
} from "../src/mcp-http.js";

// ---------------------------------------------------------------------------
// tool-protocol
// ---------------------------------------------------------------------------

test("normalizeOpenAITools supports function tools, legacy functions and tool_choice", () => {
  const { tools, mode, forcedName } = normalizeOpenAITools(
    [
      {
        type: "function",
        function: {
          name: "get_weather",
          description: "weather lookup",
          parameters: { type: "object", properties: { city: { type: "string" } } },
        },
      },
    ],
    null,
    { type: "function", function: { name: "get_weather" } },
  );
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "get_weather");
  assert.equal(mode, "forced");
  assert.equal(forcedName, "get_weather");

  const legacy = normalizeOpenAITools(null, [{ name: "shell", parameters: { type: "object" } }], "required");
  assert.equal(legacy.tools[0].name, "shell");
  assert.equal(legacy.mode, "required");

  assert.equal(normalizeOpenAITools([], null, "none").mode, "none");
});

test("normalizeAnthropicTools and normalizeGeminiTools map input schemas", () => {
  const a = normalizeAnthropicTools(
    [{ name: "read_file", description: "read", input_schema: { type: "object", properties: { path: { type: "string" } } } }],
    { type: "tool", name: "read_file" },
  );
  assert.equal(a.mode, "forced");
  assert.equal(a.forcedName, "read_file");
  assert.equal(a.tools[0].parameters.properties.path.type, "string");

  const g = normalizeGeminiTools({
    tools: [
      {
        functionDeclarations: [
          { name: "lookup", description: "d", parameters: { type: "object", properties: {} } },
          { name: "other", description: "d", parameters: { type: "object", properties: {} } },
        ],
      },
    ],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] } },
  });
  assert.equal(g.tools.length, 1);
  assert.equal(g.tools[0].name, "lookup");
  assert.equal(g.mode, "forced");
  assert.equal(g.forcedName, "lookup");
});

test("buildToolProtocolDirective embeds nonce tags and forced mode", () => {
  const nonce = newToolCallNonce();
  const { open, close } = makeToolTags(nonce);
  const directive = buildToolProtocolDirective(
    [{ name: "f", description: "", parameters: {} }],
    { nonce, mode: "forced", forcedName: "f" },
  );
  assert.ok(directive.includes(open));
  assert.ok(directive.includes(close));
  assert.ok(directive.includes("MUST invoke tool \"f\""));
  assert.equal(buildToolProtocolDirective([], { nonce }), "");
  assert.equal(buildToolProtocolDirective([{ name: "x" }], { nonce, mode: "none" }), "");
});

test("StreamingToolCallParser parses tool envelope split over arbitrary chunks", () => {
  const nonce = "abc123";
  const { open, close } = makeToolTags(nonce);
  const raw = `Let me check. ${open}{"name":"get_weather","arguments":{"city":"南宁"}}${close} done`;
  const parser = new StreamingToolCallParser(nonce, new Set(["get_weather"]));

  let visible = "";
  let calls = [];
  // feed 1 char at a time: must be safe at every boundary
  for (const ch of raw) {
    const out = parser.feed(ch);
    visible += out.visible;
    calls = calls.concat(out.calls);
  }
  const tail = parser.flush();
  visible += tail.visible;
  calls = calls.concat(tail.calls);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "get_weather");
  assert.deepEqual(calls[0].arguments, { city: "南宁" });
  assert.equal(calls[0].argumentsJson, JSON.stringify({ city: "南宁" }));
  assert.equal(visible, "Let me check.  done");
});

test("StreamingToolCallParser strips dangling code fences around envelopes and handles multiple calls", () => {
  const nonce = "f00d";
  const { open, close } = makeToolTags(nonce);
  const raw = [
    "first",
    "```json",
    `${open}{"name":"a","arguments":{}}${close}`,
    "```",
    "middle ",
    `${open}{"name":"b","arguments":{"x":1}}${close}`,
    "tail",
  ].join("\n");
  const parser = new StreamingToolCallParser(nonce, null);
  const out1 = parser.feed(raw.slice(0, 30));
  const out2 = parser.feed(raw.slice(30));
  const tail = parser.flush();
  const visible = out1.visible + out2.visible + tail.visible;
  const calls = [...out1.calls, ...out2.calls, ...tail.calls];
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.name), ["a", "b"]);
  assert.ok(!visible.includes("```"));
  assert.ok(visible.includes("first"));
  assert.ok(visible.includes("tail"));
});

test("StreamingToolCallParser flushes unterminated envelope back as visible text", () => {
  const nonce = "zzz";
  const { open } = makeToolTags(nonce);
  const parser = new StreamingToolCallParser(nonce, null);
  const a = parser.feed(`hello ${open}{"name":"x"`);
  assert.equal(a.calls.length, 0);
  const tail = parser.flush();
  assert.ok((a.visible + tail.visible).includes("hello "));
});

test("parseSingleToolCallJson accepts string arguments and fenced JSON", () => {
  const parsed = parseSingleToolCallJson('```json\n{"name":"shell","arguments":"{\\"cmd\\":\\"ls\\"}"}\n```');
  assert.equal(parsed.name, "shell");
  assert.deepEqual(parsed.arguments, { cmd: "ls" });
  assert.equal(parseSingleToolCallJson("not json"), null);
});

test("StopSequenceFilter truncates across chunk boundaries", () => {
  const f = new StopSequenceFilter(["STOP"]);
  const a = f.push("hello ST");
  const b = f.push("OPworld");
  assert.equal(f.stopped, true);
  assert.equal(a + b, "hello ");
  assert.equal(f.flush(), "");
  assert.equal(f.matchedSequence, "STOP");
});

test("IncrementalTextTracker converts revised cumulative snapshots to deltas", () => {
  const t = new IncrementalTextTracker();
  assert.equal(t.next("Hello"), "Hello");
  assert.equal(t.next("Hello"), "");
  assert.equal(t.next("Hello world"), " world");
  // prefix revision: anchor near the tail should still find new suffix
  const t2 = new IncrementalTextTracker();
  assert.equal(t2.next("abcdef end"), "abcdef end");
  assert.equal(t2.next("abXdef end"), "");
  const t3 = new IncrementalTextTracker();
  assert.equal(t3.next("1234567890"), "1234567890");
  const revised = t3.next("1234567890 more");
  assert.equal(revised, " more");
});

test("estimateTokens and slugifyModelName behave deterministically", () => {
  assert.ok(estimateTokens("hello world") > 0);
  assert.ok(estimateTokens("你好世界") >= 4);
  assert.equal(estimateTokens(""), 0);
  assert.equal(slugifyModelName("GPT-5.6 Thinking"), "gpt-5-6-thinking");
});

test("stripBuiltinCodeExecTail detects built-in sandbox fences", () => {
  const out = stripBuiltinCodeExecTail("answer\n```python?code_reference\nprint(1)");
  assert.equal(out.stripped, true);
  assert.equal(out.text, "answer");
  assert.equal(stripBuiltinCodeExecTail("plain").stripped, false);
});

// ---------------------------------------------------------------------------
// prompt compilers
// ---------------------------------------------------------------------------

test("compileOpenAIChatToPrompt compiles messages, tools and system prompt", async () => {
  const plan = await compileOpenAIChatToPrompt({
    model: "chatgpt-auto",
    messages: [
      { role: "system", content: "You are terse." },
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "weather?" },
    ],
    tools: [
      { type: "function", function: { name: "get_weather", description: "d", parameters: { type: "object", properties: {} } } },
    ],
    tool_choice: "auto",
    stream: true,
    stream_options: { include_usage: true },
  });
  assert.equal(plan.stream, true);
  assert.equal(plan.includeUsage, true);
  assert.equal(plan.tools.length, 1);
  assert.ok(plan.toolNonce.length > 0);
  assert.ok(plan.prompt.includes("[System Instruction]"));
  assert.ok(plan.prompt.includes("You are terse."));
  assert.ok(plan.prompt.includes("[User]\nhi"));
  assert.ok(plan.prompt.includes("[Model]\nhello"));
  assert.ok(plan.prompt.includes("<cwm_call_"));
  assert.deepEqual(plan.allowedToolNames, new Set(["get_weather"]));
});

test("compileOpenAIChatToPrompt flattens single user prompt without system", async () => {
  const plan = await compileOpenAIChatToPrompt({
    messages: [{ role: "user", content: "just this" }],
  });
  assert.equal(plan.prompt, "just this");
  assert.equal(plan.stream, false);
  assert.equal(plan.toolNonce, "");
});

test("compileOpenAIChatToPrompt decodes data-URI images into media files", async () => {
  const plan = await compileOpenAIChatToPrompt({
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "describe" },
          { type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
        ],
      },
    ],
  });
  assert.equal(plan.media.length, 1);
  assert.equal(plan.media[0].mimeType, "image/png");
  assert.ok(plan.media[0].filename.endsWith(".png"));
  assert.ok(plan.prompt.includes("[Attached Image #1:"));
});

test("compileOpenAIChatToPrompt includes tool call history and tool results", async () => {
  const plan = await compileOpenAIChatToPrompt({
    messages: [
      { role: "user", content: "run ls" },
      { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "shell", arguments: '{"cmd":"ls"}' } }] },
      { role: "tool", tool_call_id: "call_1", content: "file1" },
    ],
  });
  assert.ok(plan.prompt.includes("[Assistant Tool Call id=call_1 name=shell]"));
  assert.ok(plan.prompt.includes("[Tool Result"));
  assert.ok(plan.prompt.includes("file1"));
});

test("compileOpenAIResponsesToPrompt maps function_call items and instructions", async () => {
  const plan = await compileOpenAIResponsesToPrompt({
    model: "chatgpt-auto",
    instructions: "Code agent",
    input: [
      { type: "message", role: "user", content: [{ type: "input_text", text: "list files" }] },
      { type: "function_call", call_id: "call_a", name: "shell", arguments: '{"cmd":"ls"}' },
      { type: "function_call_output", call_id: "call_a", output: "a.txt" },
    ],
    tools: [{ type: "function", name: "shell", description: "run", parameters: { type: "object", properties: {} } }],
    stream: true,
  });
  assert.equal(plan.stream, true);
  assert.ok(plan.prompt.includes("Code agent"));
  assert.ok(plan.prompt.includes("list files"));
  assert.ok(plan.prompt.includes("[Assistant Tool Call id=call_a name=shell]"));
  assert.ok(plan.prompt.includes("a.txt"));
  assert.equal(plan.tools[0].name, "shell");
});

test("compileAnthropicMessagesToPrompt compiles system blocks, tool_use and tool_result", async () => {
  const plan = await compileAnthropicMessagesToPrompt({
    model: "chatgpt-auto",
    max_tokens: 1024,
    system: [{ type: "text", text: "anthropic system" }],
    messages: [
      { role: "user", content: "do it" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "calling" },
          { type: "tool_use", id: "toolu_1", name: "shell", input: { cmd: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "done" }],
      },
    ],
    tools: [{ name: "shell", description: "run", input_schema: { type: "object", properties: {} } }],
    stream: true,
  });
  assert.equal(plan.stream, true);
  assert.ok(plan.prompt.includes("anthropic system"));
  assert.ok(plan.prompt.includes("[Assistant Tool Call id=toolu_1 name=shell]"));
  assert.ok(plan.prompt.includes("[Tool Result id=toolu_1]\ndone"));
  assert.equal(plan.tools.length, 1);
});

test("compileGeminiGenerateToPrompt compiles contents, systemInstruction and functionResponse", async () => {
  const plan = await compileGeminiGenerateToPrompt({
    systemInstruction: { parts: [{ text: "gemini sys" }] },
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [{ functionCall: { name: "lookup", args: { q: 1 } } }] },
      { role: "user", parts: [{ functionResponse: { name: "lookup", response: { ok: true } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: "lookup", description: "d", parameters: { type: "object", properties: {} } }] }],
  });
  assert.ok(plan.prompt.includes("gemini sys"));
  assert.ok(plan.prompt.includes("[Assistant Tool Call name=lookup]"));
  assert.ok(plan.prompt.includes("[Tool Result name=lookup]"));
  assert.equal(plan.tools.length, 1);
});

// ---------------------------------------------------------------------------
// gateway helpers
// ---------------------------------------------------------------------------

test("verifyGatewayKey uses constant-time comparison", () => {
  const cfg = { apiKey: generateGatewayApiKey() };
  assert.equal(verifyGatewayKey(cfg, cfg.apiKey), true);
  assert.equal(verifyGatewayKey(cfg, `${cfg.apiKey}x`), false);
  assert.equal(verifyGatewayKey(cfg, ""), false);
  assert.equal(verifyGatewayKey({}, ""), false);
});

test("GatewayModelCatalog resolves auto and slugged model ids", async () => {
  const fakeBrowser = {
    runExclusive: async (op) => op(),
    listModels: async () => ({
      current: "GPT-5.6 Thinking",
      models: [{ name: "GPT-5.6 Thinking" }, { name: "GPT-5.6 Instant" }],
    }),
  };
  const catalog = new GatewayModelCatalog(fakeBrowser);
  assert.deepEqual(await catalog.resolve(""), { id: "chatgpt-auto", pageName: null });
  assert.deepEqual(await catalog.resolve("chatgpt-auto"), { id: "chatgpt-auto", pageName: null });
  assert.deepEqual(await catalog.resolve("chatgpt-gpt-5-6-thinking"), {
    id: "chatgpt-gpt-5-6-thinking",
    pageName: "GPT-5.6 Thinking",
  });
  assert.deepEqual(await catalog.resolve("GPT-5.6 Instant"), {
    id: "chatgpt-gpt-5-6-instant",
    pageName: "GPT-5.6 Instant",
  });
  const entries = catalog.entries().map((e) => e.id);
  assert.ok(entries.includes("chatgpt-auto"));
  assert.ok(entries.includes("chatgpt-gpt-5-6-thinking"));
});

test("TurnStream emits visible deltas and tool calls from cumulative snapshots", () => {
  const nonce = "abcd";
  const { open, close } = makeToolTags(nonce);
  const plan = {
    stopSequences: [],
    toolNonce: nonce,
    allowedToolNames: new Set(["shell"]),
  };
  const stream = new TurnStream(plan);
  const visible = [];
  const calls = [];
  stream.onVisibleText = (d) => visible.push(d);
  stream.onToolCall = (c) => calls.push(c);

  const full = `thinking... ${open}{"name":"shell","arguments":{"cmd":"ls"}}${close}`;
  stream.push("thinking");
  stream.push("thinking... ");
  stream.push(full);
  stream.push(full); // unchanged snapshot -> no extra events
  const out = stream.finish(full);

  assert.equal(out.text, "thinking... ");
  assert.equal(visible.join(""), "thinking... ");
  assert.equal(out.toolCalls.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "shell");
});

// ---------------------------------------------------------------------------
// cookie import
// ---------------------------------------------------------------------------

test("parseCookieInput parses cookie header, JSON, Netscape and cURL", () => {
  const header = parseCookieInput("a=1; __Secure-next-auth.session-token=abc%3D");
  assert.equal(header.length, 2);
  assert.equal(header[0].name, "a");
  assert.equal(header[1].value, "abc=");
  assert.ok(header.every((c) => c.domain === ".chatgpt.com"));

  const json = parseCookieInput(
    JSON.stringify([
      { name: "keep", value: "1", domain: ".chatgpt.com", secure: true },
      { name: "drop", value: "2", domain: ".example.com" },
    ]),
  );
  assert.deepEqual(json.map((c) => c.name), ["keep"]);

  const netscape = parseCookieInput(
    "# Netscape HTTP Cookie File\n.chatgpt.com\tTRUE\t/\tTRUE\t1893456000\t__Secure-x\ty\n",
  );
  assert.equal(netscape.length, 1);
  assert.equal(netscape[0].name, "__Secure-x");
  assert.equal(netscape[0].expires, 1893456000);

  const curl = parseCookieInput(
    `curl 'https://chatgpt.com/' -H 'cookie: a=1; b=2' -H 'user-agent: x'`,
  );
  assert.deepEqual(curl.map((c) => c.name), ["a", "b"]);
});

// ---------------------------------------------------------------------------
// mcp-http tokens and fail2ban
// ---------------------------------------------------------------------------

const sampleCfg = {
  pathSecret: "secretpath",
  masterKey: "cwm_master",
  signingSecret: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  revokedJtis: [],
};

test("issueMcpHttpToken / verifyMcpHttpToken roundtrip, scope and revocation", () => {
  const { token, payload } = issueMcpHttpToken(sampleCfg, { ttlMs: 60_000, scope: "readonly" });
  const verified = verifyMcpHttpToken(sampleCfg, token);
  assert.equal(verified.ok, true);
  assert.equal(verified.scope, "readonly");
  assert.equal(verified.jti, payload.jti);

  // tampered payload
  const parts = token.split(".");
  const tampered = `${parts[0]}.${Buffer.from(JSON.stringify({ ...payload, scope: "full" })).toString("base64url")}.${parts[2]}`;
  assert.equal(verifyMcpHttpToken(sampleCfg, tampered).ok, false);

  // master key is not a valid cwm1 token
  assert.equal(verifyMcpHttpToken(sampleCfg, sampleCfg.masterKey).ok, false);

  // revoke
  revokeMcpHttpToken(sampleCfg, payload.jti);
  assert.equal(verifyMcpHttpToken(sampleCfg, token).ok, false);
  sampleCfg.revokedJtis = [];

  // expired: sign a payload whose exp is in the past
  const expiredPayload = { v: 1, jti: "expired1", scope: "full", iat: 1, exp: 1 };
  const expiredB64 = Buffer.from(JSON.stringify(expiredPayload)).toString("base64url");
  const expiredSig = crypto
    .createHmac("sha256", sampleCfg.signingSecret)
    .update(`cwm1.${expiredB64}`)
    .digest("base64url");
  assert.equal(verifyMcpHttpToken(sampleCfg, `cwm1.${expiredB64}.${expiredSig}`).ok, false);
});

test("Fail2BanLimiter bans after repeated failures and clears on success", () => {
  const limiter = new Fail2BanLimiter({ maxFailures: 3, windowMs: 60_000, banMs: 30_000 });
  const t0 = 1_000_000;
  assert.equal(limiter.check("1.2.3.4", t0).banned, false);
  limiter.recordFailure("1.2.3.4", t0);
  limiter.recordFailure("1.2.3.4", t0 + 1000);
  limiter.recordSuccess("1.2.3.4");
  limiter.recordFailure("1.2.3.4", t0 + 2000);
  limiter.recordFailure("1.2.3.4", t0 + 3000);
  limiter.recordFailure("1.2.3.4", t0 + 4000);
  const state = limiter.check("1.2.3.4", t0 + 5000);
  assert.equal(state.banned, true);
  assert.ok(state.retryAfterSec > 0);
  // after ban expiry the ip is allowed again
  assert.equal(limiter.check("1.2.3.4", t0 + 100_000).banned, false);
});