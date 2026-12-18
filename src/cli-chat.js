// One-shot CLI `ask` + interactive REPL `chat` (agx-style terminal UX).
// Both reuse the persistent dedicated browser session through ChatGPTBrowser.

import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";

import { ChatGPTBrowser } from "./browser.js";
import { CONTEXT_ARCHIVE_DIR, DEFAULT_ANSWER_TIER, RESPONSE_TIMEOUT_MS } from "./config.js";
import { userFacingError } from "./errors.js";
import { IncrementalTextTracker, estimateTokens } from "./tool-protocol.js";

const MAX_AT_FILE_BYTES = 64 * 1024;
const MAX_AT_FILES = 8;
const SENSITIVE_NAMES = new Set([
  ".env",
  "id_rsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
  "credentials.json",
  "auth.json",
]);

/** Parse tiny argv list for a subcommand. */
export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      let key;
      let value;
      if (eq !== -1) {
        key = token.slice(2, eq);
        value = token.slice(eq + 1);
      } else {
        key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      if (flags[key] === undefined) flags[key] = value;
      else if (Array.isArray(flags[key])) flags[key].push(value);
      else flags[key] = [flags[key], value];
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

export function flagList(flags, name) {
  const v = flags[name];
  if (v === undefined || v === true) return [];
  return Array.isArray(v) ? v : [v];
}

export function flagNumber(flags, name, fallback = null) {
  const v = flags[name];
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function expandAtReferences(prompt) {
  const attachments = [];
  const referenced = [];
  const re = /(^|\s)@("[^"]+"|\S+)/g;
  let match;
  while ((match = re.exec(prompt)) !== null) {
    if (attachments.length >= MAX_AT_FILES) break;
    let rawRef = match[2];
    if (rawRef.startsWith('"') && rawRef.endsWith('"')) rawRef = rawRef.slice(1, -1);
    if (!rawRef) continue;
    const abs = path.resolve(rawRef);
    const base = path.basename(abs).toLowerCase();
    if (SENSITIVE_NAMES.has(base) || /(^|[\\/])\.ssh[\\/]/.test(abs) || /\.(pem|key|p12|pfx)$/i.test(abs)) {
      continue;
    }
    let stat;
    try {
      stat = await fs.stat(abs);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_AT_FILE_BYTES) continue;
    let text;
    try {
      text = await fs.readFile(abs, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue; // binary file
    attachments.push({ path: abs, text, size: stat.size });
    referenced.push(rawRef);
  }
  if (!attachments.length) return { prompt, attachments, referenced };
  const cleaned = prompt.replace(/(^|\s)@(?:"[^"]+"|\S+)/g, (whole, lead, ref) => {
    const bare = String(ref || "").replace(/^"|"$/g, "");
    return referenced.includes(bare) ? `${lead}` : whole;
  }).replace(/\s{2,}/g, " ").trim();
  const extra = attachments
    .map((a) => `[Attached File: ${a.path}]\n${a.text}`)
    .join("\n\n");
  return { prompt: cleaned ? `${cleaned}\n\n${extra}` : extra, attachments, referenced };
}

function printErrorAndSetExit(error) {
  console.error(`error: ${userFacingError(error).error || String(error)}`);
  process.exitCode = 1;
}

// ---------------------------------------------------------------------------
// `ask` — one-shot prompt
// ---------------------------------------------------------------------------

export async function cmdAsk(args) {
  const { positional, flags } = parseArgs(args);
  let prompt = positional.join(" ").trim();
  if (!prompt) {
    console.error('Usage: chatgpt-web-mcp ask "<prompt>" [--file <path>]... [--model <name>] [--tier <name>] [--thinking <level>] [--web-search] [--json] [--continue] [--timeout <ms>]');
    process.exitCode = 2;
    return;
  }

  const expanded = await expandAtReferences(prompt);
  prompt = expanded.prompt;

  const files = flagList(flags, "file").map((p) => path.resolve(String(p)));
  const model = flags.model && flags.model !== true ? String(flags.model) : undefined;
  const tier = flags.tier && flags.tier !== true ? String(flags.tier) : undefined;
  const thinkingLevel =
    flags.thinking && flags.thinking !== true ? String(flags.thinking) : undefined;
  const mode = flags.mode && flags.mode !== true ? String(flags.mode) : undefined;
  const webSearch = Boolean(flags["web-search"]);
  const continueChat = Boolean(flags.continue);
  const asJson = Boolean(flags.json);
  const timeoutMs = flagNumber(flags, "timeout", RESPONSE_TIMEOUT_MS);

  const browser = new ChatGPTBrowser();
  const tracker = new IncrementalTextTracker();
  const streamOut = !asJson && Boolean(process.stdout.isTTY);

  try {
    const result = await browser.runExclusive(
      () =>
        browser.sendMessage({
          prompt,
          files,
          webSearch,
          mode,
          model,
          thinkingLevel,
          answerTier: tier,
          newChat: !continueChat,
          wait: true,
          timeoutMs,
          onText: (snapshot) => {
            if (!streamOut) return;
            const delta = tracker.next(snapshot);
            if (delta) process.stdout.write(delta);
          },
        }),
      { name: "cli-ask" },
    );
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            response: result.response,
            conversationId: result.conversationId || null,
            url: result.url || null,
            model: result.model || model || null,
            answerTier: result.answerTier || tier || null,
            elapsedMs: result.elapsedMs ?? null,
          },
          null,
          2,
        ),
      );
    } else if (streamOut) {
      process.stdout.write("\n");
    } else {
      process.stdout.write(`${result.response || ""}\n`);
    }
  } catch (error) {
    printErrorAndSetExit(error);
  } finally {
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// `chat` — interactive REPL
// ---------------------------------------------------------------------------

function printChatHelp() {
  console.log(`Commands:
  /help                 show this help
  /new [temporary]      start a new conversation
  /model [name]         show or set model (applies to next message)
  /models               list account models
  /tier [name]          show or set answer tier (default ${DEFAULT_ANSWER_TIER})
  /thinking [level]     show or set thinking level
  /mode [name]          show or set page mode
  /status               show browser/session status
  /history [query]      list visible history links
  /resume <id|title>    open a history conversation
  /file <abs path>      attach a file to the next message
  /files                show pending attachments
  /clear                clear pending attachments
  /export [abs path]    export current conversation as Markdown
  /quit                 exit

Type a normal line to send it. Ctrl+C also exits.`);
}

export async function cmdChat(args) {
  const { flags } = parseArgs(args);
  const browser = new ChatGPTBrowser();
  const state = {
    model: flags.model && flags.model !== true ? String(flags.model) : null,
    thinkingLevel: flags.thinking && flags.thinking !== true ? String(flags.thinking) : null,
    tier: flags.tier && flags.tier !== true ? String(flags.tier) : null,
    mode: flags.mode && flags.mode !== true ? String(flags.mode) : null,
    pendingFiles: [],
    conversationStarted: false,
    lastConversationId: null,
  };
  const tracker = new IncrementalTextTracker();

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: Boolean(process.stdin.isTTY),
    prompt: "chatgpt> ",
  });

  let closing = false;
  const closeAll = async (code = 0) => {
    if (closing) return;
    closing = true;
    rl.close();
    await browser.close().catch(() => {});
    process.exit(code);
  };
  rl.on("SIGINT", () => {
    void closeAll(0);
  });

  // Resolve `null` on EOF/close as well: when stdin is piped the `line`
  // event never fires after the last line, and "close" may already have
  // been emitted while a previous prompt was still being answered.  Both
  // cases must resolve instead of leaving the promise pending forever.
  let rlClosed = false;
  rl.on("close", () => {
    rlClosed = true;
  });
  const question = () =>
    new Promise((resolve) => {
      if (rlClosed) {
        resolve(null);
        return;
      }
      const onLine = (line) => {
        rl.off("close", onClose);
        resolve(line);
      };
      const onClose = () => {
        rl.off("line", onLine);
        resolve(null);
      };
      rl.once("line", onLine);
      rl.once("close", onClose);
    });

  console.log("chatgpt-web-mcp interactive chat — type /help for commands, /quit to exit.");
  rl.prompt();

  while (!closing) {
    if (!process.stdin.isTTY) {
      // Piped stdin: read all remaining lines as individual prompts.
      const line = await question().catch(() => null);
      if (line === null) break;
      if (await handleLine(line)) break;
      continue;
    }
    const line = await question().catch(() => null);
    if (line === null) break;
    const shouldExit = await handleLine(line);
    if (shouldExit) break;
    if (!closing) rl.prompt();
  }
  await closeAll(0);

  async function handleLine(line) {
    const trimmed = String(line || "").trim();
    if (!trimmed) return false;
    if (trimmed.startsWith("/")) {
      return handleSlash(trimmed);
    }
    if (!trimmed && !state.pendingFiles.length) return false;

    tracker.reset();
    const files = [...state.pendingFiles];
    state.pendingFiles = [];
    const firstMessage = !state.conversationStarted;
    process.stdout.write("assistant> ");
    try {
      const result = await browser.runExclusive(
        () =>
          browser.sendMessage({
            prompt: trimmed,
            files,
            model: state.model || undefined,
            thinkingLevel: state.thinkingLevel || undefined,
            answerTier: state.tier || undefined,
            mode: state.mode || undefined,
            newChat: firstMessage,
            wait: true,
            timeoutMs: RESPONSE_TIMEOUT_MS,
            onText: (snapshot) => {
              const delta = tracker.next(snapshot);
              if (delta) process.stdout.write(delta);
            },
          }),
        { name: "cli-chat-message" },
      );
      state.conversationStarted = true;
      state.lastConversationId = result.conversationId || state.lastConversationId;
      if (!result.response) process.stdout.write("(empty response)");
      process.stdout.write("\n");
    } catch (error) {
      process.stdout.write("\n");
      console.error(`error: ${userFacingError(error).error || String(error)}`);
    }
    return false;
  }

  async function handleSlash(line) {
    const [command, ...rest] = line.split(/\s+/);
    const arg = rest.join(" ").trim();
    switch (command) {
      case "/help":
      case "/?":
        printChatHelp();
        return false;
      case "/quit":
      case "/exit":
        await closeAll(0);
        return true;
      case "/new":
        state.conversationStarted = false;
        console.log("Next message will start a new conversation.");
        return false;
      case "/model":
        if (arg) {
          state.model = arg;
          console.log(`model for next message: ${arg}`);
        } else {
          console.log(`model: ${state.model || "(page default)"}`);
          try {
            const info = await browser.runExclusive(() => browser.listModels(), { name: "cli-chat-models" });
            console.log(`models: ${(info.models || []).map((m) => m.name || m).join(" | ") || "(none)"}`);
          } catch (error) {
            console.error(`error: ${userFacingError(error).error || String(error)}`);
          }
        }
        return false;
      case "/models":
        try {
          const info = await browser.runExclusive(() => browser.listModels(), { name: "cli-chat-models" });
          console.log(`current: ${info.current || "(unknown)"}`);
          for (const m of info.models || []) console.log(`- ${m.name || m}`);
        } catch (error) {
          console.error(`error: ${userFacingError(error).error || String(error)}`);
        }
        return false;
      case "/tier":
        if (arg) {
          state.tier = arg;
          console.log(`answer tier for next message: ${arg}`);
        } else {
          console.log(`answer tier: ${state.tier || "(page default / selectExtremeTier)"}`);
        }
        return false;
      case "/thinking":
        if (arg) {
          state.thinkingLevel = arg;
          console.log(`thinking level for next message: ${arg}`);
        } else {
          console.log(`thinking level: ${state.thinkingLevel || "(page default)"}`);
        }
        return false;
      case "/mode":
        if (arg) {
          state.mode = arg;
          console.log(`mode for next message: ${arg}`);
        } else {
          console.log(`mode: ${state.mode || "(page default)"}`);
        }
        return false;
      case "/status":
        try {
          const status = await browser.runExclusive(() => browser.status({ includeSettings: false }), {
            name: "cli-chat-status",
          });
          console.log(JSON.stringify(status, null, 2));
        } catch (error) {
          console.error(`error: ${userFacingError(error).error || String(error)}`);
        }
        return false;
      case "/history":
        try {
          const history = await browser.runExclusive(
            () => browser.listHistory({ query: arg || undefined, limit: 20 }),
            { name: "cli-chat-history" },
          );
          for (const item of history.items || history.results || []) {
            console.log(`- ${item.title || "(untitled)"}  [${item.conversationId || item.href || ""}]`);
          }
        } catch (error) {
          console.error(`error: ${userFacingError(error).error || String(error)}`);
        }
        return false;
      case "/resume":
        if (!arg) {
          console.log("usage: /resume <conversationId | /c/... URL | title>");
          return false;
        }
        try {
          const result = await browser.runExclusive(
            () =>
              browser.selectHistory(
                arg.startsWith("/c/") || arg.startsWith("http")
                  ? { url: arg }
                  : { conversationId: arg },
              ),
            { name: "cli-chat-resume" },
          );
          state.conversationStarted = true;
          state.lastConversationId = result.conversationId || arg;
          console.log(`resumed: ${result.title || result.conversationId || arg}`);
          if (result.response) console.log(`\nlast response:\n${result.response}\n`);
        } catch (error) {
          console.error(`error: ${userFacingError(error).error || String(error)}`);
        }
        return false;
      case "/file": {
        if (!arg) {
          console.log("usage: /file <absolute path>");
          return false;
        }
        const abs = path.resolve(arg);
        try {
          const stat = await fs.stat(abs);
          if (!stat.isFile()) throw new Error("not a file");
          state.pendingFiles.push(abs);
          console.log(`attached (${state.pendingFiles.length}): ${abs}`);
        } catch (error) {
          console.error(`cannot attach ${abs}: ${userFacingError(error).error || String(error)}`);
        }
        return false;
      }
      case "/files":
        if (!state.pendingFiles.length) console.log("(no pending attachments)");
        else state.pendingFiles.forEach((f, i) => console.log(`${i + 1}. ${f}`));
        return false;
      case "/clear":
        state.pendingFiles = [];
        console.log("pending attachments cleared.");
        return false;
      case "/export":
        try {
          const result = await browser.runExclusive(
            () => browser.exportConversationMarkdown({ outputPath: arg || undefined }),
            { name: "cli-chat-export" },
          );
          console.log(`exported: ${result.path} (${result.turnCount} turns)`);
        } catch (error) {
          console.error(`error: ${userFacingError(error).error || String(error)}`);
        }
        return false;
      default:
        console.log(`unknown command: ${command} (try /help)`);
        return false;
    }
  }
}