# Changelog

## 1.0.0 — 2026-12-17

Fusion upgrade: ported the architecture and algorithms of the **agx** project
(Gemini Web gateway: `model_bridge.py`, `vertex_gateway.py`, `mcp_http.py`)
onto chatgpt-web-mcp. Existing stdio MCP behaviour and tool names are
unchanged; every addition is additive and introduces **no new npm dependency**.

### Added — Local multi-protocol API gateway (`src/gateway.js`)

- `chatgpt-web-mcp gateway start|stop|status|key|logs` (daemon by default,
  `--foreground` / `gateway run` for foreground).
- Endpoints:
  - `POST /v1/chat/completions` — OpenAI Chat Completions, SSE streaming,
    `reasoning_content`-compatible usage block, `tool_calls`, `stop` sequences,
    `response_format` json_object/json_schema hints.
  - `POST /v1/responses` — OpenAI Responses API for Codex CLI (`response.created`
    → `response.output_text.delta` → `response.output_item.done` → `response.completed`).
  - `POST /v1/messages` + `POST /v1/messages/count_tokens` — Anthropic Messages,
    including `thinking`-friendly text/`tool_use` blocks and the standard
    `message_start` / `content_block_*` / `message_delta` / `message_stop` SSE flow.
  - `POST /v1beta/models/{model}:generateContent` and
    `:streamGenerateContent?alt=sse` — Gemini generateContent with `functionCall` parts.
  - `GET /v1/models`, `GET /v1beta/models`, `GET /health` (`?deep=1` adds browser state).
- Bearer API key auto-generated into `~/.chatgpt-web-mcp/gateway-config.json`
  (0600); accepted via `Authorization: Bearer`, `x-api-key`, `x-goog-api-key` or `?key=`.
  `CHATGPT_WEB_GATEWAY_NO_AUTH=true` disables auth for local debugging only.
- Dynamic model catalog (`GatewayModelCatalog`): `chatgpt-auto` + slugged live
  model names (`chatgpt-gpt-5-6-thinking`, …), cached 10 minutes, resolved via
  `browser.listModels()`.
- `GatewayRuntime.runTurn`: new chat → extreme tier → optional `selectModel` →
  refresh → upload temp media → write compiled prompt → submit and stream.
  Serialized through the same cross-process browser operation lock as MCP tool calls.

### Added — Client tool-call protocol (`src/tool-protocol.js`, `src/prompt-compiler.js`)

- Ported from agx `model_bridge.py`:
  - `normalizeOpenAITools` / `normalizeAnthropicTools` / `normalizeGeminiTools`
    (incl. `tool_choice` auto / required / none / forced function).
  - `buildToolProtocolDirective`: deterministic `<cwm_call_NONCE>` envelope
    instructions injected into the system prompt.
  - `StreamingToolCallParser`: zero-leak incremental parser safe at any chunk
    boundary, multiple concurrent calls, fenced-envelope cleanup.
  - `StopSequenceFilter`, `IncrementalTextTracker` (revised-prefix tolerant
    snapshot diff), `estimateTokens`, `stripBuiltinCodeExecTail`, `detectToolDrift`.
  - `compileOpenAIChatToPrompt`, `compileOpenAIResponsesToPrompt`,
    `compileAnthropicMessagesToPrompt`, `compileGeminiGenerateToPrompt` —
    flatten multi-turn history + tools + attachments into one ChatGPT prompt.
  - Multimodal support: data-URI and https image/file/document blocks become
    temporary upload files; text attachments are inlined.

### Added — Hardened remote MCP over Streamable HTTP (`src/mcp-http.js`)

- `chatgpt-web-mcp mcp-http init|start|stop|status|token|revoke|rotate|info`.
- Stealth path `/<pathSecret>/mcp` (everything else → empty 404).
- Master key or HMAC-SHA256 TTL sub-token `cwm1.<payload>.<sig>`
  (`jti`, `scope: full|readonly`, `iat`, `exp`), constant-time compares.
- Readonly scope rejects mutating MCP tools (`chatgpt_send_message`, …).
- Fail2Ban limiter (5 failures / 5 min → 15 min ban → stealth 404).
- Host + Origin guards (DNS rebinding protection, configurable allow-list).
- Idle auto-shutdown (default 60 min), config hot-reload for revoke/rotate.
- Reuses the shared `createMcpServer` factory (sessionful
  `StreamableHTTPServerTransport` with `Mcp-Session-Id`).

### Added — CLI & login extras (`src/cli.js`, `src/cli-chat.js`, `src/cookie-import.js`)

- `chatgpt-web-mcp ask "<prompt>"` one-shot: `@file` expansion (skips
  `.env`/keys/`id_rsa`/binary/large files), `--file`, `--model`, `--tier`,
  `--thinking`, `--mode`, `--web-search`, `--timeout`, `--json`, `--continue`,
  TTY live streaming.
- `chatgpt-web-mcp chat` interactive REPL with `/new /model /models /tier
  /thinking /mode /status /history /resume /file /files /clear /export /quit`.
- `chatgpt-web-mcp login --cookies <file|->`: parse Cookie header, cURL
  (`-H 'cookie: …'`, `-b …`), JSON array/object, Netscape cookies.txt; inject
  into the dedicated Chrome via CDP `context.addCookies` and verify sign-in.
- `chatgpt-web-mcp models [--json]`, `chatgpt-web-mcp export [--out file]`.
- `chatgpt-web-mcp connect codex|claude|opencode|gemini|guide [--write|--remove]`:
  Codex TOML marker block (`[model_providers.chatgpt-web]` + `[profiles.chatgpt-web]`),
  Claude Code env vars, OpenCode provider JSON, Gemini endpoints.

### Added — MCP server refactor & new tool (`src/server.js`, `src/index.js`)

- All tool registrations moved into `createMcpServer({ browser })`; stdio entry
  (`src/index.js`) and HTTP transport share the identical tool surface.
- New tool `chatgpt_export_markdown`: export the complete current conversation
  transcript as Markdown (default `CONTEXT_ARCHIVE_DIR`, optional `outputPath`).
- Exported `READONLY_TOOLS` set used by the readonly remote-MCP scope.
- Server version bumped to `1.0.0`.

### Changed — `src/browser.js` / `src/config.js`

- `waitForResponse`, `submitPrompt`, `sendMessage` accept an optional
  `onText(fullSnapshot)` live callback, implemented with a single
  `page.exposeFunction("__chatgptMcpStreamText")` bound per page object and a
  mutable listener — used by the gateway to emit SSE deltas. No behaviour change
  when the callback is omitted.
- New `ChatGPTBrowser.exportConversationMarkdown({ outputPath })` method.
- Frozen-upgrade config constants: `GATEWAY_CONFIG_FILE`, `GATEWAY_PID_FILE`,
  `GATEWAY_LOG_FILE`, `GATEWAY_HOST`, `GATEWAY_PORT`, `GATEWAY_TIMEOUT_MS`,
  `GATEWAY_NO_AUTH`, `MCP_HTTP_*`.
- Fixed `chromeExecutableCandidates` to resolve with the *requested* platform's
  path semantics (fixes a pre-existing Windows test failure).

### Fixed — 2026 ChatGPT web layout adaptation (real signed-in page)

- **Merged model picker** (`[data-model-picker-view]`): `listModels`,
  `selectModel`, `listThinkingLevels`, `selectThinkingLevel`,
  `answerTierStatus`, `selectAnswerTier`, `selectExtremeTier` now understand
  the single Radix menu whose simple view holds a model/effort header plus a
  power slider and whose advanced view lists `[role=menuitemradio]` models.
  The implicit "默认" ladder (5 stops across 6.2 Sol / 6.3 Astra) and each
  explicit model's 4-stop ladder (…/极高) are both enumerated with Home /
  ArrowRight and restored to the original index.  Model pills such as
  "6.3 Astra 极高" and placeholders like "选择推理强度" are parsed correctly.
- **Conversation DOM**: `SELECTORS.assistantMessages` adds
  `[data-markdown-text-style='assistant-message']` and `userMessages` adds
  `[data-user-message-bubble='true']`.  The 2026 layout keeps the previous
  conversation rendered but hidden after switching chats, so
  `assistantLocator()`, `userLocator()`, `firstVisible()`, the new-chat blank
  check, the response observer and `renderedConversationMessages()` all ignore
  invisible nodes.  Role/id extraction understands `data-transcript-key`,
  `data-response-body` and `data-chatgpt-search-message-ids`.
- **Streaming/completion detection**: `[data-talvt-turn-state='in_progress']`
  and the `停止` / `Stop` button are treated as "still generating"; the
  MutationObserver watches `data-talvt-turn-state`, `data-final-response` and
  `data-local-conversation-final-assistant` so the completion transition
  triggers an immediate check.
- **New chat flow**: sidebar `新聊天` is a plain `<button>`; navigating back to
  `/` restores the last prompt as a draft, so `clearStaleNewChatDraft()` clears
  it on a blank root before writing a new prompt.
- **Send reliability**: if the user turn is not rendered within a few seconds
  (e.g. the click was swallowed while an attachment was still processing) the
  message is retried once with a real pointer click, guarded by "prompt still
  in composer, nothing generating".
- **Web search**: the `+` capability menu is located inside the composer
  `<form>` (the sidebar's "添加新项目" no longer hijacks the click), its plain
  `<button>` menu rows are recognized, and the enabled chip
  (`button[aria-label='移除 网页搜索']`) is detected as the selected state.
- **REPL**: `chat` now exits cleanly on piped stdin EOF instead of raising an
  unsettled top-level await.

### Fixed

- `scripts/smoke-mcp.js` used `new URL(...).pathname` as a child-process path,
  which produced an invalid `/C:/...` path on Windows; now uses `fileURLToPath`.
- `test/browser.test.js` Windows path assertion accepts both `/` and `\`.

### Tests

- `test/fusion.test.js` — tool protocol, streaming parser, stop filter, delta
  tracker, all four prompt compilers, gateway key/Catalog/TurnStream, cookie
  parsing, MCP HTTP tokens and Fail2Ban.
- `test/gateway.test.js` — real HTTP server with a fake browser: OpenAI chat
  (stream/non-stream/tool_calls), Responses, Anthropic, Gemini, error shapes;
  mcp-http stealth 404 / health / auth / readonly scope / origin guard / ban.
- Full suite: 77 tests passing (`npm test`), `npm run smoke` → `tools=30`.