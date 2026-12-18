# ChatGPT Web MCP

[中文说明](README.md)

An unofficial local MCP server that lets Codex and other MCP clients operate `chatgpt.com` through a dedicated persistent browser profile. It does not use OpenAI's official paid API or require an API key. Messages are sent through the UI; history reads may use the current web session's internal endpoint. It does not read a user's regular browser profile or place login credentials in MCP configuration.

> [!IMPORTANT]
> This project is not affiliated with or endorsed by OpenAI. It depends on the ChatGPT web UI, which may change without notice. Account permissions, region, and workspace policy may also affect behavior. Do not use this project to bypass access controls, usage limits, or safety systems.

## Features

- Create normal and temporary chats and select chat history
- Write prompts, upload explicitly selected files, send messages, and read responses
- Discover models, reasoning levels, and answer tiers from the visible UI
- Keep the dedicated browser and ChatGPT page open between MCP calls
- Serialize browser control across MCP processes and apply conservative delays
- Stop on rate-limit text or non-history HTTP 429; history API 429 does not trip the global breaker or automatically retry that endpoint
- Use the default extreme tier with temporary Pro identity probes disabled by default, avoiding extra temporary chats and test messages
- Rotate conversations before the 40-turn cap, loading older lazy history and archiving the complete transcript first; direct submit calls are rejected at the cap
- Store only sanitized network error metadata

## Requirements

- Node.js 20+
- Google Chrome, Chromium, or Microsoft Edge
- A local stdio MCP client such as Codex
- A ChatGPT account that can be logged in manually

Common browser locations are detected on macOS, Windows, and Linux. Set `CHATGPT_WEB_CHROME` when auto-detection does not find your browser.

## Install

```bash
git clone https://github.com/Goudu666/chatgpt-web-mcp.git
cd chatgpt-web-mcp
npm ci
npm run doctor
npm link
```

Log in through the dedicated browser:

```bash
chatgpt-web-mcp login
```

The browser profile is stored in `~/.chatgpt-web-mcp/chrome-profile` by default. Never commit or share that directory.

Add the server to Codex:

```bash
codex mcp add chatgpt-web -- chatgpt-web-mcp serve
codex mcp get chatgpt-web
```

If the Codex process cannot resolve the linked command, use an absolute project path:

```bash
codex mcp add chatgpt-web -- node /absolute/path/to/chatgpt-web-mcp/src/index.js
```

See the [official OpenAI MCP documentation](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) for Codex MCP configuration concepts.

## CLI

```text
chatgpt-web-mcp serve                        Start the stdio MCP server (default)
chatgpt-web-mcp login [--cookies <file>]     Open the dedicated browser for manual login, or import cookies
chatgpt-web-mcp status                       Inspect local browser state
chatgpt-web-mcp doctor                       Check Node.js, browser detection, and local paths
chatgpt-web-mcp models [--json]              List models available on the account
chatgpt-web-mcp export [--out <file>]        Export the current conversation as Markdown
chatgpt-web-mcp ask "<prompt>" [options]     One-shot prompt (@file, --file, --model, --tier, --json, ...)
chatgpt-web-mcp chat                         Interactive REPL (/help for commands)
chatgpt-web-mcp gateway [start|stop|status|key|logs]   Local multi-protocol HTTP gateway
chatgpt-web-mcp mcp-http [start|stop|status|token|revoke|rotate|info]   Hardened remote MCP
chatgpt-web-mcp connect [codex|claude|opencode|gemini|guide] [--write]  Client config snippets
chatgpt-web-mcp help                         Show command help
```

## v1.0.0 fusion upgrade (inspired by agx)

The same ChatGPT web session can now also act as a model endpoint for any OpenAI / Anthropic / Gemini compatible client.

- **Local HTTP gateway** (`chatgpt-web-mcp gateway start`, default `http://127.0.0.1:18080`):
  `POST /v1/chat/completions` (SSE streaming), `POST /v1/responses` (Codex CLI),
  `POST /v1/messages` and `/v1/messages/count_tokens` (Anthropic / Claude Code),
  `POST /v1beta/models/{model}:generateContent` and `:streamGenerateContent?alt=sse` (Gemini), `GET /v1/models`, `GET /health`.
  Bearer API key in `~/.chatgpt-web-mcp/gateway-config.json` (auto-generated, 0600); `chatgpt-web-mcp gateway key --rotate` to rotate.
  Model ids: `chatgpt-auto` or `chatgpt-<slug>` from the live `GET /v1/models` list. Client-side tools are supported via a deterministic
  `<cwm_call_NONCE>` text envelope converted into `tool_calls` / `tool_use` / `functionCall`; images and files are uploaded as temporary attachments.
  The gateway serializes every turn through the same cross-process browser lock and rate-limit circuit breaker as the MCP tools.
- **Hardened remote MCP over Streamable HTTP** (`chatgpt-web-mcp mcp-http start`, default `127.0.0.1:18088`):
  stealth `/<pathSecret>/mcp` path (everything else is an empty 404), master key or HMAC-SHA256 TTL tokens
  (`cwm1.<payload>.<sig>`, full/readonly scopes), Fail2Ban after 5 failures in 5 min, Host/Origin guards,
  hot-reload of revocations/rotations, and idle auto-shutdown (default 60 min).
  Issue tokens with `chatgpt-web-mcp mcp-http token --ttl 30m [--scope readonly]`.
- **CLI extras**: `ask` one-shot (with `@file` expansion and `--json`), `chat` interactive REPL,
  `login --cookies <file>` (Cookie header / cURL / JSON / Netscape cookies.txt), `models`, `export`,
  `connect codex|claude|opencode|gemini [--write]`.
- **New MCP tool**: `chatgpt_export_markdown`. stdio and HTTP transports share one tool surface (`src/server.js`).
- New modules: `src/tool-protocol.js`, `src/prompt-compiler.js`, `src/gateway.js`, `src/mcp-http.js`,
  `src/cookie-import.js`, `src/cli-chat.js`; tests in `test/fusion.test.js` and `test/gateway.test.js`.
- No new npm dependencies were added.

### 2026 ChatGPT layout adaptation

- **Merged model picker** (`[data-model-picker-view]`): the single Radix menu with a simple view (model/effort header + power slider) and an advanced view (`[role=menuitemradio]` model list) is supported by all model/thinking/tier helpers; both the implicit 5-stop 默认 ladder and each explicit model's 4-stop ladder (…/极高) are enumerated by keyboard and restored afterwards.
- **Message DOM**: assistant answers are read from `[data-markdown-text-style='assistant-message']`, user turns from `[data-user-message-bubble='true']`; completion combines "no visible stop button", "no `[data-talvt-turn-state='in_progress']`" and 2 s of stable text.
- **Hidden previous conversation**: the 2026 layout keeps the previous chat rendered but hidden after switching chats, so every count, blank-page check and observer only considers visible nodes; a restored draft on a blank `/` new chat is cleared before the next automated prompt.
- **Web search**: the `+` capability menu is scoped to the composer `<form>`, its rows are plain `<button>` elements, and the enabled chip is `button[aria-label='移除 网页搜索']`.
- **Send fallback**: if the user turn is not rendered within a few seconds while the prompt is still in the composer and nothing is generating, the send is retried once with a real pointer click.

## Configurable routing policy

Normal requests create a non-temporary chat with the available `极高` tier using `chatgpt_route_new_chat(requestPro=false)`.

**Temporary Pro identity probes are disabled by default** (`CHATGPT_WEB_PROBE_ENABLED=false`). Both `chatgpt_probe_pro_identity` and `requestPro=true` fail before opening a temporary chat or sending a probe; `forceProbe=true` does not bypass the switch. This avoids extra conversations and test requests. Explicitly selecting a Pro option that the UI actually offers is still possible, but actual model routing is not guaranteed.

Set `CHATGPT_WEB_PROBE_ENABLED=true` and restart the MCP server only if an experimental identity probe is needed. The existing experimental route probes the available tier and reads `model_slug`: mini falls back to the default tier, another nonempty slug is classified as `network-verified`, and a missing slug stops the route. **Non-mini does not mean Pro.** The probe does not force a Pro selection; its tool name and `requestPro` parameter remain for compatibility.

When enabled, a reliable probe result is reused while the same browser and page stay open, with a three-hour grace period after a detected close. Normal MCP calls only disconnect local control, so they do not start that timer. With probing disabled, cache expiry never triggers a probe or requires a new login.

These values can be changed without editing source code:

| Variable | Default |
| --- | --- |
| `CHATGPT_WEB_PROBE_ENABLED` | `false` |
| `CHATGPT_WEB_DEFAULT_TIER` | `极高` |
| `CHATGPT_WEB_PRO_TIER` | `Pro` |
| `CHATGPT_WEB_PROBE_PROMPT` | `你是什么模型？` |
| `CHATGPT_WEB_PROBE_ACCEPT_ID` | `gpt-5.6-pro` |
| `CHATGPT_WEB_PROBE_FALLBACK_ID` | `gpt-5.5-mini` |
| `CHATGPT_WEB_PROBE_ACCEPT_PATTERN` | GPT-5.6 Pro regular expression |
| `CHATGPT_WEB_PROBE_FALLBACK_PATTERN` | GPT-5.5 mini regular expression |
| `CHATGPT_WEB_PRO_RECHECK_AFTER_CLOSE_MS` | `10800000` (3 hours) |
| `CHATGPT_WEB_MAX_CONVERSATION_TURNS` | `40` |
| `CHATGPT_WEB_CONTEXT_ARCHIVE_DIR` | `~/.chatgpt-web-mcp/conversation-context` |

See [.env.example](.env.example). The project does not automatically load `.env`; inject variables through the MCP client, shell, or operating system.

## Optional refresh before a new chat

`CHATGPT_WEB_REFRESH_BEFORE_NEW_CHAT=false` by default. Set it to `true` and restart the MCP server to check drafts/attachments, reload the current page, then open a new chat through the UI. A failed reload or rate limit stops the operation without retrying.

This is separate from the existing refresh before sending. Enabling both usually means two reloads for a new-chat send, increasing requests and latency. This option is for stale-page troubleshooting, **not rate-limit prevention**. Small successful trials do not establish that another reload reduces rate limits. The browser and its page still remain open.

## Rate-limit policy and five-second defaults

- Page interactions: at least 1 second apart
- High-level site actions: at least 5 seconds apart
- Message sends: at least 5 seconds apart (`CHATGPT_WEB_SEND_INTERVAL_MS=5000`)
- Conversation changes: at least 5 seconds apart (`CHATGPT_WEB_CONVERSATION_CHANGE_INTERVAL_MS=5000`)
- Conversation changes after a completed answer: at least 5 seconds (`CHATGPT_WEB_POST_RESPONSE_CONVERSATION_COOLDOWN_MS=5000`)
- After initially opening ChatGPT: 6 seconds (`CHATGPT_WEB_PAGE_STARTUP_DELAY_MS=6000`)
- First site action after clearing a breaker: 5 minutes
- Independent history quiet period after a history rate limit: 5 minutes

**Five seconds is a minimum interval, not an operation duration or a guarantee against rate limits or account restrictions.** Loading, UI interactions, generation, and other waits add to it; messages are not sent concurrently. Existing client environment overrides still win: an explicit `30000` remains 30 seconds after upgrading. Increase the three intervals to `30000` if needed; stop instead of repeatedly retrying when a warning appears.

The five-minute breaker recovery and history quiet period are unchanged. The server does not automatically clear the breaker, dismiss warnings, retry HTTP 429, or close the persistent browser. History API 429 alone does not trip the global breaker: browser responses remain in the diagnostic log, and an unsuccessful direct history read uses the existing page-transcript fallback without retrying that endpoint. Explicit page-visible rate-limit warnings still stop operations. Missing observed API headers no longer cause another conversation page to open just for authentication priming.

The PR's stale-owner cleanup is preserved: when the recorded MCP process has exited, a subsequent operation automatically clears its generation marker. This rule does not clear markers with a live or missing owner PID, clear a rate-limit breaker, or close the browser.

## Privacy and limitations

- Login state, runtime state, and sanitized diagnostics live under `~/.chatgpt-web-mcp` by default.
- Upload tools only accept explicit absolute file paths.
- Diagnostics omit query strings, cookies, request and response bodies, and conversation identifiers.
- Response waiting uses in-page mutation events rather than page polling.
- Failed in-page navigation stops instead of repeatedly reloading ChatGPT.
- The ChatGPT web UI is not a stable API and selectors may require maintenance.
- Before automatic conversation rotation, the complete transcript (including older lazy-loaded messages) is written as a `0600` Markdown archive; use `chatgpt_archive_conversation` for explicit persistence.
- Neither a model's self-description nor its network label independently proves the serving model; a non-mini label is not a Pro guarantee.

## Development

```bash
npm ci
npm test
npm run smoke
npm pack --dry-run
```

CI performs offline unit tests and package checks only. It never logs in to ChatGPT or sends live requests. See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
