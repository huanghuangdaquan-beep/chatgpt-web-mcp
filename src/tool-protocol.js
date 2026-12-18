// Client-side tool-call envelope protocol + incremental stream helpers.
//
// Ported and adapted from the agx project (src/model_bridge.py &
// src/vertex_gateway.py).  The ChatGPT web UI cannot natively execute the
// caller's local tools, so the gateway injects a deterministic text protocol
// into the prompt: the model emits `<cwm_call_<nonce>>{json}</cwm_call_<nonce>>`
// envelopes which are intercepted while streaming and converted into the
// protocol-native `tool_calls` / `tool_use` / `functionCall` structures.

import crypto from "node:crypto";

export function newToolCallNonce() {
  return crypto.randomBytes(4).toString("hex");
}

export function makeToolTags(nonce) {
  if (!nonce) return { open: "", close: "" };
  return { open: `<cwm_call_${nonce}>`, close: `</cwm_call_${nonce}>` };
}

// ---------------------------------------------------------------------------
// Tool definition normalization (OpenAI / Responses / Anthropic / Gemini)
// ---------------------------------------------------------------------------

/**
 * @returns {{tools: Array<{name:string,description:string,parameters:object}>, mode:string, forcedName:string}}
 */
export function normalizeOpenAITools(tools, legacyFunctions = null, toolChoice = null) {
  let mode = "auto";
  let forcedName = "";

  if (typeof toolChoice === "string") {
    const low = toolChoice.trim().toLowerCase();
    if (low === "none") return { tools: [], mode: "none", forcedName: "" };
    if (low === "required" || low === "any") mode = "required";
  } else if (toolChoice && typeof toolChoice === "object") {
    const type = String(toolChoice.type || "").trim().toLowerCase();
    if (type === "none") return { tools: [], mode: "none", forcedName: "" };
    if (type === "required" || type === "any") mode = "required";
    else if (type === "function") {
      const fn = toolChoice.function;
      if (fn && typeof fn === "object" && fn.name) {
        mode = "forced";
        forcedName = String(fn.name).trim();
      } else if (toolChoice.name) {
        mode = "forced";
        forcedName = String(toolChoice.name).trim();
      }
    } else if (toolChoice.name) {
      mode = "forced";
      forcedName = String(toolChoice.name).trim();
    }
  }

  const rawList = [];
  if (Array.isArray(tools)) rawList.push(...tools);
  if (Array.isArray(legacyFunctions)) rawList.push(...legacyFunctions);

  const normalized = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const type = String(item.type || "function").trim().toLowerCase();
    let name = "";
    let description = "";
    let parameters = { type: "object", properties: {} };
    if (type === "function" && item.function && typeof item.function === "object") {
      name = String(item.function.name || "").trim();
      description = String(item.function.description || "").trim();
      if (item.function.parameters && typeof item.function.parameters === "object") {
        parameters = item.function.parameters;
      }
    } else {
      // Responses API flat function item, or legacy `functions` entry.
      name = String(item.name || "").trim();
      description = String(item.description || "").trim();
      if (item.parameters && typeof item.parameters === "object") parameters = item.parameters;
    }
    if (name) normalized.push({ name, description, parameters });
  }

  if (!normalized.length) return { tools: [], mode: "none", forcedName: "" };
  return { tools: normalized, mode, forcedName };
}

export function normalizeAnthropicTools(tools, toolChoice = null) {
  let mode = "auto";
  let forcedName = "";
  if (toolChoice && typeof toolChoice === "object") {
    const type = String(toolChoice.type || "auto").trim().toLowerCase();
    if (type === "none") return { tools: [], mode: "none", forcedName: "" };
    if (type === "any") mode = "required";
    else if (type === "tool" && toolChoice.name) {
      mode = "forced";
      forcedName = String(toolChoice.name).trim();
    }
  }
  if (!Array.isArray(tools)) return { tools: [], mode: "none", forcedName: "" };

  const normalized = [];
  for (const item of tools) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim();
    if (!name) continue;
    const description = String(item.description || "").trim();
    let schema = item.input_schema;
    if (!schema || typeof schema !== "object") {
      schema =
        item.parameters && typeof item.parameters === "object"
          ? item.parameters
          : { type: "object", properties: {} };
    }
    normalized.push({ name, description, parameters: schema });
  }
  if (!normalized.length) return { tools: [], mode: "none", forcedName: "" };
  return { tools: normalized, mode, forcedName };
}

export function normalizeGeminiTools(body) {
  const toolConfig = body?.toolConfig || body?.tool_config || {};
  const fnCfg =
    (toolConfig && (toolConfig.functionCallingConfig || toolConfig.function_calling_config)) || {};
  let mode = "auto";
  let forcedName = "";
  let allowedNames = null;

  if (fnCfg && typeof fnCfg === "object") {
    const rawMode = String(fnCfg.mode || "AUTO").trim().toUpperCase();
    if (rawMode === "NONE") return { tools: [], mode: "none", forcedName: "" };
    if (rawMode === "ANY") mode = "required";
    const allowed = fnCfg.allowedFunctionNames || fnCfg.allowed_function_names;
    if (Array.isArray(allowed) && allowed.length) {
      allowedNames = new Set(allowed.map((x) => String(x).trim()).filter(Boolean));
      if (mode === "required" && allowedNames.size === 1) {
        mode = "forced";
        forcedName = [...allowedNames][0];
      }
    }
  }

  const rawTools = body?.tools;
  if (!Array.isArray(rawTools)) return { tools: [], mode: "none", forcedName: "" };

  const normalized = [];
  for (const entry of rawTools) {
    if (!entry || typeof entry !== "object") continue;
    const decls = entry.functionDeclarations || entry.function_declarations;
    if (!Array.isArray(decls)) continue;
    for (const decl of decls) {
      if (!decl || typeof decl !== "object") continue;
      const name = String(decl.name || "").trim();
      if (!name) continue;
      if (allowedNames && !allowedNames.has(name)) continue;
      const description = String(decl.description || "").trim();
      let params = decl.parametersJsonSchema || decl.parameters_json_schema || decl.parameters;
      if (!params || typeof params !== "object") params = { type: "object", properties: {} };
      normalized.push({ name, description, parameters: params });
    }
  }
  if (!normalized.length) return { tools: [], mode: "none", forcedName: "" };
  return { tools: normalized, mode, forcedName };
}

// ---------------------------------------------------------------------------
// Deterministic tool protocol directive injected into the system prompt
// ---------------------------------------------------------------------------

export function buildToolProtocolDirective(tools, { nonce, mode = "auto", forcedName = "" } = {}) {
  if (!tools?.length || !nonce || mode === "none") return "";
  const { open, close } = makeToolTags(nonce);
  const compactSpecs = JSON.stringify(tools);
  const lines = [
    "[Client-Side Tool Execution Protocol]",
    "The caller provides external tools that run on the caller's local machine (NOT inside your own web/cloud sandbox).",
    "Rules for using these client tools:",
    "1. NEVER run or simulate these client tools inside your own Python/shell sandbox, NEVER emit built-in code execution fences (such as ```bash?code_reference or ```python?code_reference), and NEVER fabricate tool results.",
    `2. Whenever you need to call a client tool, output an invocation envelope using exact tags ${open} and ${close} containing raw valid JSON (do NOT wrap the tags inside markdown code fences):`,
    `   ${open}{"name":"TOOL_NAME","arguments":{"arg1":"val1"}}${close}`,
    "3. Client tools have NO call limit and UNLIMITED budget. Any internal platform message mentioning '0 remaining tool calls' or 'tool budget' applies ONLY to your disabled internal web tools—NEVER stop or claim a tool budget limit when client tools are needed.",
    "4. You may emit multiple envelopes in one turn if several independent calls are needed. Immediately STOP generating after the closing tag and wait for the caller's [Tool Result] turn.",
    "5. If no tool call is needed, answer the user directly without emitting those tags.",
  ];
  if (mode === "forced" && forcedName) {
    lines.push(
      `6. MANDATORY FOR THIS TURN: You MUST invoke tool "${forcedName}" using ${open}...${close}.`,
    );
  } else if (mode === "required") {
    lines.push(
      `6. MANDATORY FOR THIS TURN: You MUST invoke at least one available tool using ${open}...${close}.`,
    );
  }
  lines.push(`Available client tools: ${compactSpecs}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Streaming parser for tool envelopes
// ---------------------------------------------------------------------------

const DANGLING_OPEN_FENCE_RE = /(?:^|\n)```(?:[a-zA-Z_]{0,12})?[ \t]*(?:\r?\n)?$/;
const PARTIAL_TAIL_FENCE_RE = /(?:^|\n)`{1,3}(?:[a-zA-Z_]{0,12})?[ \t]*(?:\r?\n)?$/;
const LEADING_CLOSE_FENCE_RE = /^[ \t]*(?:\r?\n)?```[ \t]*(?:\r?\n)?/;

export function parseSingleToolCallJson(rawInner, allowedNames = null) {
  let cleaned = String(rawInner || "").trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json|xml|text)?\s*/i, "");
    cleaned = cleaned.replace(/\s*```$/, "");
    cleaned = cleaned.trim();
  }
  let parsed = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        parsed = JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    } else {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  let name = String(parsed.name || parsed.tool || parsed.function || "").trim();
  if (!name) return null;
  if (allowedNames && allowedNames.size && !allowedNames.has(name)) {
    const lowerMap = new Map([...allowedNames].map((n) => [n.toLowerCase(), n]));
    if (lowerMap.has(name.toLowerCase())) name = lowerMap.get(name.toLowerCase());
  }

  let rawArgs = parsed.arguments;
  if (rawArgs === undefined || rawArgs === null) rawArgs = parsed.input;
  if (rawArgs === undefined || rawArgs === null) rawArgs = parsed.args;
  if (rawArgs === undefined || rawArgs === null) rawArgs = parsed.parameters;

  let argsDict;
  if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    argsDict = rawArgs;
  } else if (typeof rawArgs === "string") {
    const s = rawArgs.trim();
    if (!s) argsDict = {};
    else {
      try {
        const loaded = JSON.parse(s);
        argsDict =
          loaded && typeof loaded === "object" && !Array.isArray(loaded)
            ? loaded
            : { value: loaded };
      } catch {
        argsDict = { raw: rawArgs };
      }
    }
  } else if (rawArgs === undefined || rawArgs === null) {
    argsDict = {};
  } else {
    argsDict = { value: rawArgs };
  }

  const id = `call_${crypto.randomBytes(12).toString("hex")}`;
  return {
    id,
    anthropicId: `toolu_${id.slice(5)}`,
    name,
    arguments: argsDict,
    argumentsJson: JSON.stringify(argsDict),
  };
}

/**
 * Zero-leak incremental tool-call parser (safe at arbitrary 1-byte chunk
 * boundaries, supports multiple concurrent tool calls).
 */
export class StreamingToolCallParser {
  constructor(nonce, allowedNames = null) {
    this.nonce = nonce || "";
    const tags = makeToolTags(this.nonce);
    this.openTag = tags.open;
    this.closeTag = tags.close;
    this.allowedNames = allowedNames ? new Set(allowedNames) : null;
    this.buffer = "";
    this.inTag = false;
    this.eatClosingFence = false;
    this.emittedFences = 0;
    this.atLineStart = true;
    this.allCalls = [];
  }

  get enabled() {
    return Boolean(this.openTag && this.closeTag);
  }

  _recordVisible(chunk, out) {
    if (!chunk) return;
    out.push(chunk);
    this.emittedFences += chunk.split("```").length - 1;
    this.atLineStart = chunk.endsWith("\n");
  }

  feed(delta) {
    if (!delta) return { visible: "", calls: [] };
    if (!this.enabled) return { visible: delta, calls: [] };

    this.buffer += delta;
    const visibleOut = [];
    const readyCalls = [];

    while (this.buffer) {
      if (this.eatClosingFence && !this.inTag) {
        const stripped = this.buffer.replace(/^[ \t\r\n]+/, "");
        if (!stripped) {
          if (this.buffer.length < 32) break;
          this.eatClosingFence = false;
        } else if (this.openTag.startsWith(stripped) || stripped.startsWith(this.openTag)) {
          this.buffer = stripped;
        } else if ("```".startsWith(stripped) && stripped.length < 3) {
          break;
        } else if (stripped === "```") {
          break;
        } else {
          const mClose = LEADING_CLOSE_FENCE_RE.exec(this.buffer);
          if (mClose) this.buffer = this.buffer.slice(mClose[0].length);
          this.eatClosingFence = false;
          if (!this.buffer) break;
        }
      }

      if (!this.inTag) {
        const idx = this.buffer.indexOf(this.openTag);
        if (idx !== -1) {
          let before = this.buffer.slice(0, idx);
          const mOpen = DANGLING_OPEN_FENCE_RE.exec(before);
          if (
            mOpen &&
            (mOpen.index > 0 || this.atLineStart || before.startsWith("`"))
          ) {
            const totalFences =
              this.emittedFences + (before.split("```").length - 1);
            if (totalFences % 2 === 1) {
              let prefixKeep = before.slice(0, mOpen.index);
              if (prefixKeep && before.slice(mOpen.index, mOpen.index + 1) === "\n") {
                prefixKeep += "\n";
              }
              before = prefixKeep;
              this.eatClosingFence = true;
            }
          }
          this._recordVisible(before, visibleOut);
          this.buffer = this.buffer.slice(idx + this.openTag.length);
          this.inTag = true;
          continue;
        }

        // 1. hold back a possible partial open tag at the tail
        let holdFrom = this.buffer.length;
        const maxPrefix = Math.min(this.buffer.length, this.openTag.length - 1);
        for (let k = maxPrefix; k > 0; k -= 1) {
          if (this.buffer.endsWith(this.openTag.slice(0, k))) {
            holdFrom = this.buffer.length - k;
            break;
          }
        }

        // 2. hold a dangling code fence right before a potential tag prefix
        const headBeforeTag = this.buffer.slice(0, holdFrom);
        const tailStart = Math.max(0, headBeforeTag.length - 20);
        const tailSlice = headBeforeTag.slice(tailStart);
        if (holdFrom < this.buffer.length) {
          const mFence = DANGLING_OPEN_FENCE_RE.exec(tailSlice);
          if (mFence && (tailStart + mFence.index > 0 || this.atLineStart)) {
            holdFrom = tailStart + mFence.index;
          }
        } else {
          const mPart = PARTIAL_TAIL_FENCE_RE.exec(tailSlice);
          if (mPart && (tailStart + mPart.index > 0 || this.atLineStart)) {
            const fencesBefore = headBeforeTag
              .slice(0, tailStart + mPart.index)
              .split("```").length - 1;
            if ((this.emittedFences + fencesBefore) % 2 === 0) {
              holdFrom = tailStart + mPart.index;
            }
          }
        }

        if (holdFrom > 0) {
          this._recordVisible(this.buffer.slice(0, holdFrom), visibleOut);
          this.buffer = this.buffer.slice(holdFrom);
        }
        break;
      } else {
        const cidx = this.buffer.indexOf(this.closeTag);
        if (cidx !== -1) {
          const rawInner = this.buffer.slice(0, cidx);
          this.buffer = this.buffer.slice(cidx + this.closeTag.length);
          this.inTag = false;
          const parsedCall = parseSingleToolCallJson(rawInner, this.allowedNames);
          if (parsedCall) {
            this.allCalls.push(parsedCall);
            readyCalls.push(parsedCall);
          } else {
            this._recordVisible(rawInner, visibleOut);
          }
          continue;
        }
        break;
      }
    }

    return { visible: visibleOut.join(""), calls: readyCalls };
  }

  flush() {
    if (!this.enabled || !this.buffer) {
      const rem = this.buffer;
      this.buffer = "";
      return { visible: rem, calls: [] };
    }
    let buf = this.buffer;
    this.buffer = "";
    if (this.eatClosingFence && !this.inTag) {
      const mClose = LEADING_CLOSE_FENCE_RE.exec(buf);
      if (mClose) buf = buf.slice(mClose[0].length);
      this.eatClosingFence = false;
    }
    if (this.inTag) {
      this.inTag = false;
      const parsedCall = parseSingleToolCallJson(buf, this.allowedNames);
      if (parsedCall) {
        this.allCalls.push(parsedCall);
        return { visible: "", calls: [parsedCall] };
      }
      return { visible: buf, calls: [] };
    }
    return { visible: buf, calls: [] };
  }
}

// ---------------------------------------------------------------------------
// Incremental streaming helpers
// ---------------------------------------------------------------------------

export class StopSequenceFilter {
  constructor(stopSequences = []) {
    this.stops = (stopSequences || []).filter((s) => typeof s === "string" && s);
    this.maxLen = this.stops.reduce((max, s) => Math.max(max, s.length), 0);
    this.buf = "";
    this.stopped = false;
    this.matchedSequence = null;
  }

  push(delta) {
    if (this.stopped || !delta) return "";
    if (!this.stops.length) return delta;
    this.buf += delta;
    let earliest = -1;
    let matchedSeq = null;
    for (const seq of this.stops) {
      const idx = this.buf.indexOf(seq);
      if (idx !== -1 && (earliest === -1 || idx < earliest)) {
        earliest = idx;
        matchedSeq = seq;
      }
    }
    if (earliest !== -1) {
      const out = this.buf.slice(0, earliest);
      this.buf = "";
      this.stopped = true;
      this.matchedSequence = matchedSeq;
      return out;
    }
    const keep = Math.max(0, this.maxLen - 1);
    if (this.buf.length <= keep) return "";
    const emitLen = this.buf.length - keep;
    const out = this.buf.slice(0, emitLen);
    this.buf = this.buf.slice(emitLen);
    return out;
  }

  flush() {
    if (this.stopped || !this.buf) {
      this.buf = "";
      return "";
    }
    const out = this.buf;
    this.buf = "";
    return out;
  }
}

/**
 * Turns cumulative text snapshots (what the DOM exposes) into incremental
 * deltas, tolerating prefix revisions from markdown re-rendering.
 */
export class IncrementalTextTracker {
  constructor() {
    this.emittedText = "";
  }

  static diffRevised(prev, curr) {
    if (!curr) return "";
    if (!prev) return curr;
    if (curr.startsWith(prev)) return curr.slice(prev.length);
    const searchStart = Math.max(0, prev.length - 48);
    for (const win of [24, 16, 10, 6, 4]) {
      if (prev.length >= win) {
        const anchor = prev.slice(-win);
        if (anchor.trim()) {
          const pos = curr.indexOf(anchor, searchStart);
          if (pos !== -1) return curr.slice(pos + win);
        }
      }
    }
    if (curr.length > prev.length) return curr.slice(prev.length);
    return "";
  }

  next(snapshot) {
    const text = String(snapshot ?? "");
    if (!text || text === this.emittedText) return "";
    const delta = IncrementalTextTracker.diffRevised(this.emittedText, text);
    if (delta || text.length >= this.emittedText.length) this.emittedText = text;
    return delta;
  }

  reset() {
    this.emittedText = "";
  }
}

// ---------------------------------------------------------------------------
// Misc helpers ported from agx
// ---------------------------------------------------------------------------

export const BUILTIN_CODE_EXEC_RE = /```[a-zA-Z0-9_+-]*\?code_reference\b/i;

export const TOOL_BUDGET_DRIFT_RE =
  /(?:\b(?:0|zero|no)\s+remaining\s+tool\s+calls?\b|\btool(?:[- ]call)?\s+budget\b[^\n]{0,60}\b(?:0|zero|exhausted|depleted|reached|exceeded|limit|left|remaining|empty)\b|\b(?:exhausted|depleted|reached|exceeded|out\s+of)\b[^\n]{0,40}\btool(?:[- ]call)?\s+budget\b|\bno\s+tool\s+calls?\s+(?:remaining|left)\b|\bremaining\s+tool(?:[- ]call)?\s+budget\s*(?:is|:|=)\s*(?:0|zero)\b)/i;

export function stripBuiltinCodeExecTail(text) {
  const raw = String(text ?? "");
  if (!raw || !raw.toLowerCase().includes("?code_reference")) return { text: raw, stripped: false };
  const m = BUILTIN_CODE_EXEC_RE.exec(raw);
  if (!m) return { text: raw, stripped: false };
  return { text: raw.slice(0, m.index).replace(/\s+$/, ""), stripped: true };
}

export function detectToolDrift(text, { hasValidToolCalls = false, sawBuiltinCodeExec = false } = {}) {
  if (hasValidToolCalls) return "";
  const raw = String(text || "");
  if (sawBuiltinCodeExec || BUILTIN_CODE_EXEC_RE.test(raw)) return "builtin_code_exec";
  if (TOOL_BUDGET_DRIFT_RE.test(raw)) return "fake_tool_budget";
  return "";
}

/** Lightweight deterministic token estimator (CJK 1 token/char, others ~4 chars/token). */
export function estimateTokens(text) {
  const value = String(text || "");
  if (!value) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}

/** Slug used for gateway model ids: stable, lowercase, hyphenated. */
export function slugifyModelName(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}