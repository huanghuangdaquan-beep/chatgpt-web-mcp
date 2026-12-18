#!/usr/bin/env node

import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  CONTEXT_ARCHIVE_DIR,
  GATEWAY_CONFIG_FILE,
  GATEWAY_HOST,
  GATEWAY_LOG_FILE,
  GATEWAY_PID_FILE,
  GATEWAY_PORT,
  MCP_HTTP_CONFIG_FILE,
  MCP_HTTP_HOST,
  MCP_HTTP_IDLE_MINUTES,
  MCP_HTTP_LOG_FILE,
  MCP_HTTP_PID_FILE,
  MCP_HTTP_PORT,
} from "./config.js";

const cliPath = fileURLToPath(import.meta.url);
const VERSION = "1.0.0";
const argv = process.argv.slice(2);
const command = argv[0] || "serve";
const restArgs = argv.slice(1);

function printHelp() {
  console.log(`chatgpt-web-mcp v${VERSION} — ChatGPT web session as MCP + API gateway

Usage:
  chatgpt-web-mcp serve                      Start the stdio MCP server (default)
  chatgpt-web-mcp login [--cookies <file>]   Open dedicated browser for manual login,
                                              or import cookies (header / cURL / JSON / Netscape)
  chatgpt-web-mcp status                     Inspect the current local browser state
  chatgpt-web-mcp doctor                     Check Node.js, browser detection, and local paths
  chatgpt-web-mcp models [--json]            List models currently available on the account
  chatgpt-web-mcp export [--out <file>]      Export the current conversation as Markdown
  chatgpt-web-mcp ask "<prompt>" [options]   One-shot prompt (supports @file, --file, --model,
                                              --tier, --thinking, --mode, --web-search, --json, --continue)
  chatgpt-web-mcp chat [options]             Interactive REPL (/help inside for commands)
  chatgpt-web-mcp gateway [start|stop|status|key|logs]
        [--port N] [--host H] [--no-auth] [--foreground]
        HTTP gateway with OpenAI /v1/chat/completions, /v1/responses, Anthropic /v1/messages,
        Gemini /v1beta/models/{model}:generateContent (stream + non-stream + tool calls)
  chatgpt-web-mcp mcp-http [init|start|stop|status|token|revoke|rotate|info]
        [--port N] [--host H] [--idle-minutes N] [--ttl 30m] [--scope full|readonly] [--json]
        Hardened Streamable-HTTP MCP endpoint (stealth path + Bearer master key + HMAC TTL tokens
        + Fail2Ban + Origin/Host guard + idle auto-stop)
  chatgpt-web-mcp connect [codex|claude|opencode|guide] [--write|--remove]
        Print (or write) client configuration snippets for the local gateway
  chatgpt-web-mcp help                       Show this help
  chatgpt-web-mcp version                    Show version
`);
}

// ---------------------------------------------------------------------------
// small shared helpers
// ---------------------------------------------------------------------------

function flagValue(args, name) {
  const idx = args.indexOf(name);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  if (next === undefined || next.startsWith("--")) return true;
  return next;
}

function hasFlag(args, name) {
  return args.includes(name);
}

function pidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

async function readPidInfo(file) {
  try {
    const raw = await fs.readFile(file, "utf8");
    let info;
    try {
      info = JSON.parse(raw);
    } catch {
      info = { pid: Number(raw.trim()) };
    }
    const pid = Number(info?.pid);
    if (Number.isFinite(pid) && pidAlive(pid)) return { ...info, pid };
  } catch {
    /* missing */
  }
  return null;
}

async function writePidInfo(file, info) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(info)}\n`, { mode: 0o600 });
}

async function removePidInfo(file) {
  await fs.rm(file, { force: true }).catch(() => {});
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchJson(url, timeoutMs = 2000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForHealth(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchJson(url, 1500);
    if (health) return health;
    await sleep(250);
  }
  return null;
}

async function tailLog(file, lines = 20) {
  try {
    const raw = await fs.readFile(file, "utf8");
    return raw.trimEnd().split(/\r?\n/).slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

async function spawnDaemon({ args, logFile, pidFile, meta }) {
  await fs.mkdir(path.dirname(logFile), { recursive: true });
  const logFd = fsSync.openSync(logFile, "a");
  let child;
  try {
    child = spawn(process.execPath, [cliPath, ...args], {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      cwd: process.cwd(),
    });
    await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", resolve);
    });
  } finally {
    fsSync.closeSync(logFd);
  }
  child.unref();
  await writePidInfo(pidFile, { pid: child.pid, startedAt: new Date().toISOString(), ...meta });
  return child.pid;
}

function parseDurationMs(text, defaultMs) {
  if (text === undefined || text === true) return defaultMs;
  const s = String(text).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/.exec(s);
  if (!m) return defaultMs;
  const n = Number(m[1]);
  const unit = m[2] || "s";
  const mult = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[unit];
  return Math.round(n * mult);
}

// ---------------------------------------------------------------------------
// login (manual or --cookies import)
// ---------------------------------------------------------------------------

async function cmdLogin(args) {
  const cookiesArg = flagValue(args, "--cookies");
  if (!cookiesArg || cookiesArg === true) {
    await import("../scripts/login.js");
    return;
  }
  const { ChatGPTBrowser } = await import("./browser.js");
  const { parseCookieInput, importCookiesToBrowser } = await import("./cookie-import.js");
  let text;
  if (cookiesArg === "-") {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    text = Buffer.concat(chunks).toString("utf8");
  } else {
    text = await fs.readFile(String(cookiesArg), "utf8");
  }
  const cookies = parseCookieInput(text);
  if (!cookies.length) {
    console.error("没有解析到任何 cookie（支持 Cookie 头、cURL、JSON 数组、Netscape cookies.txt）。");
    process.exitCode = 2;
    return;
  }
  const browser = new ChatGPTBrowser();
  try {
    const result = await browser.runExclusive(async () => {
      const page = await browser.page();
      const { imported, names } = await importCookiesToBrowser(browser, cookies);
      await page
        .goto("https://chatgpt.com/", { waitUntil: "domcontentloaded", timeout: 90_000 })
        .catch(() => {});
      await page.waitForTimeout(2500);
      const loginButton = await page
        .locator("button[data-testid='login-button']:visible, button[data-testid='signup-button']:visible")
        .count();
      const composerVisible = await page
        .locator("[data-testid='composer-textarea'], #prompt-textarea, div.ProseMirror[contenteditable='true']")
        .first()
        .isVisible()
        .catch(() => false);
      return { imported, names, signedIn: loginButton === 0 && composerVisible, url: page.url() };
    }, { name: "cli-login-cookies" });
    console.log(`已注入 ${result.imported} 个 cookie：${result.names.slice(0, 12).join(", ")}${result.names.length > 12 ? " …" : ""}`);
    if (result.signedIn) {
      console.log("登录成功：专用浏览器现在处于已登录状态。");
    } else {
      console.log("已注入 cookie，但页面尚未识别为已登录（cookie 可能过期或缺少会话 cookie）。");
      console.log("可再运行 `chatgpt-web-mcp login` 在窗口里手动完成登录。");
      process.exitCode = 1;
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// models / export
// ---------------------------------------------------------------------------

async function cmdModels(args) {
  const { ChatGPTBrowser } = await import("./browser.js");
  const browser = new ChatGPTBrowser();
  try {
    const info = await browser.runExclusive(() => browser.listModels(), { name: "cli-models" });
    if (hasFlag(args, "--json")) {
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    console.log(`current: ${info.current || "(unknown)"}`);
    for (const m of info.models || []) console.log(`- ${m.name || m}`);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

async function cmdExport(args) {
  const { ChatGPTBrowser } = await import("./browser.js");
  const out = flagValue(args, "--out");
  const browser = new ChatGPTBrowser();
  try {
    const result = await browser.runExclusive(
      () => browser.exportConversationMarkdown({ outputPath: out && out !== true ? String(out) : undefined }),
      { name: "cli-export" },
    );
    console.log(`exported: ${result.path}`);
    console.log(`conversation: ${result.conversationId}  turns: ${result.turnCount}`);
  } catch (error) {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// gateway
// ---------------------------------------------------------------------------

async function gatewayRun(args) {
  const { ensureGatewayConfig, createGatewayServer, listenGateway } = await import("./gateway.js");
  const { cfg } = await ensureGatewayConfig();
  const portFlag = flagValue(args, "--port");
  const hostFlag = flagValue(args, "--host");
  const host = hostFlag && hostFlag !== true ? String(hostFlag) : cfg.host || GATEWAY_HOST;
  const port = portFlag && portFlag !== true ? Number(portFlag) : Number(cfg.port) || GATEWAY_PORT;
  const noAuth = hasFlag(args, "--no-auth");
  const gateway = createGatewayServer({
    host,
    port,
    cfg,
    noAuth,
    logger: (line) => console.log(line),
  });
  await listenGateway(gateway);
  await writePidInfo(GATEWAY_PID_FILE, {
    pid: process.pid,
    port,
    host,
    startedAt: new Date().toISOString(),
    kind: "gateway",
  });
  console.log(`[gateway] listening on ${gateway.url}`);
  console.log(`[gateway] openai base_url: ${gateway.url}/v1`);
  console.log(`[gateway] api key: ${cfg.apiKey}`);
  const shutdown = async () => {
    try {
      await new Promise((resolve) => gateway.server.close(resolve));
    } catch {
      /* ignore */
    }
    await removePidInfo(GATEWAY_PID_FILE);
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("uncaughtException", (error) => console.error("[gateway] uncaught", error));
  process.on("unhandledRejection", (error) => console.error("[gateway] unhandled", error));
}

async function gatewayStart(args) {
  const { ensureGatewayConfig } = await import("./gateway.js");
  const { cfg } = await ensureGatewayConfig();
  const portFlag = flagValue(args, "--port");
  const hostFlag = flagValue(args, "--host");
  const host = hostFlag && hostFlag !== true ? String(hostFlag) : cfg.host || GATEWAY_HOST;
  const port = portFlag && portFlag !== true ? Number(portFlag) : Number(cfg.port) || GATEWAY_PORT;
  const noAuth = hasFlag(args, "--no-auth");

  const existing = await readPidInfo(GATEWAY_PID_FILE);
  if (existing) {
    console.log(`gateway already running (pid ${existing.pid}, port ${existing.port || port})`);
    await gatewayStatus(args);
    return;
  }

  const childArgs = ["gateway", "_run", "--port", String(port), "--host", host];
  if (noAuth) childArgs.push("--no-auth");
  const pid = await spawnDaemon({
    args: childArgs,
    logFile: GATEWAY_LOG_FILE,
    pidFile: GATEWAY_PID_FILE,
    meta: { port, host, kind: "gateway" },
  });
  const health = await waitForHealth(`http://127.0.0.1:${port}/health`, 12_000);
  if (!health) {
    console.error("gateway failed to start. Log:");
    console.error(await tailLog(GATEWAY_LOG_FILE));
    process.exitCode = 1;
    return;
  }
  console.log(`Gateway started (pid ${pid})`);
  console.log(`  base_url (OpenAI)    : http://127.0.0.1:${port}/v1`);
  console.log(`  base_url (Anthropic) : http://127.0.0.1:${port}`);
  console.log(`  base_url (Gemini)    : http://127.0.0.1:${port}/v1beta`);
  console.log(`  api_key              : ${noAuth ? "(auth disabled)" : cfg.apiKey}`);
  console.log(`  models               : chatgpt-auto  (+ GET /v1/models for the live list)`);
  console.log(`  log                  : ${GATEWAY_LOG_FILE}`);
  console.log(`  next                 : chatgpt-web-mcp connect codex|claude|opencode`);
}

async function gatewayStatus() {
  const info = await readPidInfo(GATEWAY_PID_FILE);
  if (!info) {
    console.log("gateway: stopped");
    process.exitCode = 1;
    return;
  }
  const port = Number(info.port) || GATEWAY_PORT;
  const health = await fetchJson(`http://127.0.0.1:${port}/health`, 2000);
  console.log(`gateway: running (pid ${info.pid}, port ${port})`);
  if (health) {
    console.log(`health: ${JSON.stringify(health)}`);
  } else {
    console.log("health: unreachable (process exists but /health did not answer)");
  }
}

async function gatewayStop() {
  const info = await readPidInfo(GATEWAY_PID_FILE);
  if (!info) {
    console.log("gateway: not running");
    await removePidInfo(GATEWAY_PID_FILE);
    return;
  }
  try {
    process.kill(info.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  for (let i = 0; i < 20 && pidAlive(info.pid); i += 1) await sleep(150);
  await removePidInfo(GATEWAY_PID_FILE);
  console.log(`gateway stopped (pid ${info.pid})`);
}

async function gatewayKey(args) {
  const { ensureGatewayConfig } = await import("./gateway.js");
  if (hasFlag(args, "--rotate")) {
    const { cfg } = await ensureGatewayConfig({ rotate: true });
    console.log(`api key rotated: ${cfg.apiKey}`);
    console.log("Restart the gateway for the new key to take effect: chatgpt-web-mcp gateway stop && chatgpt-web-mcp gateway start");
    return;
  }
  const { cfg, created } = await ensureGatewayConfig();
  console.log(`${created ? "(new config created) " : ""}api key: ${cfg.apiKey}`);
  console.log(`config file: ${GATEWAY_CONFIG_FILE}`);
}

async function cmdGateway(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "start";
  const subArgs = args[0] && !args[0].startsWith("--") ? args.slice(1) : args;
  if (sub === "start") return gatewayStart(subArgs);
  if (sub === "run" || sub === "foreground") return gatewayRun(subArgs);
  if (sub === "_run") return gatewayRun(subArgs);
  if (sub === "stop") return gatewayStop();
  if (sub === "status") return gatewayStatus();
  if (sub === "key") return gatewayKey(subArgs);
  if (sub === "logs") {
    console.log(await tailLog(GATEWAY_LOG_FILE, 60));
    return;
  }
  if (sub === "help" || sub === "--help") {
    printHelp();
    return;
  }
  console.error(`Unknown gateway subcommand: ${sub}`);
  process.exitCode = 2;
}

// ---------------------------------------------------------------------------
// mcp-http
// ---------------------------------------------------------------------------

async function mcpHttpRun(args) {
  const { ensureMcpHttpConfig, createMcpHttpServer, listenMcpHttp } = await import("./mcp-http.js");
  const { cfg } = await ensureMcpHttpConfig();
  const portFlag = flagValue(args, "--port");
  const hostFlag = flagValue(args, "--host");
  const idleFlag = flagValue(args, "--idle-minutes");
  const host = hostFlag && hostFlag !== true ? String(hostFlag) : MCP_HTTP_HOST;
  const port = portFlag && portFlag !== true ? Number(portFlag) : Number(cfg.port) || MCP_HTTP_PORT;
  const idleMinutes =
    idleFlag && idleFlag !== true ? Number(idleFlag) : Number(cfg.idleMinutes) || MCP_HTTP_IDLE_MINUTES;

  async function shutdown() {
    try {
      await srv.close();
    } catch {
      /* ignore */
    }
    await removePidInfo(MCP_HTTP_PID_FILE);
    process.exit(0);
  }

  const srv = createMcpHttpServer({
    cfg,
    host,
    port,
    idleMinutes,
    logger: (line) => console.log(line),
    onIdleShutdown: () => {
      console.log("[mcp-http] idle timeout reached");
      void shutdown();
    },
  });
  await listenMcpHttp(srv);
  await writePidInfo(MCP_HTTP_PID_FILE, {
    pid: process.pid,
    port,
    host,
    startedAt: new Date().toISOString(),
    kind: "mcp-http",
  });
  console.log(`[mcp-http] listening on http://${host}:${port}/${cfg.pathSecret}/mcp`);
  console.log(`[mcp-http] health: http://${host}:${port}/${cfg.pathSecret}/health`);
  console.log(`[mcp-http] master key: ${cfg.masterKey}`);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("uncaughtException", (error) => console.error("[mcp-http] uncaught", error));
  process.on("unhandledRejection", (error) => console.error("[mcp-http] unhandled", error));
}

async function mcpHttpStart(args) {
  const { ensureMcpHttpConfig } = await import("./mcp-http.js");
  const { cfg, created } = await ensureMcpHttpConfig();
  const portFlag = flagValue(args, "--port");
  const hostFlag = flagValue(args, "--host");
  const idleFlag = flagValue(args, "--idle-minutes");
  const host = hostFlag && hostFlag !== true ? String(hostFlag) : MCP_HTTP_HOST;
  const port = portFlag && portFlag !== true ? Number(portFlag) : Number(cfg.port) || MCP_HTTP_PORT;
  const idleMinutes =
    idleFlag && idleFlag !== true ? Number(idleFlag) : Number(cfg.idleMinutes) || MCP_HTTP_IDLE_MINUTES;

  const existing = await readPidInfo(MCP_HTTP_PID_FILE);
  if (existing) {
    console.log(`mcp-http already running (pid ${existing.pid}, port ${existing.port || port})`);
    await mcpHttpStatus(args);
    return;
  }

  const childArgs = [
    "mcp-http",
    "_run",
    "--port",
    String(port),
    "--host",
    host,
    "--idle-minutes",
    String(idleMinutes),
  ];
  const pid = await spawnDaemon({
    args: childArgs,
    logFile: MCP_HTTP_LOG_FILE,
    pidFile: MCP_HTTP_PID_FILE,
    meta: { port, host, kind: "mcp-http" },
  });
  const health = await waitForHealth(`http://127.0.0.1:${port}/${cfg.pathSecret}/health`, 12_000);
  if (!health) {
    console.error("mcp-http failed to start. Log:");
    console.error(await tailLog(MCP_HTTP_LOG_FILE));
    process.exitCode = 1;
    return;
  }
  console.log(`mcp-http started (pid ${pid})${created ? " — new config created" : ""}`);
  console.log(`  mcp url    : http://127.0.0.1:${port}/${cfg.pathSecret}/mcp`);
  console.log(`  health url : http://127.0.0.1:${port}/${cfg.pathSecret}/health`);
  console.log(`  master key : ${cfg.masterKey}`);
  console.log(`  idle stop  : after ${idleMinutes} min without requests`);
  console.log("  short-lived token: chatgpt-web-mcp mcp-http token --ttl 30m");
}

async function mcpHttpStatus() {
  const info = await readPidInfo(MCP_HTTP_PID_FILE);
  if (!info) {
    console.log("mcp-http: stopped");
    process.exitCode = 1;
    return;
  }
  console.log(`mcp-http: running (pid ${info.pid}, port ${info.port || MCP_HTTP_PORT})`);
  try {
    const raw = await fs.readFile(MCP_HTTP_CONFIG_FILE, "utf8");
    const cfg = JSON.parse(raw);
    const port = Number(info.port) || MCP_HTTP_PORT;
    const health = await fetchJson(`http://127.0.0.1:${port}/${cfg.pathSecret}/health`, 2000);
    console.log(`health: ${health ? JSON.stringify(health) : "unreachable"}`);
  } catch (error) {
    console.log(`health: cannot read config (${error instanceof Error ? error.message : String(error)})`);
  }
}

async function mcpHttpStop() {
  const info = await readPidInfo(MCP_HTTP_PID_FILE);
  if (!info) {
    console.log("mcp-http: not running");
    await removePidInfo(MCP_HTTP_PID_FILE);
    return;
  }
  try {
    process.kill(info.pid, "SIGTERM");
  } catch {
    /* already gone */
  }
  for (let i = 0; i < 20 && pidAlive(info.pid); i += 1) await sleep(150);
  await removePidInfo(MCP_HTTP_PID_FILE);
  console.log(`mcp-http stopped (pid ${info.pid})`);
}

async function mcpHttpToken(args) {
  const { ensureMcpHttpConfig, issueMcpHttpToken } = await import("./mcp-http.js");
  const { cfg } = await ensureMcpHttpConfig();
  const ttlRaw = flagValue(args, "--ttl");
  const ttlMs = parseDurationMs(ttlRaw, 30 * 60_000);
  const scopeRaw = flagValue(args, "--scope");
  const scope = scopeRaw === "readonly" ? "readonly" : "full";
  const { token, payload } = issueMcpHttpToken(cfg, { ttlMs, scope });
  const portFlag = flagValue(args, "--port");
  const port = portFlag && portFlag !== true ? Number(portFlag) : Number(cfg.port) || MCP_HTTP_PORT;
  const url = `http://127.0.0.1:${port}/${cfg.pathSecret}/mcp`;
  if (hasFlag(args, "--json")) {
    console.log(JSON.stringify({ token, scope: payload.scope, jti: payload.jti, exp: payload.exp, url }, null, 2));
    return;
  }
  console.log(`token  : ${token}`);
  console.log(`scope  : ${payload.scope}`);
  console.log(`jti    : ${payload.jti}`);
  console.log(`expires: ${new Date(payload.exp * 1000).toISOString()}`);
  console.log(`url    : ${url}`);
  console.log("");
  console.log("Example (Claude Code / Codex style MCP client):");
  console.log(`  claude mcp add --transport http chatgpt-web ${url} \\`);
  console.log(`    --header "Authorization: Bearer ${token}"`);
  console.log("Revoke early: chatgpt-web-mcp mcp-http revoke <jti>");
}

async function mcpHttpRevoke(args) {
  const { ensureMcpHttpConfig, revokeMcpHttpToken, saveMcpHttpConfig } = await import("./mcp-http.js");
  const jti = args.find((a) => !a.startsWith("--"));
  if (!jti) {
    console.error("usage: chatgpt-web-mcp mcp-http revoke <jti>");
    process.exitCode = 2;
    return;
  }
  const { cfg } = await ensureMcpHttpConfig();
  const total = revokeMcpHttpToken(cfg, jti);
  await saveMcpHttpConfig(cfg);
  console.log(`revoked ${jti} (total revoked: ${total}). Running server picks the change up automatically.`);
}

async function mcpHttpRotate() {
  const { ensureMcpHttpConfig } = await import("./mcp-http.js");
  const { cfg } = await ensureMcpHttpConfig({ rotate: true });
  console.log("All mcp-http secrets rotated:");
  console.log(`  path       : /${cfg.pathSecret}/mcp`);
  console.log(`  master key : ${cfg.masterKey}`);
  console.log("  short-lived tokens issued before the rotation are all invalid now.");
  console.log("  A running server reloads the config on the next request (old URL returns 404).");
}

async function mcpHttpInfo() {
  const { ensureMcpHttpConfig } = await import("./mcp-http.js");
  const { cfg, created } = await ensureMcpHttpConfig();
  console.log(`${created ? "(new config created) " : ""}config: ${MCP_HTTP_CONFIG_FILE}`);
  console.log(`  mcp url    : http://127.0.0.1:${MCP_HTTP_PORT}/${cfg.pathSecret}/mcp`);
  console.log(`  health url : http://127.0.0.1:${MCP_HTTP_PORT}/${cfg.pathSecret}/health`);
  console.log(`  master key : ${cfg.masterKey}`);
  console.log(`  revoked    : ${(cfg.revokedJtis || []).length} token(s)`);
}

async function cmdMcpHttp(args) {
  const sub = args[0] && !args[0].startsWith("--") ? args[0] : "start";
  const subArgs = args[0] && !args[0].startsWith("--") ? args.slice(1) : args;
  if (sub === "start") return mcpHttpStart(subArgs);
  if (sub === "run" || sub === "foreground" || sub === "_run") return mcpHttpRun(subArgs);
  if (sub === "stop") return mcpHttpStop();
  if (sub === "status") return mcpHttpStatus();
  if (sub === "token") return mcpHttpToken(subArgs);
  if (sub === "revoke") return mcpHttpRevoke(subArgs);
  if (sub === "rotate") return mcpHttpRotate();
  if (sub === "info" || sub === "init") return mcpHttpInfo();
  console.error(`Unknown mcp-http subcommand: ${sub}`);
  process.exitCode = 2;
}

// ---------------------------------------------------------------------------
// connect: client config snippets for the local gateway
// ---------------------------------------------------------------------------

const CODEX_BEGIN = "# >>> chatgpt-web-mcp provider begin >>>";
const CODEX_END = "# <<< chatgpt-web-mcp provider end <<<";

function codexBlock(baseUrl, model = "chatgpt-auto") {
  return [
    CODEX_BEGIN,
    "[model_providers.chatgpt-web]",
    'name = "ChatGPT Web (local gateway)"',
    `base_url = "${baseUrl}/v1"`,
    'env_key = "CHATGPT_WEB_GATEWAY_KEY"',
    'wire_api = "responses"',
    "",
    "[profiles.chatgpt-web]",
    'model_provider = "chatgpt-web"',
    `model = "${model}"`,
    CODEX_END,
    "",
  ].join("\n");
}

async function applyCodexConfig(baseUrl, { remove = false } = {}) {
  const target = path.join(os.homedir(), ".codex", "config.toml");
  let existing = "";
  try {
    existing = await fs.readFile(target, "utf8");
  } catch {
    existing = "";
  }
  const cleaned = existing.replace(
    new RegExp(`${CODEX_BEGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${CODEX_END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n?`, "g"),
    "",
  );
  if (remove) {
    if (cleaned !== existing) {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, cleaned, "utf8");
      return { target, changed: true };
    }
    return { target, changed: false };
  }
  if (/^\s*\[(?:model_providers|profiles)\.chatgpt-web\]\s*$/m.test(cleaned)) {
    throw new Error(`${target} already contains a hand-written [model_providers.chatgpt-web] / [profiles.chatgpt-web] section; not overwriting.`);
  }
  const sep = !cleaned ? "" : cleaned.endsWith("\n\n") ? "" : cleaned.endsWith("\n") ? "\n" : "\n\n";
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, `${cleaned}${sep}${codexBlock(baseUrl)}\n`, "utf8");
  return { target, changed: true };
}

async function cmdConnect(args) {
  const { ensureGatewayConfig, ensureGatewayConfig: _e } = await import("./gateway.js");
  const { cfg } = await ensureGatewayConfig();
  const targetArg = args.find((a) => !a.startsWith("--")) || "guide";
  const target = String(targetArg).toLowerCase();
  const port = Number(cfg.port) || GATEWAY_PORT;
  const baseUrl = `http://127.0.0.1:${port}`;
  const v1 = `${baseUrl}/v1`;
  const key = cfg.apiKey;
  const write = hasFlag(args, "--write");
  const remove = hasFlag(args, "--remove");

  if (target === "codex") {
    const block = codexBlock(baseUrl);
    if (write || remove) {
      const res = await applyCodexConfig(baseUrl, { remove });
      console.log(`${remove ? "removed from" : "written to"}: ${res.target}${res.changed ? "" : " (no change)"}`);
      if (!remove) {
        console.log(`Launch with:  $env:CHATGPT_WEB_GATEWAY_KEY="${key}"; codex -p chatgpt-web`);
        console.log("  (bash/zsh): export CHATGPT_WEB_GATEWAY_KEY='" + key + "'; codex -p chatgpt-web");
      }
    } else {
      console.log("# Add to ~/.codex/config.toml (or run: chatgpt-web-mcp connect codex --write):");
      console.log(block);
      console.log(`Then launch:  CHATGPT_WEB_GATEWAY_KEY=${key} codex -p chatgpt-web`);
    }
    return;
  }

  if (target === "claude") {
    console.log("# Claude Code (Anthropic protocol -> local gateway):");
    console.log(`export ANTHROPIC_BASE_URL=${baseUrl}`);
    console.log(`export ANTHROPIC_AUTH_TOKEN=${key}`);
    console.log("export ANTHROPIC_MODEL=chatgpt-auto");
    console.log("claude");
    return;
  }

  if (target === "opencode") {
    console.log("# OpenCode (~/.config/opencode/opencode.json or $OPENCODE_CONFIG):");
    console.log(
      JSON.stringify(
        {
          provider: {
            "chatgpt-web": {
              npm: "@ai-sdk/openai-compatible",
              name: "ChatGPT Web (local gateway)",
              options: { baseURL: v1, apiKey: key },
              models: { "chatgpt-auto": { name: "ChatGPT Web Auto" } },
            },
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  if (target === "gemini") {
    console.log("# Gemini-compatible clients (base url = http://127.0.0.1:" + port + "/v1beta):");
    console.log(`API key (x-goog-api-key): ${key}`);
    console.log(`POST ${baseUrl}/v1beta/models/chatgpt-auto:generateContent`);
    console.log(`POST ${baseUrl}/v1beta/models/chatgpt-auto:streamGenerateContent?alt=sse`);
    return;
  }

  // guide / all
  console.log(`Local gateway base: ${baseUrl}`);
  console.log(`API key: ${key}`);
  console.log("");
  console.log("OpenAI-compatible clients (Cursor, Cherry Studio, Chatbox, LobeChat, Cline, Roo Code):");
  console.log(`  Base URL: ${v1}`);
  console.log(`  API Key : ${key}`);
  console.log(`  Model   : chatgpt-auto   (GET ${v1}/models for the live list)`);
  console.log("");
  console.log("Codex CLI      : chatgpt-web-mcp connect codex --write");
  console.log("Claude Code    : chatgpt-web-mcp connect claude");
  console.log("OpenCode       : chatgpt-web-mcp connect opencode");
  console.log("Gemini clients : chatgpt-web-mcp connect gemini");
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

async function main() {
  if (["help", "--help", "-h"].includes(command)) {
    printHelp();
  } else if (["version", "--version", "-v"].includes(command)) {
    console.log(VERSION);
  } else if (command === "serve") {
    await import("./index.js");
  } else if (command === "login") {
    await cmdLogin(restArgs);
  } else if (command === "status") {
    await import("../scripts/inspect.js");
  } else if (command === "doctor") {
    await import("../scripts/doctor.js");
  } else if (command === "models") {
    await cmdModels(restArgs);
  } else if (command === "export") {
    await cmdExport(restArgs);
  } else if (command === "ask") {
    const { cmdAsk } = await import("./cli-chat.js");
    await cmdAsk(restArgs);
  } else if (command === "chat") {
    const { cmdChat } = await import("./cli-chat.js");
    await cmdChat(restArgs);
  } else if (command === "gateway") {
    await cmdGateway(restArgs);
  } else if (command === "mcp-http") {
    await cmdMcpHttp(restArgs);
  } else if (command === "connect") {
    await cmdConnect(restArgs);
  } else {
    console.error(`Unknown command: ${command}`);
    console.error("Run 'chatgpt-web-mcp help' to see available commands.");
    process.exitCode = 2;
  }
}

await main();