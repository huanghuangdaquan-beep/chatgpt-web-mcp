// Prompt compilers: OpenAI Chat Completions / OpenAI Responses / Anthropic
// Messages / Gemini generateContent -> one flattened ChatGPT-web prompt.
//
// Ported and adapted from agx (src/model_bridge.py & src/vertex_gateway.py).

import {
  buildToolProtocolDirective,
  newToolCallNonce,
  normalizeAnthropicTools,
  normalizeGeminiTools,
  normalizeOpenAITools,
  estimateTokens,
} from "./tool-protocol.js";

export const TOKENS_PER_MEDIA_ATTACHMENT = 258;
const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_REMOTE_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_TEXT_FILE_CHARS = 512 * 1024;

export class ProtocolError extends Error {
  constructor(protocol, status, type, message) {
    super(message);
    this.name = "ProtocolError";
    this.protocol = protocol;
    this.status = status;
    this.type = type || "invalid_request_error";
  }
}

function extFromMime(mime) {
  const map = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
    "image/avif": ".avif",
    "application/pdf": ".pdf",
  };
  return map[String(mime || "").toLowerCase()] || ".bin";
}

function sanitizeFilename(name, fallback) {
  const base = String(name || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .slice(0, 120);
  return base || fallback;
}

function decodeDataUri(uri) {
  const match = /^data:([^,]*?),(.*)$/s.exec(String(uri || ""));
  if (!match) return null;
  const header = match[1] || "";
  const payload = match[2] || "";
  const parts = header.split(";").map((p) => p.trim());
  const mime = parts[0] && parts[0].includes("/") ? parts[0].toLowerCase() : "application/octet-stream";
  const isBase64 = parts.slice(1).some((p) => p.toLowerCase() === "base64");
  const data = isBase64
    ? Buffer.from(payload.replace(/\s+/g, ""), "base64")
    : Buffer.from(decodeURIComponent(payload), "utf8");
  return { mime, data };
}

async function fetchRemoteMedia(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("invalid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("only http(s) URLs are supported for remote media");
  }
  if (/^(localhost|127\.|0\.0\.0\.0|\[::1\]|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(parsed.hostname)) {
    throw new Error("private/loopback media URLs are refused");
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get("content-length") || 0);
    if (len > MAX_REMOTE_MEDIA_BYTES) throw new Error("remote media exceeds 20MB limit");
    const arrayBuffer = await res.arrayBuffer();
    if (arrayBuffer.byteLength > MAX_REMOTE_MEDIA_BYTES) throw new Error("remote media exceeds 20MB limit");
    const mime = (res.headers.get("content-type") || "application/octet-stream").split(";")[0].trim().toLowerCase();
    return { mime, data: Buffer.from(arrayBuffer) };
  } finally {
    clearTimeout(timer);
  }
}

function mediaExtension(filename, mime) {
  const dot = String(filename || "").lastIndexOf(".");
  if (dot > 0) return String(filename).slice(dot).toLowerCase();
  return extFromMime(mime);
}

async function resolveMediaItem({ source, mimeHint, filenameHint, index, protocol }) {
  let media = null;
  try {
    if (typeof source === "string" && source.startsWith("data:")) {
      media = decodeDataUri(source);
    } else if (typeof source === "string" && /^https?:\/\//i.test(source)) {
      media = await fetchRemoteMedia(source);
    } else if (typeof source === "string" && source.length > 64) {
      // bare base64 payload
      media = { mime: mimeHint || "image/png", data: Buffer.from(source, "base64") };
    }
  } catch (error) {
    throw new ProtocolError(
      protocol,
      400,
      "invalid_request_error",
      `Unable to load media attachment: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!media) {
    throw new ProtocolError(
      protocol,
      400,
      "invalid_request_error",
      "Media block is missing a valid data URI or https URL.",
    );
  }
  if (media.data.length > MAX_INLINE_MEDIA_BYTES) {
    throw new ProtocolError(protocol, 413, "invalid_request_error", "Inline media exceeds 20MB limit.");
  }
  let mime = String(mimeHint || media.mime || "application/octet-stream").toLowerCase();
  if (!mime.includes("/")) mime = media.mime;
  const baseName = filenameHint || `attachment_${index}`;
  const filename = baseName.includes(".") ? baseName : `${baseName}${extFromMime(mime)}`;
  return { filename: sanitizeFilename(filename, `attachment_${index}${extFromMime(mime)}`), mimeType: mime, data: media.data };
}

async function handleOpenAIImage(item, mediaOut, protocol, labelPrefix = "image") {
  let urlVal = "";
  let mimeHint = String(item.mime_type || item.media_type || "").toLowerCase();
  let fnameHint = String(item.filename || item.name || "").trim();
  const rawImg = item.image_url;
  if (rawImg && typeof rawImg === "object") {
    urlVal = String(rawImg.url || rawImg.image_url || rawImg.data || "").trim();
  } else if (typeof rawImg === "string") {
    urlVal = rawImg.trim();
  }
  if (!urlVal) {
    for (const key of ["url", "file_url", "image", "data", "file_data"]) {
      const cand = item[key];
      if (typeof cand === "string" && cand.trim()) {
        urlVal = cand.trim();
        break;
      }
      if (cand && typeof cand === "object" && (cand.url || cand.data)) {
        urlVal = String(cand.url || cand.data).trim();
        break;
      }
    }
  }
  if (!urlVal && item.file_id) {
    throw new ProtocolError(protocol, 400, "invalid_request_error",
      "file_id image references cannot be fetched; send a data:image/...;base64,... URI or https:// URL.");
  }
  if (!urlVal) {
    throw new ProtocolError(protocol, 400, "invalid_request_error", "Image block is missing a valid URL or data URI.");
  }
  const index = mediaOut.length + 1;
  const media = await resolveMediaItem({
    source: urlVal,
    mimeHint,
    filenameHint: fnameHint || `${labelPrefix}_${index}`,
    index,
    protocol,
  });
  mediaOut.push(media);
  return `[Attached Image #${index}: ${media.filename}]`;
}

async function handleOpenAIFile(item, mediaOut, protocol) {
  const fObj = item.file && typeof item.file === "object" ? item.file : {};
  const fname = String(fObj.filename || item.filename || fObj.name || item.name || "").trim();
  const mimeHint = String(fObj.mime_type || fObj.media_type || item.mime_type || item.media_type || "").toLowerCase();
  const rawData = String(
    fObj.file_data || fObj.data || fObj.file_url || fObj.url ||
    item.file_data || item.data || item.file_url || item.url || "",
  ).trim();
  if (!rawData) {
    if (fObj.file_id || item.file_id) {
      throw new ProtocolError(protocol, 400, "invalid_request_error",
        "file_id references cannot be fetched; inline file_data (base64/data URI) or https:// URL.");
    }
    throw new ProtocolError(protocol, 400, "invalid_request_error", "File block is missing file_data or file_url.");
  }
  const low = rawData.toLowerCase();
  if (low.startsWith("data:")) {
    const decoded = decodeDataUri(rawData);
    if (decoded && (decoded.mime.startsWith("text/") || ["application/json", "application/xml", "application/javascript"].includes(decoded.mime))) {
      const txt = decoded.data.toString("utf8").slice(0, MAX_TEXT_FILE_CHARS);
      return `[Attached File: ${fname || decoded.mime}]\n${txt}`;
    }
  }
  if (mimeHint.startsWith("text/") || ["application/json", "application/xml"].includes(mimeHint)) {
    try {
      const cleaned = rawData.replace(/\s+/g, "");
      const txt = Buffer.from(cleaned, "base64").toString("utf8").slice(0, MAX_TEXT_FILE_CHARS);
      return `[Attached File: ${fname || mimeHint}]\n${txt}`;
    } catch {
      /* fall through to media handling */
    }
  }
  const index = mediaOut.length + 1;
  const media = await resolveMediaItem({ source: rawData, mimeHint, filenameHint: fname || `attachment_${index}`, index, protocol });
  mediaOut.push(media);
  const tag = media.mimeType === "application/pdf" ? "Attached Document" : "Attached Image";
  return `[${tag} #${index}: ${media.filename}]`;
}

function appendBlock(parts, piece) {
  if (!piece) return;
  if (parts.length && !/[\n \t]$/.test(parts[parts.length - 1])) parts.push("\n");
  parts.push(piece);
}

async function flattenOpenAIContent(content, mediaOut, protocol) {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (typeof content !== "string" && !Array.isArray(content)) {
    if (typeof content === "object") {
      if ("type" in content || "image_url" in content) return flattenOpenAIContent([content], mediaOut, protocol);
      if (typeof content.text === "string") return content.text;
      return JSON.stringify(content);
    }
    return String(content);
  }
  const parts = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const btype = String(item.type || ("image_url" in item ? "image_url" : "text")).trim().toLowerCase();
    if (["text", "input_text", "output_text"].includes(btype) && typeof item.text === "string") {
      if (parts.length && parts[parts.length - 1].startsWith("[Attached ") && !parts[parts.length - 1].endsWith("\n")) {
        parts.push("\n");
      }
      parts.push(item.text);
    } else if (btype === "refusal" && typeof item.refusal === "string") {
      parts.push(item.refusal);
    } else if (["image_url", "input_image", "image"].includes(btype)) {
      const tag = await handleOpenAIImage(item, mediaOut, protocol);
      appendBlock(parts, tag);
    } else if (["file", "input_file"].includes(btype)) {
      const tag = await handleOpenAIFile(item, mediaOut, protocol);
      appendBlock(parts, tag);
    } else if (["input_audio", "audio"].includes(btype)) {
      throw new ProtocolError(protocol, 400, "invalid_request_error", `Content block type '${btype}' is not supported.`);
    }
  }
  return parts.join("");
}

function extractStopSequences(value) {
  if (typeof value === "string" && value) return [value];
  if (Array.isArray(value)) return value.filter((s) => typeof s === "string" && s);
  return [];
}

/**
 * Compile an OpenAI `/v1/chat/completions` body.
 * @returns {Promise<object>} execution plan
 */
export async function compileOpenAIChatToPrompt(body, { protocol = "openai" } = {}) {
  const rawMsgs = body?.messages;
  if (!Array.isArray(rawMsgs) || !rawMsgs.length) {
    throw new ProtocolError(protocol, 400, "invalid_request_error",
      "Field 'messages' is required and must be a non-empty array.");
  }
  const { tools, mode: toolMode, forcedName: forcedTool } = normalizeOpenAITools(
    body.tools,
    body.functions,
    "tool_choice" in body ? body.tool_choice : body.function_call,
  );
  const nonce = tools.length ? newToolCallNonce() : "";

  const sysParts = [];
  const turns = [];
  const media = [];

  for (const msg of rawMsgs) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "user").trim().toLowerCase();
    const text = await flattenOpenAIContent(msg.content, media, protocol);

    if (role === "system" || role === "developer") {
      if (text.trim()) sysParts.push(text.trim());
      continue;
    }
    if (role === "assistant") {
      const segs = [];
      if (text.trim()) segs.push(text);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          if (!tc || typeof tc !== "object") continue;
          const cid = String(tc.id || "");
          const fn = tc.function && typeof tc.function === "object" ? tc.function : {};
          const fname = String(fn.name || "");
          const fargs = String(fn.arguments || "{}");
          segs.push(`[Assistant Tool Call id=${cid} name=${fname}]\n${fargs}`);
        }
      }
      if (segs.length) turns.push(["Model", segs.join("\n")]);
      continue;
    }
    if (role === "tool" || role === "function") {
      const cid = String(msg.tool_call_id || "");
      const tname = String(msg.name || "");
      let header = "[Tool Result";
      if (tname) header += ` name=${tname}`;
      if (cid) header += ` id=${cid}`;
      header += "]";
      turns.push(["Tool", `${header}\n${text}`]);
      continue;
    }
    if (text) turns.push(["User", text]);
  }

  // Structured output directives
  const respFmt = body.response_format;
  if (respFmt && typeof respFmt === "object") {
    const fmtType = String(respFmt.type || "").trim().toLowerCase();
    if (fmtType === "json_object") {
      sysParts.push("Respond strictly with valid raw JSON (no markdown code fences or prose).");
    } else if (fmtType === "json_schema") {
      const jsSpec = respFmt.json_schema || {};
      const schemaObj = jsSpec && typeof jsSpec === "object" ? jsSpec.schema : null;
      if (schemaObj) {
        sysParts.push(
          "Respond strictly with valid raw JSON matching this schema (no markdown fences): " +
            JSON.stringify(schemaObj),
        );
      } else {
        sysParts.push("Respond strictly with valid raw JSON (no markdown fences).");
      }
    }
  }

  const directive = buildToolProtocolDirective(tools, { nonce, mode: toolMode, forcedName: forcedTool });
  if (directive) sysParts.push(directive);

  if (!turns.length && !sysParts.length) {
    throw new ProtocolError(protocol, 400, "invalid_request_error", "Messages contain no usable text.");
  }

  const fullSys = sysParts.join("\n\n");
  let prompt;
  if (turns.length === 1 && turns[0][0] === "User" && !fullSys) {
    prompt = turns[0][1];
  } else {
    const blocks = [];
    if (fullSys) blocks.push(`[System Instruction]\n${fullSys}`);
    if (turns.length === 1 && turns[0][0] === "User") {
      blocks.push(turns[0][1]);
    } else {
      for (const [label, contentTxt] of turns) blocks.push(`[${label}]\n${contentTxt}`);
    }
    prompt = blocks.join("\n\n");
  }

  let includeReasoning = true;
  if (body.include_reasoning === false || body.enable_thinking === false) includeReasoning = false;
  let effort = String(body.reasoning_effort || "").trim().toLowerCase();
  if (body.thinking && typeof body.thinking === "object") {
    const tType = String(body.thinking.type || "").trim().toLowerCase();
    if (tType === "disabled") {
      includeReasoning = false;
      if (!effort) effort = "low";
    }
  }
  if (!effort) effort = "auto";

  const streamOptions = body.stream_options;
  const includeUsage = Boolean(streamOptions && typeof streamOptions === "object" && streamOptions.include_usage);

  return {
    prompt,
    media,
    tools,
    toolNonce: nonce,
    toolMode,
    forcedName: forcedTool,
    allowedToolNames: new Set(tools.map((t) => t.name)),
    stopSequences: extractStopSequences(body.stop),
    stream: Boolean(body.stream),
    includeUsage,
    includeReasoning,
    effort,
    model: String(body.model || "").trim(),
    promptTokens: estimateTokens(prompt) + media.length * TOKENS_PER_MEDIA_ATTACHMENT,
  };
}

/** Compile an OpenAI `/v1/responses` body (Codex CLI default protocol). */
export async function compileOpenAIResponsesToPrompt(body) {
  const messages = [];
  if (typeof body.instructions === "string" && body.instructions.trim()) {
    messages.push({ role: "system", content: body.instructions.trim() });
  }
  const rawInput = body.input;
  if (typeof rawInput === "string") {
    messages.push({ role: "user", content: rawInput });
  } else if (Array.isArray(rawInput)) {
    for (const item of rawInput) {
      if (typeof item === "string") {
        messages.push({ role: "user", content: item });
        continue;
      }
      if (!item || typeof item !== "object") continue;
      const itype = String(item.type || "").trim().toLowerCase();
      if (itype === "function_call") {
        messages.push({
          role: "assistant",
          content: "",
          tool_calls: [{
            id: String(item.call_id || item.id || ""),
            type: "function",
            function: { name: String(item.name || ""), arguments: String(item.arguments || "{}") },
          }],
        });
      } else if (itype === "function_call_output") {
        const outVal = item.output;
        messages.push({
          role: "tool",
          tool_call_id: String(item.call_id || ""),
          content: typeof outVal === "string" ? outVal : JSON.stringify(outVal),
        });
      } else if (itype === "reasoning") {
        continue;
      } else if (["input_image", "image_url", "input_text", "input_file", "file"].includes(itype)) {
        messages.push({ role: "user", content: [item] });
      } else {
        messages.push({ role: String(item.role || "user").toLowerCase(), content: item.content ?? "" });
      }
    }
  } else {
    throw new ProtocolError("openai", 400, "invalid_request_error", "Field 'input' is required in /v1/responses request.");
  }

  const reasoningCfg = body.reasoning && typeof body.reasoning === "object" ? body.reasoning : {};
  const chatEquiv = {
    messages,
    tools: body.tools,
    tool_choice: body.tool_choice,
    reasoning_effort: reasoningCfg.effort || body.reasoning_effort,
    stream: Boolean(body.stream),
  };
  const textCfg = body.text && typeof body.text === "object" ? body.text : null;
  if (textCfg && textCfg.format && typeof textCfg.format === "object") {
    const ftype = String(textCfg.format.type || "").trim().toLowerCase();
    if (ftype === "json_object") chatEquiv.response_format = { type: "json_object" };
    else if (ftype === "json_schema") chatEquiv.response_format = { type: "json_schema", json_schema: textCfg.format };
  }
  const plan = await compileOpenAIChatToPrompt(chatEquiv, { protocol: "openai" });
  plan.responsesProtocol = true;
  return plan;
}

async function extractAnthropicMediaBlock(block, mediaOut) {
  const source = block.source && typeof block.source === "object" ? block.source : {};
  const mime = String(source.media_type || block.media_type || "").toLowerCase();
  if (source.type === "base64" && source.data) {
    return resolveMediaItem({
      source: `data:${mime || "application/octet-stream"};base64,${source.data}`,
      mimeHint: mime,
      index: mediaOut.length + 1,
      protocol: "anthropic",
    });
  }
  if (source.type === "url" && source.url) {
    return resolveMediaItem({ source: source.url, mimeHint: mime, index: mediaOut.length + 1, protocol: "anthropic" });
  }
  throw new ProtocolError("anthropic", 400, "invalid_request_error", "Unsupported image/document source block.");
}

async function flattenAnthropicUserBlocks(blocks, mediaOut) {
  if (typeof blocks === "string") return { text: blocks, toolResults: [] };
  const parts = [];
  const toolResults = [];
  for (const block of blocks || []) {
    if (typeof block === "string") { parts.push(block); continue; }
    if (!block || typeof block !== "object") continue;
    const btype = String(block.type || "text").toLowerCase();
    if (btype === "text") parts.push(String(block.text || ""));
    else if (btype === "image" || btype === "document") {
      const media = await extractAnthropicMediaBlock(block, mediaOut);
      mediaOut.push(media);
      const tag = btype === "document" ? "Attached Document" : "Attached Image";
      appendBlock(parts, `[${tag} #${mediaOut.length}: ${media.filename}]`);
    } else if (btype === "tool_result") {
      let contentText = "";
      if (typeof block.content === "string") contentText = block.content;
      else if (Array.isArray(block.content)) {
        contentText = block.content
          .map((c) => (c && typeof c === "object" && c.type === "text" ? String(c.text || "") : ""))
          .filter(Boolean)
          .join("\n");
      }
      toolResults.push(`[Tool Result id=${block.tool_use_id || ""}]\n${contentText}`);
    }
  }
  return { text: parts.join(""), toolResults };
}

/** Compile an Anthropic `/v1/messages` body. */
export async function compileAnthropicMessagesToPrompt(body) {
  const rawMsgs = body?.messages;
  if (!Array.isArray(rawMsgs) || !rawMsgs.length) {
    throw new ProtocolError("anthropic", 400, "invalid_request_error", "messages: at least one message is required");
  }
  const { tools, mode: toolMode, forcedName: forcedTool } = normalizeAnthropicTools(body.tools, body.tool_choice);
  const nonce = tools.length ? newToolCallNonce() : "";

  const sysParts = [];
  if (typeof body.system === "string" && body.system.trim()) sysParts.push(body.system.trim());
  else if (Array.isArray(body.system)) {
    for (const b of body.system) {
      if (b && typeof b === "object" && typeof b.text === "string" && b.text.trim()) sysParts.push(b.text.trim());
    }
  }

  const turns = [];
  const media = [];
  for (const msg of rawMsgs) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "user").toLowerCase();
    if (role === "assistant") {
      const segs = [];
      if (typeof msg.content === "string") {
        if (msg.content.trim()) segs.push(msg.content);
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          const btype = String(block.type || "").toLowerCase();
          if (btype === "text" && block.text) segs.push(String(block.text));
          else if (btype === "tool_use") {
            segs.push(`[Assistant Tool Call id=${block.id || ""} name=${block.name || ""}]\n${JSON.stringify(block.input ?? {})}`);
          }
        }
      }
      if (segs.length) turns.push(["Model", segs.join("\n")]);
      continue;
    }
    // user message (may contain tool_result blocks)
    const { text, toolResults } = await flattenAnthropicUserBlocks(msg.content, media);
    for (const tr of toolResults) turns.push(["Tool", tr]);
    if (text && text.trim()) turns.push(["User", text]);
  }

  const directive = buildToolProtocolDirective(tools, { nonce, mode: toolMode, forcedName: forcedTool });
  if (directive) sysParts.push(directive);

  const fullSys = sysParts.join("\n\n");
  const blocks = [];
  if (fullSys) blocks.push(`[System Instruction]\n${fullSys}`);
  if (turns.length === 1 && turns[0][0] === "User") blocks.push(turns[0][1]);
  else for (const [label, contentTxt] of turns) blocks.push(`[${label}]\n${contentTxt}`);
  const prompt = blocks.join("\n\n");
  if (!prompt.trim()) {
    throw new ProtocolError("anthropic", 400, "invalid_request_error", "messages contain no usable text");
  }

  return {
    prompt,
    media,
    tools,
    toolNonce: nonce,
    toolMode,
    forcedName: forcedTool,
    allowedToolNames: new Set(tools.map((t) => t.name)),
    stopSequences: extractStopSequences(body.stop_sequences),
    stream: Boolean(body.stream),
    includeUsage: false,
    includeReasoning: true,
    effort: "auto",
    model: String(body.model || "").trim(),
    promptTokens: estimateTokens(prompt) + media.length * TOKENS_PER_MEDIA_ATTACHMENT,
  };
}

/** Compile a Gemini / Vertex `:generateContent` body. */
export async function compileGeminiGenerateToPrompt(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.contents) || !body.contents.length) {
    throw new ProtocolError("gemini", 400, "invalid_request_error", "contents must be a non-empty array");
  }
  const { tools, mode: toolMode, forcedName: forcedTool } = normalizeGeminiTools(body);
  const nonce = tools.length ? newToolCallNonce() : "";
  const media = [];
  const turns = [];
  const sysParts = [];

  const sysInstruction = body.systemInstruction || body.system_instruction;
  if (sysInstruction && Array.isArray(sysInstruction.parts)) {
    for (const part of sysInstruction.parts) {
      if (part && typeof part.text === "string" && part.text.trim()) sysParts.push(part.text.trim());
    }
  }

  for (const content of body.contents) {
    if (!content || typeof content !== "object") continue;
    const role = String(content.role || "user").toLowerCase();
    const parts = Array.isArray(content.parts) ? content.parts : [];
    const segs = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string") {
        if (part.thought === true) continue; // thought summaries are not answer text
        segs.push(part.text);
      } else if (part.inlineData || part.inline_data) {
        const inline = part.inlineData || part.inline_data;
        const mime = String(inline.mimeType || inline.mime_type || "application/octet-stream");
        const idx = media.length + 1;
        if (mime.startsWith("text/")) {
          const txt = Buffer.from(String(inline.data || ""), "base64").toString("utf8").slice(0, MAX_TEXT_FILE_CHARS);
          segs.push(`[Attached File #${idx}: inline_text]\n${txt}`);
        } else {
          const item = await resolveMediaItem({
            source: `data:${mime};base64,${inline.data || ""}`,
            mimeHint: mime,
            index: idx,
            protocol: "gemini",
          });
          media.push(item);
          const tag = mime === "application/pdf" ? "Attached Document" : "Attached Image";
          appendBlock(segs, `[${tag} #${idx}: ${item.filename}]`);
        }
      } else if (part.fileData || part.file_data) {
        const fileData = part.fileData || part.file_data;
        const idx = media.length + 1;
        const item = await resolveMediaItem({
          source: String(fileData.fileUri || fileData.file_uri || ""),
          mimeHint: String(fileData.mimeType || fileData.mime_type || ""),
          index: idx,
          protocol: "gemini",
        });
        media.push(item);
        segs.push(`[Attached Media #${idx}: ${item.filename}]`);
      } else if (part.functionCall || part.function_call) {
        const fc = part.functionCall || part.function_call;
        segs.push(`[Assistant Tool Call name=${fc.name || ""}]\n${JSON.stringify(fc.args ?? {})}`);
      } else if (part.functionResponse || part.function_response) {
        const fr = part.functionResponse || part.function_response;
        turns.push(["Tool", `[Tool Result name=${fr.name || ""}]\n${JSON.stringify(fr.response ?? {})}`]);
      }
    }
    const text = segs.join("");
    if (text.trim()) turns.push([role === "model" ? "Model" : "User", text]);
  }

  const directive = buildToolProtocolDirective(tools, { nonce, mode: toolMode, forcedName: forcedTool });
  if (directive) sysParts.push(directive);

  const fullSys = sysParts.join("\n\n");
  const blocks = [];
  if (fullSys) blocks.push(`[System Instruction]\n${fullSys}`);
  if (turns.length === 1 && turns[0][0] === "User") blocks.push(turns[0][1]);
  else for (const [label, contentTxt] of turns) blocks.push(`[${label}]\n${contentTxt}`);
  const prompt = blocks.join("\n\n");
  if (!prompt.trim()) throw new ProtocolError("gemini", 400, "invalid_request_error", "contents contain no usable text");

  const genCfg = body.generationConfig || body.generation_config || {};
  const stopSequences = Array.isArray(genCfg.stopSequences || genCfg.stop_sequences)
    ? (genCfg.stopSequences || genCfg.stop_sequences).filter((s) => typeof s === "string" && s)
    : [];

  return {
    prompt,
    media,
    tools,
    toolNonce: nonce,
    toolMode,
    forcedName: forcedTool,
    allowedToolNames: new Set(tools.map((t) => t.name)),
    stopSequences,
    stream: false,
    includeUsage: false,
    includeReasoning: true,
    effort: "auto",
    model: "",
    promptTokens: estimateTokens(prompt) + media.length * TOKENS_PER_MEDIA_ATTACHMENT,
  };
}