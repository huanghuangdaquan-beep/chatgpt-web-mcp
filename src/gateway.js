// Local multi-protocol HTTP API gateway backed by the ChatGPT web session.
//
// Expresses the same web chat session as:
//   * OpenAI  /v1/chat/completions (stream + non-stream, tool_calls, reasoning)
//   * OpenAI  /v1/responses        (Codex CLI protocol)
//   * Anthropic /v1/messages       (Claude Code protocol)
//   * Gemini  /v1beta/models/{model}:generateContent / :streamGenerateContent
//   * GET /v1/models, /v1beta/models, /health
//
// Inspired by agx's vertex_gateway.py + model_bridge.py: messages are
// compiled into a single web prompt, client tools ride a deterministic text
// envelope (<cwm_call_NONCE>...), and streaming snapshots from the DOM are
// diffed into incremental deltas.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { ChatGPTBrowser } from "./browser.js";
import {
  DEFAULT_ANSWER_TIER,
  GATEWAY_CONFIG_FILE,
  GATEWAY_HOST,
  GATEWAY_PORT,
  GATEWAY_TIMEOUT_MS,
} from "./config.js";
import { userFacingError } from "./errors.js";
import {
  ProtocolError,
  compileAnthropicMessagesToPrompt,
  compileGeminiGenerateToPrompt,
  compileOpenAIChatToPrompt,
  compileOpenAIResponsesToPrompt,
} from "./prompt-compiler.js";
import {
  IncrementalTextTracker,
  StopSequenceFilter,
  StreamingToolCallParser,
  estimateTokens,
  slugifyModelName,
} from "./tool-protocol.js";

export const GATEWAY_SERVICE = "chatgpt-web-mcp-gateway";
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MODEL_ID = "chatgpt-auto";

// ---------------------------------------------------------------------------
// API key config file (~/.chatgpt-web-mcp/gateway-config.json, 0600)
// ---------------------------------------------------------------------------

export function generateGatewayApiKey() {
  return `cwk_${crypto.randomBytes(24).toString("hex")}`;
}

export async function ensureGatewayConfig({ rotate = false } = {}) {
  let cfg = null;
  let existed = false;
  try {
    cfg = JSON.parse(await fs.readFile(GATEWAY_CONFIG_FILE, "utf8"));
    existed = Boolean(cfg && typeof cfg === "object");
  } catch {
    cfg = null;
  }
  let changed = false;
  if (!cfg || typeof cfg !== "object") {
    cfg = {};
    changed = true;
  }
  if (!cfg.apiKey || rotate || changed) {
    cfg.apiKey = generateGatewayApiKey();
    cfg.createdAt = cfg.createdAt || new Date().toISOString();
    if (rotate) cfg.rotatedAt = new Date().toISOString();
    changed = true;
  }
  if (!cfg.port) {
    cfg.port = GATEWAY_PORT;
  }
  if (!cfg.host) {
    cfg.host = GATEWAY_HOST;
  }
  if (changed) {
    await fs.mkdir(path.dirname(GATEWAY_CONFIG_FILE), { recursive: true });
    const tmp = `${GATEWAY_CONFIG_FILE}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, GATEWAY_CONFIG_FILE);
  }
  return { cfg, created: !existed };
}

export function verifyGatewayKey(cfg, candidate) {
  const expected = Buffer.from(String(cfg?.apiKey || ""), "utf8");
  const provided = Buffer.from(String(candidate || ""), "utf8");
  if (!expected.length || expected.length !== provided.length) return false;
  return crypto.timingSafeEqual(expected, provided);
}

// ---------------------------------------------------------------------------
// Model catalog (dynamic from the page's settings menus, cached)
// ---------------------------------------------------------------------------

export class GatewayModelCatalog {
  constructor(browser, { ttlMs = 10 * 60 * 1000 } = {}) {
    this.browser = browser;
    this.ttlMs = ttlMs;
    this.models = [];
    this.current = "";
    this.loadedAt = 0;
    this.lastError = null;
    this.loading = null;
  }

  async ensure(force = false) {
    if (!force && this.loadedAt && Date.now() - this.loadedAt < this.ttlMs) return;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      try {
        const result = await this.browser.runExclusive(() => this.browser.listModels(), {
          name: "gateway-models",
        });
        const names = Array.isArray(result?.models)
          ? result.models
              .map((item) => (typeof item === "string" ? item : item?.name))
              .filter((name) => typeof name === "string" && name.trim())
          : [];
        this.models = names;
        this.current = result?.current || "";
        this.lastError = null;
      } catch (error) {
        this.lastError = userFacingError(error).error || String(error);
        // retry soon but avoid hammering a logged-out browser
        this.loadedAt = Date.now() - this.ttlMs + 30_000;
      } finally {
        this.loading = null;
        if (!this.lastError) this.loadedAt = Date.now();
      }
    })();
    return this.loading;
  }

  entries() {
    const list = [
      {
        id: DEFAULT_MODEL_ID,
        name: "Auto (current page settings)",
        current: true,
        object: "model",
      },
    ];
    const seen = new Set([DEFAULT_MODEL_ID]);
    for (const name of this.models) {
      const slug = slugifyModelName(name) || crypto.createHash("sha1").update(name).digest("hex").slice(0, 8);
      const id = `chatgpt-${slug}`;
      if (seen.has(id)) continue;
      seen.add(id);
      list.push({ id, name, current: name === this.current, object: "model" });
    }
    return list;
  }

  async resolve(rawModel) {
    const requested = String(rawModel || "").trim();
    if (
      !requested ||
      /^(auto|default|chatgpt-auto|gpt-auto|chatgpt\/auto)$/i.test(requested)
    ) {
      return { id: DEFAULT_MODEL_ID, pageName: null };
    }
    let candidate = requested.replace(/^models\//i, "");
    candidate = candidate.replace(/^(chatgpt-web|chatgpt_web|chatgpt|openai)\//i, "").trim();
    if (/^auto$/i.test(candidate)) return { id: DEFAULT_MODEL_ID, pageName: null };

    await this.ensure();
    const norm = candidate.toLowerCase();
    for (const name of this.models) {
      const slug = slugifyModelName(name);
      if (
        name.toLowerCase() === norm ||
        slug === norm ||
        `chatgpt-${slug}` === norm
      ) {
        return { id: `chatgpt-${slug}`, pageName: name };
      }
    }
    // Unknown to the catalog; let selectModel fuzzy-match the display name.
    return {
      id: `chatgpt-${slugifyModelName(candidate) || "custom"}`,
      pageName: candidate,
    };
  }
}

// ---------------------------------------------------------------------------
// Turn stream: cumulative DOM snapshot -> incremental text + tool calls
// ---------------------------------------------------------------------------

export class TurnStream {
  constructor(plan) {
    this.plan = plan;
    this.tracker = new IncrementalTextTracker();
    this.stopFilter = new StopSequenceFilter(plan.stopSequences || []);
    this.toolParser = new StreamingToolCallParser(plan.toolNonce || "", plan.allowedToolNames || null);
    this.visibleText = "";
    this.toolCalls = [];
    this.onTextDelta = null;
    this.onToolCall = null;
    this.onVisibleText = null;
  }

  _consume(text) {
    if (!text) return;
    let parsed;
    try {
      parsed = this.toolParser.feed(text);
    } catch {
      parsed = { visible: text, calls: [] };
    }
    if (parsed.visible) {
      this.visibleText += parsed.visible;
      this.onVisibleText?.(parsed.visible);
    }
    for (const call of parsed.calls || []) {
      this.toolCalls.push(call);
      this.onToolCall?.(call);
    }
  }

  push(snapshot) {
    let delta;
    try {
      delta = this.tracker.next(snapshot);
    } catch {
      delta = "";
    }
    if (!delta) return;
    const filtered = this.stopFilter.push(delta);
    if (filtered) this._consume(filtered);
  }

  finish(finalSnapshot) {
    if (finalSnapshot) this.push(finalSnapshot);
    const rest = this.stopFilter.flush();
    if (rest) this._consume(rest);
    let tail;
    try {
      tail = this.toolParser.flush();
    } catch {
      tail = { visible: "", calls: [] };
    }
    if (tail.visible) {
      this.visibleText += tail.visible;
      this.onVisibleText?.(tail.visible);
    }
    for (const call of tail.calls || []) {
      this.toolCalls.push(call);
      this.onToolCall?.(call);
    }
    return {
      text: this.visibleText,
      toolCalls: this.toolCalls,
      stopped: this.stopFilter.stopped,
      matchedStop: this.stopFilter.matchedSequence || null,
    };
  }
}

async function writeMediaTempFiles(plan) {
  const media = Array.isArray(plan.media) ? plan.media : [];
  if (!media.length) return { files: [], cleanup: async () => {} };
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "chatgpt-web-mcp-gw-"));
  const files = [];
  try {
    for (const item of media) {
      const filename = String(item.filename || "attachment.bin").replace(/[\\/:*?"<>|]/g, "_");
      const target = path.join(dir, filename);
      await fs.writeFile(target, item.data, { mode: 0o600 });
      files.push(target);
    }
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    files,
    cleanup: async () => {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// ---------------------------------------------------------------------------
// Runtime: executes one compiled plan through the ChatGPT browser session
// ---------------------------------------------------------------------------

export class GatewayRuntime {
  constructor({ browser = null, timeoutMs = GATEWAY_TIMEOUT_MS, catalog = null } = {}) {
    this.browser = browser || new ChatGPTBrowser();
    this.timeoutMs = timeoutMs && timeoutMs > 0 ? timeoutMs : null;
    this.catalog = catalog || new GatewayModelCatalog(this.browser);
  }

  /**
   * @param {object} plan  output of a prompt compiler
   * @param {{pageModelName?: string|null, onVisibleText?: Function, onToolCall?: Function, signal?: AbortSignal}} hooks
   */
  async runTurn(plan, { pageModelName = null, onVisibleText = null, onToolCall = null, signal = null } = {}) {
    const stream = new TurnStream(plan);
    stream.onVisibleText = onVisibleText;
    stream.onToolCall = onToolCall;
    const { files, cleanup } = await writeMediaTempFiles(plan);
    const startedAt = Date.now();
    try {
      const turn = await this.browser.runExclusive(
        async () => {
          const newConversation = await this.browser.newChat({ temporary: false }, { includeStatus: false });
          const warnings = [];
          let tierSelected = null;
          // Pick the explicit model first: on merged pickers selecting a model
          // switches the effort slider to that model's own ladder (which
          // contains 极高), whereas the implicit 默认 ladder uses
          // per-model labels (即时/中/高/轻度/中).
          if (pageModelName) {
            try {
              await this.browser.selectModel(pageModelName);
            } catch (error) {
              warnings.push(`model: ${userFacingError(error).error}`);
            }
          }
          try {
            const tier = await this.browser.selectExtremeTier(DEFAULT_ANSWER_TIER);
            tierSelected = tier?.selected || DEFAULT_ANSWER_TIER;
            if (tier?.resolvedBy && tier.resolvedBy !== "label") {
              warnings.push(`tier: no exact "${DEFAULT_ANSWER_TIER}" stop, picked ${tier.selected} (${tier.resolvedBy})`);
            }
          } catch (error) {
            warnings.push(`tier: ${userFacingError(error).error}`);
          }
          const refreshResult = await this.browser.refreshBeforeSend({ reason: "gateway-turn" });
          if (files.length) await this.browser.uploadFiles(files);
          await this.browser.writePrompt(plan.prompt);
          const result = await this.browser.submitPrompt({
            wait: true,
            timeoutMs: this.timeoutMs,
            refresh: false,
            onText: (snapshot) => stream.push(snapshot),
          });
          return {
            result,
            newChatRefresh: newConversation?.newChatRefresh || null,
            tier: tierSelected,
            warnings,
            pageRefreshedBeforeSend: refreshResult?.refreshed ?? false,
          };
        },
        { signal, name: "gateway-turn" },
      );
      const final = stream.finish(turn.result?.response || "");
      return {
        text: final.text,
        toolCalls: final.toolCalls,
        stopped: final.stopped,
        matchedStop: final.matchedStop,
        conversationId: turn.result?.conversationId || null,
        url: turn.result?.url || null,
        answerTier: turn.tier,
        warnings: turn.warnings,
        pageRefreshedBeforeSend: turn.pageRefreshedBeforeSend,
        elapsedMs: Date.now() - startedAt,
      };
    } finally {
      await cleanup();
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, x-api-key, x-goog-api-key, anthropic-version, anthropic-beta, openai-beta, x-stainless-os, x-stainless-lang, x-stainless-package-version, x-stainless-runtime, x-stainless-runtime-version, x-stainless-arch",
};

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    ...CORS_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
  });
  res.end(body);
}

function sendEmpty(res, status) {
  if (res.writableEnded) return;
  res.writeHead(status, { ...CORS_HEADERS, "Content-Length": 0 });
  res.end();
}

function beginSse(res, extra = {}) {
  res.writeHead(200, {
    ...CORS_HEADERS,
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
    ...extra,
  });
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new ProtocolError("generic", 413, "invalid_request_error", "Request body too large."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ProtocolError("generic", 400, "invalid_request_error", "Request body is not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProtocolError("generic", 400, "invalid_request_error", "Request body must be a JSON object.");
  }
  return parsed;
}

function extractGatewayToken(req, url) {
  const auth = String(req.headers.authorization || "");
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  if (req.headers["x-api-key"]) return String(req.headers["x-api-key"]).trim();
  if (req.headers["x-goog-api-key"]) return String(req.headers["x-goog-api-key"]).trim();
  const queryKey = url.searchParams.get("key") || url.searchParams.get("api_key");
  if (queryKey) return queryKey.trim();
  return "";
}

function errorStatusFor(error) {
  if (error instanceof ProtocolError) return error.status || 400;
  const message = String(error?.message || error || "");
  if (/频繁|rate.?limit|限制.*(对话|生成)|too many/i.test(message)) return 429;
  if (/超时|timeout|timed out/i.test(message)) return 504;
  if (/未登录|登录|logged.?in|sign.?in/i.test(message)) return 503;
  return 502;
}

function openaiError(error) {
  const status = errorStatusFor(error);
  const type =
    status === 429
      ? "rate_limit_error"
      : status === 400
        ? "invalid_request_error"
        : status >= 500
          ? "server_error"
          : "invalid_request_error";
  return { status, body: { error: { message: String(error?.message || error), type, param: null, code: null } } };
}

function anthropicError(error) {
  const status = errorStatusFor(error);
  const type =
    status === 429
      ? "rate_limit_error"
      : status === 400
        ? "invalid_request_error"
        : status === 413
          ? "request_too_large"
          : "api_error";
  return { status, body: { type: "error", error: { type, message: String(error?.message || error) } } };
}

function geminiError(error) {
  const status = errorStatusFor(error);
  const st =
    status === 429
      ? "RESOURCE_EXHAUSTED"
      : status === 400
        ? "INVALID_ARGUMENT"
        : status === 413
          ? "INVALID_ARGUMENT"
          : status === 504
            ? "DEADLINE_EXCEEDED"
            : status === 429
              ? "RESOURCE_EXHAUSTED"
              : "INTERNAL";
  return { status, body: { error: { code: status, message: String(error?.message || error), status: st } } };
}

function usageFromPlan(plan, text, toolCalls) {
  const promptTokens = plan.promptTokens || estimateTokens(plan.prompt) || 1;
  const toolTokens = (toolCalls || []).reduce(
    (sum, call) => sum + estimateTokens(call.name) + estimateTokens(call.argumentsJson),
    0,
  );
  const completionTokens = Math.max(1, estimateTokens(text) + toolTokens);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
}

// ---------------------------------------------------------------------------
// OpenAI /v1/chat/completions
// ---------------------------------------------------------------------------

async function handleOpenAIChatCompletions(ctx, body, req, res) {
  const plan = await compileOpenAIChatToPrompt(body, { protocol: "openai" });
  const modelInfo = await ctx.catalog.resolve(plan.model);
  const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  if (!plan.stream) {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
    });
    const toolCalls = turn.toolCalls.map((tc) => ({
      id: tc.id,
      type: "function",
      function: { name: tc.name, arguments: tc.argumentsJson },
    }));
    const usage = usageFromPlan(plan, turn.text, turn.toolCalls);
    const message = { role: "assistant", content: toolCalls.length && !turn.text ? null : turn.text };
    if (toolCalls.length) message.tool_calls = toolCalls;
    return sendJson(res, 200, {
      id: completionId,
      object: "chat.completion",
      created,
      model: modelInfo.id,
      choices: [
        {
          index: 0,
          message,
          finish_reason: toolCalls.length ? "tool_calls" : "stop",
        },
      ],
      usage: {
        ...usage,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
      system_fingerprint: "cwm_gateway",
    });
  }

  beginSse(res);
  let finished = false;
  let streamedToolCalls = 0;
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });
  const writeChunk = (payload) => {
    if (clientGone || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  const chunk = (delta, finishReason = null, extra = {}) => ({
    id: completionId,
    object: "chat.completion.chunk",
    created,
    model: modelInfo.id,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    system_fingerprint: "cwm_gateway",
    ...extra,
  });

  writeChunk(chunk({ role: "assistant", content: "" }));
  try {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
      onVisibleText: (delta) => writeChunk(chunk({ content: delta })),
      onToolCall: (tc) => {
        const index = streamedToolCalls;
        streamedToolCalls += 1;
        writeChunk(
          chunk({
            tool_calls: [
              {
                index,
                id: tc.id,
                type: "function",
                function: { name: tc.name, arguments: tc.argumentsJson },
              },
            ],
          }),
        );
      },
    });
    finished = true;
    writeChunk(chunk({}, turn.toolCalls.length ? "tool_calls" : "stop"));
    if (plan.includeUsage) {
      const usage = usageFromPlan(plan, turn.text, turn.toolCalls);
      writeChunk({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: modelInfo.id,
        choices: [],
        usage: { ...usage, completion_tokens_details: { reasoning_tokens: 0 } },
        system_fingerprint: "cwm_gateway",
      });
    }
    if (!clientGone && !res.writableEnded) res.write("data: [DONE]\n\n");
    if (!clientGone && !res.writableEnded) res.end();
  } catch (error) {
    if (!finished && !clientGone && !res.writableEnded) {
      const mapped = openaiError(error);
      writeChunk({
        id: completionId,
        object: "chat.completion.chunk",
        created,
        model: modelInfo.id,
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: "stop",
          },
        ],
        error: mapped.body.error,
      });
      res.write("data: [DONE]\n\n");
      res.end();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// OpenAI /v1/responses (Codex CLI)
// ---------------------------------------------------------------------------

function responsesUsage(plan, text, toolCalls) {
  const u = usageFromPlan(plan, text, toolCalls);
  return {
    input_tokens: u.prompt_tokens,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: u.completion_tokens,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: u.total_tokens,
  };
}

function buildResponsesOutputItems(respId, text, toolCalls, status = "completed") {
  const items = [];
  if (text || !toolCalls.length) {
    items.push({
      id: `msg_${respId.slice(5, 29)}`,
      type: "message",
      status,
      role: "assistant",
      content: text ? [{ type: "output_text", text, annotations: [] }] : [],
    });
  }
  for (const tc of toolCalls) {
    items.push({
      id: `fc_${crypto.randomBytes(12).toString("hex")}`,
      type: "function_call",
      status,
      call_id: tc.id,
      name: tc.name,
      arguments: tc.argumentsJson,
    });
  }
  return items;
}

async function handleOpenAIResponses(ctx, body, req, res) {
  const plan = await compileOpenAIResponsesToPrompt(body);
  const modelInfo = await ctx.catalog.resolve(plan.model);
  const respId = `resp_${crypto.randomBytes(16).toString("hex")}`;
  const createdAt = Math.floor(Date.now() / 1000);
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  if (!plan.stream) {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
    });
    const output = buildResponsesOutputItems(respId, turn.text, turn.toolCalls);
    return sendJson(res, 200, {
      id: respId,
      object: "response",
      created_at: createdAt,
      status: "completed",
      model: modelInfo.id,
      output,
      output_text: turn.text,
      usage: responsesUsage(plan, turn.text, turn.toolCalls),
    });
  }

  beginSse(res);
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });
  const sendEvent = (name, payload) => {
    if (clientGone || res.writableEnded) return;
    res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  const baseResponse = () => ({
    id: respId,
    object: "response",
    created_at: createdAt,
    status: "in_progress",
    model: modelInfo.id,
    output: [],
    output_text: "",
  });

  sendEvent("response.created", { response: baseResponse() });
  sendEvent("response.in_progress", { response: baseResponse() });

  const msgItemId = `msg_${respId.slice(5, 29)}`;
  let msgAdded = false;
  let textSoFar = "";
  let outputIndex = 0;

  const ensureMessageItem = () => {
    if (msgAdded) return;
    msgAdded = true;
    sendEvent("response.output_item.added", {
      output_index: outputIndex,
      item: { id: msgItemId, type: "message", status: "in_progress", role: "assistant", content: [] },
    });
    sendEvent("response.content_part.added", {
      item_id: msgItemId,
      output_index: outputIndex,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    });
  };

  const sentToolCalls = [];
  try {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
      onVisibleText: (delta) => {
        ensureMessageItem();
        textSoFar += delta;
        sendEvent("response.output_text.delta", {
          item_id: msgItemId,
          output_index: outputIndex,
          content_index: 0,
          delta,
        });
      },
      onToolCall: (tc) => {
        sentToolCalls.push(tc);
      },
    });

    // Emit tool calls after the text stream completes.
    let msgFinalItem = null;
    if (msgAdded || !turn.toolCalls.length) {
      ensureMessageItem();
      sendEvent("response.output_text.done", {
        item_id: msgItemId,
        output_index: outputIndex,
        content_index: 0,
        text: turn.text,
      });
      sendEvent("response.content_part.done", {
        item_id: msgItemId,
        output_index: outputIndex,
        content_index: 0,
        part: { type: "output_text", text: turn.text, annotations: [] },
      });
      msgFinalItem = {
        id: msgItemId,
        type: "message",
        status: "completed",
        role: "assistant",
        content: turn.text ? [{ type: "output_text", text: turn.text, annotations: [] }] : [],
      };
      sendEvent("response.output_item.done", { output_index: outputIndex, item: msgFinalItem });
      outputIndex += 1;
    }

    const output = [];
    if (msgFinalItem) output.push(msgFinalItem);
    for (const tc of turn.toolCalls) {
      const fcId = `fc_${crypto.randomBytes(12).toString("hex")}`;
      const addedItem = {
        id: fcId,
        type: "function_call",
        status: "in_progress",
        call_id: tc.id,
        name: tc.name,
        arguments: "",
      };
      sendEvent("response.output_item.added", { output_index: outputIndex, item: addedItem });
      sendEvent("response.function_call_arguments.delta", {
        item_id: fcId,
        output_index: outputIndex,
        delta: tc.argumentsJson,
      });
      sendEvent("response.function_call_arguments.done", {
        item_id: fcId,
        output_index: outputIndex,
        arguments: tc.argumentsJson,
      });
      const doneItem = { ...addedItem, status: "completed", arguments: tc.argumentsJson };
      sendEvent("response.output_item.done", { output_index: outputIndex, item: doneItem });
      output.push(doneItem);
      outputIndex += 1;
    }

    const finalResponse = {
      id: respId,
      object: "response",
      created_at: createdAt,
      status: "completed",
      model: modelInfo.id,
      output,
      output_text: turn.text,
      usage: responsesUsage(plan, turn.text, turn.toolCalls),
    };
    sendEvent("response.completed", { response: finalResponse });
    if (!clientGone && !res.writableEnded) res.end();
  } catch (error) {
    if (!clientGone && !res.writableEnded) {
      sendEvent("response.failed", {
        response: {
          ...baseResponse(),
          status: "failed",
          error: { code: "server_error", message: String(error?.message || error) },
        },
      });
      res.end();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Anthropic /v1/messages
// ---------------------------------------------------------------------------

async function handleAnthropicMessages(ctx, body, req, res) {
  const plan = await compileAnthropicMessagesToPrompt(body);
  const modelInfo = await ctx.catalog.resolve(plan.model);
  const msgId = `msg_${crypto.randomBytes(12).toString("hex")}`;
  const inputTokens = plan.promptTokens || 1;
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  if (!plan.stream) {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
    });
    const content = [];
    if (turn.text || !turn.toolCalls.length) content.push({ type: "text", text: turn.text });
    for (const tc of turn.toolCalls) {
      content.push({ type: "tool_use", id: tc.anthropicId, name: tc.name, input: tc.arguments });
    }
    const outTokens = Math.max(
      1,
      estimateTokens(turn.text) +
        turn.toolCalls.reduce((sum, tc) => sum + estimateTokens(tc.argumentsJson), 0),
    );
    return sendJson(res, 200, {
      id: msgId,
      type: "message",
      role: "assistant",
      model: modelInfo.id,
      content,
      stop_reason: turn.toolCalls.length ? "tool_use" : turn.stopped ? "stop_sequence" : "end_turn",
      stop_sequence: turn.toolCalls.length ? null : turn.matchedStop,
      usage: { input_tokens: inputTokens, output_tokens: outTokens },
    });
  }

  beginSse(res);
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });
  const sendEvent = (event, payload) => {
    if (clientGone || res.writableEnded) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  sendEvent("message_start", {
    type: "message_start",
    message: {
      id: msgId,
      type: "message",
      role: "assistant",
      model: modelInfo.id,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: 1 },
    },
  });
  sendEvent("ping", { type: "ping" });

  let nextBlockIndex = 0;
  let activeBlockType = null;
  let activeBlockIndex = -1;
  let textSoFar = "";
  let outTokensEstimate = 0;

  const closeActiveBlock = () => {
    if (activeBlockType === null) return;
    sendEvent("content_block_stop", { type: "content_block_stop", index: activeBlockIndex });
    activeBlockType = null;
    activeBlockIndex = -1;
  };
  const emitTextDelta = (delta) => {
    if (!delta) return;
    textSoFar += delta;
    outTokensEstimate += estimateTokens(delta);
    if (activeBlockType !== "text") {
      closeActiveBlock();
      activeBlockIndex = nextBlockIndex;
      nextBlockIndex += 1;
      activeBlockType = "text";
      sendEvent("content_block_start", {
        type: "content_block_start",
        index: activeBlockIndex,
        content_block: { type: "text", text: "" },
      });
    }
    sendEvent("content_block_delta", {
      type: "content_block_delta",
      index: activeBlockIndex,
      delta: { type: "text_delta", text: delta },
    });
  };

  try {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
      onVisibleText: emitTextDelta,
    });
    for (const tc of turn.toolCalls) {
      closeActiveBlock();
      const blockIdx = nextBlockIndex;
      nextBlockIndex += 1;
      sendEvent("content_block_start", {
        type: "content_block_start",
        index: blockIdx,
        content_block: { type: "tool_use", id: tc.anthropicId, name: tc.name, input: {} },
      });
      sendEvent("content_block_delta", {
        type: "content_block_delta",
        index: blockIdx,
        delta: { type: "input_json_delta", partial_json: tc.argumentsJson },
      });
      sendEvent("content_block_stop", { type: "content_block_stop", index: blockIdx });
      outTokensEstimate += estimateTokens(tc.argumentsJson);
    }
    closeActiveBlock();
    sendEvent("message_delta", {
      type: "message_delta",
      delta: {
        stop_reason: turn.toolCalls.length ? "tool_use" : turn.stopped ? "stop_sequence" : "end_turn",
        stop_sequence: turn.toolCalls.length ? null : turn.matchedStop,
      },
      usage: { output_tokens: Math.max(1, outTokensEstimate) },
    });
    sendEvent("message_stop", { type: "message_stop" });
    if (!clientGone && !res.writableEnded) res.end();
  } catch (error) {
    if (!clientGone && !res.writableEnded) {
      sendEvent("error", {
        type: "error",
        error: { type: "api_error", message: String(error?.message || error) },
      });
      res.end();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Gemini /v1beta/models/{model}:generateContent
// ---------------------------------------------------------------------------

function geminiPartsForToolCalls(toolCalls) {
  return toolCalls.map((tc) => ({ functionCall: { name: tc.name, args: tc.arguments } }));
}

async function handleGeminiGenerate(ctx, modelFromPath, body, streamFromPath, url, req, res) {
  const plan = await compileGeminiGenerateToPrompt(body);
  if (modelFromPath) plan.model = modelFromPath;
  const modelInfo = await ctx.catalog.resolve(plan.model);
  const promptTokens = plan.promptTokens || 1;
  const altSse = url.searchParams.get("alt") === "sse";
  const wantSse = streamFromPath && altSse;
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) controller.abort();
  });

  const buildPayload = (text, toolCalls, finishReason, outTokens, includeText = true) => {
    const parts = [];
    if (includeText && (text || !toolCalls.length)) parts.push({ text });
    parts.push(...geminiPartsForToolCalls(toolCalls));
    return {
      candidates: [
        {
          content: { role: "model", parts },
          finishReason: finishReason || "STOP",
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: promptTokens,
        candidatesTokenCount: Math.max(1, outTokens),
        totalTokenCount: promptTokens + Math.max(1, outTokens),
      },
      modelVersion: modelInfo.id,
    };
  };

  if (!wantSse) {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
    });
    const outTokens = estimateTokens(turn.text);
    const payload = buildPayload(turn.text, turn.toolCalls, "STOP", outTokens);
    if (streamFromPath) {
      // :streamGenerateContent without alt=sse -> JSON array of one chunk
      return sendJson(res, 200, [payload]);
    }
    return sendJson(res, 200, payload);
  }

  beginSse(res);
  let clientGone = false;
  res.on("close", () => {
    clientGone = true;
  });
  const writeChunk = (payload) => {
    if (clientGone || res.writableEnded) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  try {
    const turn = await ctx.runtime.runTurn(plan, {
      pageModelName: modelInfo.pageName,
      signal: controller.signal,
      onVisibleText: (delta) => {
        writeChunk({
          candidates: [{ content: { role: "model", parts: [{ text: delta }] }, index: 0 }],
          modelVersion: modelInfo.id,
        });
      },
    });
    writeChunk(buildPayload("", turn.toolCalls, "STOP", estimateTokens(turn.text), false));
    if (!clientGone && !res.writableEnded) res.end();
  } catch (error) {
    if (!clientGone && !res.writableEnded) {
      writeChunk({
        error: { code: 500, message: String(error?.message || error), status: "INTERNAL" },
      });
      res.end();
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Server factory
// ---------------------------------------------------------------------------

/**
 * @param {{browser?: ChatGPTBrowser, host?: string, port?: number, cfg?: object,
 *          noAuth?: boolean, logger?: Function}} options
 */
export function createGatewayServer({
  browser = null,
  host = GATEWAY_HOST,
  port = GATEWAY_PORT,
  cfg = null,
  noAuth = false,
  logger = () => {},
} = {}) {
  const runtime = new GatewayRuntime({ browser: browser || new ChatGPTBrowser() });
  const catalog = runtime.catalog;
  const ctx = { runtime, catalog, cfg, noAuth };

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    let url;
    try {
      url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    } catch {
      return sendEmpty(res, 400);
    }
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const logLine = () => {
      logger(
        `[gateway] ${req.method} ${pathname} -> ${res.statusCode} (${Date.now() - startedAt}ms)`,
      );
    };
    res.on("finish", logLine);

    if (req.method === "OPTIONS") return sendEmpty(res, 204);

    try {
      if (pathname === "/health" || pathname === "/v1/health") {
        const deep = url.searchParams.get("deep") === "1";
        const payload = {
          ok: true,
          service: GATEWAY_SERVICE,
          version: "1.0.0",
          auth: noAuth || !cfg?.apiKey ? "open" : "required",
        };
        // The default health probe must stay instant (no browser I/O) so
        // daemon startup and process supervisors never block.  `?deep=1`
        // adds a live browser snapshot for diagnostics.
        if (deep) payload.browser = await browserStatusSafe(ctx.runtime.browser);
        return sendJson(res, 200, payload);
      }

      // ---- auth (everything under /v1* and /v1beta*)
      if (!noAuth && cfg?.apiKey) {
        const token = extractGatewayToken(req, url);
        if (!verifyGatewayKey(cfg, token)) {
          const isAnthropic = pathname.startsWith("/v1/messages");
          const isGemini = pathname.startsWith("/v1beta");
          if (isAnthropic) {
            return sendJson(res, 401, {
              type: "error",
              error: { type: "authentication_error", message: "invalid x-api-key" },
            });
          }
          if (isGemini) {
            return sendJson(res, 403, {
              error: { code: 403, message: "API key not valid.", status: "PERMISSION_DENIED" },
            });
          }
          return sendJson(res, 401, {
            error: {
              message: "Incorrect API key provided.",
              type: "invalid_request_error",
              code: "invalid_api_key",
            },
          });
        }
      }

      if (pathname === "/v1/models" && req.method === "GET") {
        await catalog.ensure();
        return sendJson(res, 200, {
          object: "list",
          data: catalog.entries().map((item) => ({
            id: item.id,
            object: "model",
            created: 0,
            owned_by: "chatgpt-web-mcp",
            display_name: item.name,
          })),
        });
      }

      if (pathname === "/v1beta/models" && req.method === "GET") {
        await catalog.ensure();
        return sendJson(res, 200, {
          models: catalog.entries().map((item) => ({
            name: `models/${item.id}`,
            displayName: item.name,
            supportedGenerationMethods: ["generateContent", "streamGenerateContent"],
          })),
        });
      }

      if (pathname === "/v1/chat/completions" && req.method === "POST") {
        const body = await readJsonBody(req);
        return await handleOpenAIChatCompletions(ctx, body, req, res);
      }

      if (pathname === "/v1/responses" && req.method === "POST") {
        const body = await readJsonBody(req);
        return await handleOpenAIResponses(ctx, body, req, res);
      }

      if (pathname === "/v1/messages" && req.method === "POST") {
        const body = await readJsonBody(req);
        return await handleAnthropicMessages(ctx, body, req, res);
      }

      if (pathname === "/v1/messages/count_tokens" && req.method === "POST") {
        const body = await readJsonBody(req);
        const plan = await compileAnthropicMessagesToPrompt({ ...body, max_tokens: body.max_tokens || 1 });
        return sendJson(res, 200, { input_tokens: plan.promptTokens || estimateTokens(plan.prompt) });
      }

      const geminiMatch = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent)$/.exec(pathname);
      if (geminiMatch && req.method === "POST") {
        const body = await readJsonBody(req);
        return await handleGeminiGenerate(
          ctx,
          decodeURIComponent(geminiMatch[1]),
          body,
          geminiMatch[2] === "streamGenerateContent",
          url,
          req,
          res,
        );
      }

      return sendJson(res, 404, {
        error: {
          message: `Unknown route: ${req.method} ${pathname}`,
          type: "invalid_request_error",
          code: "not_found",
        },
      });
    } catch (error) {
      const isAnthropic = pathname.startsWith("/v1/messages");
      const isGemini = pathname.startsWith("/v1beta");
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
        return;
      }
      if (isAnthropic) {
        const mapped = anthropicError(error);
        return sendJson(res, mapped.status, mapped.body);
      }
      if (isGemini) {
        const mapped = geminiError(error);
        return sendJson(res, mapped.status, mapped.body);
      }
      const mapped = openaiError(error);
      return sendJson(res, mapped.status, mapped.body);
    }
  });

  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 130_000;
  server.requestTimeout = 0;

  return {
    server,
    runtime,
    catalog,
    host,
    port,
    url: `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${server.address()?.port ?? port}`,
  };
}

async function browserStatusSafe(browser) {
  try {
    const status = await browser.status({ includeSettings: false });
    return {
      running: Boolean(status?.browserRunning),
      signedIn: Boolean(status?.signedIn),
      url: status?.url || null,
    };
  } catch (error) {
    return { running: false, signedIn: false, error: userFacingError(error).error };
  }
}

/** Start listening; resolves once the socket is bound. */
export function listenGateway(gateway) {
  return new Promise((resolve, reject) => {
    gateway.server.once("error", reject);
    gateway.server.listen(gateway.port, gateway.host, () => {
      gateway.server.removeListener("error", reject);
      const address = gateway.server.address();
      gateway.url = `http://${gateway.host === "0.0.0.0" ? "127.0.0.1" : gateway.host}:${address.port}`;
      resolve(gateway);
    });
  });
}