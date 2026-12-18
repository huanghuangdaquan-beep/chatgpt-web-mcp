// Hardened remote MCP endpoint over Streamable HTTP, inspired by agx's
// mcp_http.py hardening:
//   * stealth path: requests outside /<pathSecret>/... get an empty 404
//   * master key + HMAC-SHA256 scoped TTL sub-tokens (`cwm1.<payload>.<sig>`)
//   * Fail2Ban style per-IP ban after repeated bad credentials
//   * Host + Origin guards (DNS rebinding / cross-site protection)
//   * readonly token scope that blocks mutating MCP tools
//   * idle auto-shutdown when run as a daemon
//
// The actual MCP server is created through src/server.js so stdio and HTTP
// share the exact same tool surface.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import http from "node:http";
import path from "node:path";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";

import { ChatGPTBrowser } from "./browser.js";
import {
  MCP_HTTP_CONFIG_FILE,
  MCP_HTTP_HOST,
  MCP_HTTP_IDLE_MINUTES,
  MCP_HTTP_PORT,
} from "./config.js";
import { createMcpServer, READONLY_TOOLS, SERVER_VERSION } from "./server.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_TOKEN_TTL_MS = 30 * 60 * 1000;

export function generateMasterKey() {
  return `cwm_${crypto.randomBytes(24).toString("hex")}`;
}

function randomPathSecret() {
  return crypto.randomBytes(18).toString("base64url"); // 144 bits, URL-safe
}

export async function ensureMcpHttpConfig({ rotate = false } = {}) {
  let cfg = null;
  let existed = false;
  try {
    cfg = JSON.parse(await fs.readFile(MCP_HTTP_CONFIG_FILE, "utf8"));
    existed = Boolean(cfg && typeof cfg === "object");
  } catch {
    cfg = null;
  }
  let changed = false;
  if (!cfg || typeof cfg !== "object") {
    cfg = {};
    changed = true;
  }
  if (rotate || !cfg.pathSecret || !cfg.masterKey || !cfg.signingSecret) {
    if (rotate) cfg.rotatedAt = new Date().toISOString();
    cfg.pathSecret = randomPathSecret();
    cfg.masterKey = generateMasterKey();
    cfg.signingSecret = crypto.randomBytes(32).toString("hex");
    cfg.revokedJtis = [];
    changed = true;
  }
  if (!Array.isArray(cfg.revokedJtis)) {
    cfg.revokedJtis = [];
    changed = true;
  }
  if (!cfg.createdAt) {
    cfg.createdAt = new Date().toISOString();
    changed = true;
  }
  if (!cfg.idleMinutes) {
    cfg.idleMinutes = MCP_HTTP_IDLE_MINUTES;
    changed = true;
  }
  if (changed) {
    await fs.mkdir(path.dirname(MCP_HTTP_CONFIG_FILE), { recursive: true });
    const tmp = `${MCP_HTTP_CONFIG_FILE}.${process.pid}.tmp`;
    await fs.writeFile(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(tmp, MCP_HTTP_CONFIG_FILE);
  }
  return { cfg, created: !existed };
}

// ---------------------------------------------------------------------------
// Tokens: HMAC-SHA256 scoped, TTL bound, revocable via jti
// ---------------------------------------------------------------------------

function signTokenPayload(cfg, payloadB64) {
  return crypto
    .createHmac("sha256", String(cfg.signingSecret || ""))
    .update(`cwm1.${payloadB64}`)
    .digest("base64url");
}

export function issueMcpHttpToken(cfg, { ttlMs = DEFAULT_TOKEN_TTL_MS, scope = "full" } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(60, Math.floor(Number(ttlMs || DEFAULT_TOKEN_TTL_MS) / 1000));
  const payload = {
    v: 1,
    jti: crypto.randomBytes(8).toString("hex"),
    scope: scope === "readonly" ? "readonly" : "full",
    iat: now,
    exp: now + ttlSec,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signTokenPayload(cfg, payloadB64);
  return { token: `cwm1.${payloadB64}.${signature}`, payload };
}

export function verifyMcpHttpToken(cfg, rawToken) {
  const parts = String(rawToken || "").split(".");
  if (parts.length !== 3 || parts[0] !== "cwm1") return { ok: false, error: "malformed" };
  const [, payloadB64, signature] = parts;
  const expected = signTokenPayload(cfg, payloadB64);
  const provided = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (provided.length !== expectedBuf.length || !crypto.timingSafeEqual(provided, expectedBuf)) {
    return { ok: false, error: "bad_signature" };
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, error: "bad_payload" };
  }
  if (!payload || typeof payload !== "object") return { ok: false, error: "bad_payload" };
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) return { ok: false, error: "expired" };
  if (Array.isArray(cfg.revokedJtis) && cfg.revokedJtis.includes(payload.jti)) {
    return { ok: false, error: "revoked" };
  }
  return {
    ok: true,
    scope: payload.scope === "readonly" ? "readonly" : "full",
    jti: payload.jti,
    exp: payload.exp,
    iat: payload.iat,
  };
}

export function revokeMcpHttpToken(cfg, jti) {
  if (!Array.isArray(cfg.revokedJtis)) cfg.revokedJtis = [];
  if (jti && !cfg.revokedJtis.includes(jti)) cfg.revokedJtis.push(jti);
  return cfg.revokedJtis.length;
}

export async function saveMcpHttpConfig(cfg) {
  await fs.mkdir(path.dirname(MCP_HTTP_CONFIG_FILE), { recursive: true });
  const tmp = `${MCP_HTTP_CONFIG_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, MCP_HTTP_CONFIG_FILE);
}

// ---------------------------------------------------------------------------
// Fail2Ban limiter
// ---------------------------------------------------------------------------

export class Fail2BanLimiter {
  constructor({ maxFailures = 5, windowMs = 5 * 60 * 1000, banMs = 15 * 60 * 1000 } = {}) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
    this.banMs = banMs;
    this.entries = new Map();
  }

  check(ip, now = Date.now()) {
    const entry = this.entries.get(ip);
    if (!entry) return { banned: false, retryAfterSec: 0 };
    if (entry.bannedUntil > now) {
      return { banned: true, retryAfterSec: Math.ceil((entry.bannedUntil - now) / 1000) };
    }
    if (entry.bannedUntil && entry.bannedUntil <= now) {
      this.entries.delete(ip);
    }
    return { banned: false, retryAfterSec: 0 };
  }

  recordFailure(ip, now = Date.now()) {
    let entry = this.entries.get(ip);
    if (!entry) {
      entry = { failures: [], bannedUntil: 0 };
      this.entries.set(ip, entry);
    }
    entry.failures = entry.failures.filter((ts) => now - ts <= this.windowMs);
    entry.failures.push(now);
    if (entry.failures.length >= this.maxFailures) {
      entry.bannedUntil = now + this.banMs;
      entry.failures = [];
    }
    // bound memory
    if (this.entries.size > 50_000) {
      const firstKey = this.entries.keys().next().value;
      this.entries.delete(firstKey);
    }
    return entry;
  }

  recordSuccess(ip) {
    this.entries.delete(ip);
  }
}

// ---------------------------------------------------------------------------
// Small HTTP helpers
// ---------------------------------------------------------------------------

function jsonResponse(res, status, payload) {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function stealth404(res) {
  if (res.headersSent) return;
  res.writeHead(404, { "Content-Length": 0, "Cache-Control": "no-store" });
  res.end();
}

function normalizeIp(remoteAddress) {
  const raw = String(remoteAddress || "");
  if (raw.startsWith("::ffff:")) return raw.slice(7);
  return raw;
}

function readRequestBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error("body too large"));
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
  const raw = await readRequestBody(req);
  if (!raw.length) return null;
  try {
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return undefined; // sentinel: invalid JSON
  }
}

function extractToken(req, url) {
  const auth = String(req.headers.authorization || "");
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim();
  if (req.headers["x-api-key"]) return String(req.headers["x-api-key"]).trim();
  const q = url.searchParams.get("token") || url.searchParams.get("key");
  return q ? q.trim() : "";
}

function allowedHostnameSet(cfg) {
  const configured = String(process.env.CHATGPT_WEB_MCP_HTTP_ALLOWED_HOSTS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const set = new Set([
    "localhost",
    "127.0.0.1",
    "::1",
    "[::1]",
    "::ffff:127.0.0.1",
    ...configured,
  ]);
  if (cfg?.publicHost) set.add(String(cfg.publicHost).toLowerCase());
  return set;
}

function hostnameOf(value) {
  try {
    return new URL(`http://${value}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function hostHeaderAllowed(hostHeader, allowed) {
  if (!hostHeader) return true; // HTTP/1.0 without Host
  return allowed.has(hostnameOf(hostHeader));
}

function originAllowed(originHeader, hostHeader, allowed) {
  if (!originHeader) return true;
  let originHost;
  try {
    originHost = new URL(originHeader).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (allowed.has(originHost)) return true;
  return Boolean(hostHeader) && originHost === hostnameOf(hostHeader);
}

function tokenHint(cfg) {
  return {
    masterKey: cfg.masterKey,
    path: `/${cfg.pathSecret}/mcp`,
    health: `/${cfg.pathSecret}/health`,
  };
}

// ---------------------------------------------------------------------------
// MCP over Streamable HTTP server
// ---------------------------------------------------------------------------

/**
 * @param {{browser?: ChatGPTBrowser, cfg: object, host?: string, port?: number,
 *          idleMinutes?: number, logger?: Function, onIdleShutdown?: Function}} options
 */
export function createMcpHttpServer({
  browser = null,
  cfg,
  host = MCP_HTTP_HOST,
  port = MCP_HTTP_PORT,
  idleMinutes = 0,
  logger = () => {},
  onIdleShutdown = null,
} = {}) {
  if (!cfg?.pathSecret || !cfg?.masterKey || !cfg?.signingSecret) {
    throw new Error("createMcpHttpServer requires an mcph-http config with pathSecret/masterKey/signingSecret");
  }
  const sharedBrowser = browser || new ChatGPTBrowser();
  const limiter = new Fail2BanLimiter();
  const sessions = new Map(); // sessionId -> { transport, server, lastUsed }
  let liveCfg = cfg;
  let allowedHosts = allowedHostnameSet(liveCfg);
  let cfgMtime = 0;
  try {
    cfgMtime = fsSync.statSync(MCP_HTTP_CONFIG_FILE).mtimeMs;
  } catch {
    /* config may live elsewhere */
  }
  const reloadLiveCfg = () => {
    try {
      const st = fsSync.statSync(MCP_HTTP_CONFIG_FILE);
      if (st.mtimeMs !== cfgMtime) {
        cfgMtime = st.mtimeMs;
        liveCfg = JSON.parse(fsSync.readFileSync(MCP_HTTP_CONFIG_FILE, "utf8"));
        allowedHosts = allowedHostnameSet(liveCfg);
        logger("[mcp-http] config reloaded from disk");
      }
    } catch {
      /* keep previous config */
    }
  };
  let lastActivityAt = Date.now();
  let closed = false;

  const touch = () => {
    lastActivityAt = Date.now();
  };

  async function createSession(req, res, parsedBody) {
    const entry = { transport: null, server: null, lastUsed: Date.now() };
    const mcpServer = createMcpServer({
      browser: sharedBrowser,
      version: SERVER_VERSION,
      extraInstructions:
        "本连接运行在远程加固 HTTP 传输上（隐藏路径 + Bearer 令牌 + Fail2Ban + Origin/Host 校验）。readonly 作用域令牌只能调用只读工具。",
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (sid) => {
        entry.lastUsed = Date.now();
        sessions.set(sid, entry);
        logger(`[mcp-http] session opened: ${sid.slice(0, 8)}… (total ${sessions.size})`);
      },
    });
    transport.onclose = () => {
      const sid = transport.sessionId;
      if (sid) sessions.delete(sid);
      logger(`[mcp-http] session closed (total ${sessions.size})`);
    };
    entry.transport = transport;
    entry.server = mcpServer;
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
    return entry;
  }

  const server = http.createServer(async (req, res) => {
    touch();
    reloadLiveCfg();
    const remoteIp = normalizeIp(req.socket.remoteAddress);
    try {
      const ban = limiter.check(remoteIp);
      if (ban.banned) {
        logger(`[mcp-http] banned ip ${remoteIp} for ${ban.retryAfterSec}s`);
        return stealth404(res);
      }
      if (!req.url) return stealth404(res);
      const url = new URL(req.url, "http://placeholder.invalid");
      const prefix = `/${liveCfg.pathSecret}`;
      if (!(url.pathname === prefix || url.pathname.startsWith(`${prefix}/`))) {
        return stealth404(res);
      }
      if (!hostHeaderAllowed(req.headers.host, allowedHosts)) {
        return stealth404(res);
      }
      if (!originAllowed(req.headers.origin, req.headers.host, allowedHosts)) {
        logger("[mcp-http] origin rejected");
        return stealth404(res);
      }

      const sub = url.pathname.slice(prefix.length) || "/";
      if (sub === "/health" && req.method === "GET") {
        return jsonResponse(res, 200, {
          ok: true,
          service: "chatgpt-web-mcp-http",
          version: SERVER_VERSION,
          sessions: sessions.size,
          auth: "bearer",
        });
      }
      if (sub !== "/mcp" && sub !== "/mcp/") return stealth404(res);

      // ---- authentication: master key or HMAC scoped token
      const rawToken = extractToken(req, url);
      let scope = null;
      const masterA = Buffer.from(String(liveCfg.masterKey), "utf8");
      const masterB = Buffer.from(String(rawToken || ""), "utf8");
      if (
        masterB.length === masterA.length &&
        masterA.length > 0 &&
        crypto.timingSafeEqual(masterA, masterB)
      ) {
        scope = "full";
      } else {
        const verified = verifyMcpHttpToken(liveCfg, rawToken);
        if (verified.ok) scope = verified.scope;
      }
      if (!scope) {
        limiter.recordFailure(remoteIp);
        return jsonResponse(res, 401, { error: "unauthorized" });
      }
      limiter.recordSuccess(remoteIp);

      if (req.method === "POST") {
        const parsedBody = await readJsonBody(req);
        if (parsedBody === undefined) {
          return jsonResponse(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Parse error" },
          });
        }
        // readonly scope: block mutating tool calls before they reach the MCP server
        if (scope === "readonly" && parsedBody && !Array.isArray(parsedBody)) {
          if (parsedBody.method === "tools/call") {
            const toolName = parsedBody.params?.name;
            if (!READONLY_TOOLS.has(toolName)) {
              return jsonResponse(res, 200, {
                jsonrpc: "2.0",
                id: parsedBody.id ?? null,
                error: {
                  code: -32602,
                  message: `readonly token cannot call tool '${toolName}'`,
                },
              });
            }
          }
        }

        const sessionIdHeader = req.headers["mcp-session-id"];
        const sessionKey = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
        let entry = sessionKey ? sessions.get(sessionKey) : null;
        if (!entry) {
          if (sessionKey) {
            return jsonResponse(res, 404, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32001, message: "Session not found" },
            });
          }
          if (!isInitializeRequest(parsedBody)) {
            return jsonResponse(res, 400, {
              jsonrpc: "2.0",
              id: null,
              error: { code: -32000, message: "Bad Request: No valid session ID provided" },
            });
          }
          entry = await createSession(req, res, parsedBody);
          return;
        }
        entry.lastUsed = Date.now();
        await entry.transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        const sessionIdHeader = req.headers["mcp-session-id"];
        const sessionKey = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
        const entry = sessionKey ? sessions.get(sessionKey) : null;
        if (!entry) {
          return jsonResponse(res, 400, {
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "Bad Request: No valid session ID provided" },
          });
        }
        entry.lastUsed = Date.now();
        await entry.transport.handleRequest(req, res);
        if (req.method === "DELETE") sessions.delete(sessionKey);
        return;
      }

      return jsonResponse(res, 405, { error: "method not allowed" });
    } catch (error) {
      logger(`[mcp-http] error: ${error?.stack || error}`);
      if (!res.headersSent) {
        jsonResponse(res, 500, { error: "internal error" });
      } else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    }
  });

  server.keepAliveTimeout = 120_000;
  server.headersTimeout = 130_000;
  server.requestTimeout = 0;

  let idleTimer = null;
  if (idleMinutes && idleMinutes > 0 && onIdleShutdown) {
    idleTimer = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastActivityAt > idleMinutes * 60_000) {
        logger(`[mcp-http] idle for ${idleMinutes} min — shutting down`);
        clearInterval(idleTimer);
        onIdleShutdown();
      }
    }, 30_000);
    if (idleTimer.unref) idleTimer.unref();
  }

  const close = async () => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearInterval(idleTimer);
    for (const entry of sessions.values()) {
      try {
        await entry.transport.close();
      } catch {
        /* ignore */
      }
    }
    sessions.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    limiter,
    sessions,
    cfg,
    host,
    port,
    close,
    url: () => {
      const addr = server.address();
      return `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${addr?.port ?? port}/${liveCfg.pathSecret}/mcp`;
    },
  };
}

export function listenMcpHttp(mcpServer) {
  return new Promise((resolve, reject) => {
    mcpServer.server.once("error", reject);
    mcpServer.server.listen(mcpServer.port, mcpServer.host, () => {
      mcpServer.server.removeListener("error", reject);
      resolve(mcpServer);
    });
  });
}

export { tokenHint };