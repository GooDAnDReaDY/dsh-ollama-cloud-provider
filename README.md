# 📦 @goodandready/dsh-ollama-cloud-provider

<div align="center">

<h3>Ollama Cloud LLM Provider for DeepSeek Harness</h3>

<p>
  <a href="https://goodandready.app/"><img src="https://img.shields.io/badge/🌐_DSH_Hub-goodandready.app-ff4500.svg?style=for-the-badge&labelColor=1a1a2e" alt="GoodAndReady Showcase"></a>
  <a href="https://www.npmjs.com/package/@goodandready/dsh-ollama-cloud-provider"><img src="https://img.shields.io/npm/v/@goodandready/dsh-ollama-cloud-provider?style=for-the-badge&color=crimson&logo=npm" alt="npm version"></a>
  <a href="https://github.com/GooDAnDReaDY/dsh-ollama-cloud-provider/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="License"></a>
</p>

</div>

<table align="center">
  <tr>
    <td align="center">
      ⭐ <strong>If you like this plugin, please star it on GitHub</strong> — it shows me that the plugin is useful to you and motivates me to keep developing it.
      <br><br>
      🐛 <strong>If you find a bug or would like to request a feature</strong>, open a GitHub issue in any language — I will review your proposal and implement useful suggestions in a future plugin version.
    </td>
  </tr>
</table>

---

Ollama Cloud provider plugin for [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (dsh).

It registers one native LLM route, `ollama-cloud`, served by `https://ollama.com`, with two wire protocols:

| Transport | Endpoint | When |
|---|---|---|
| `native` (default) | `POST /api/chat` | thinking, tool calls, usage counters |
| `openai-chat` | `POST /v1/chat/completions` | OpenAI-compatible deployments and fallback |

Requests resolve the key per call, so a changed credential reaches the next request without a restart.

## Web search and fetch

When the `web` service is present, the plugin registers Ollama Cloud as both a
search and a fetch provider (`id: ollama-cloud`). It calls
`POST <apiBase>/api/web_search` and `POST <apiBase>/api/web_fetch` with the same
credential reference as chat. Requests fail closed on redirects, retry one
transport/timeout failure, cap search results at 10 and fetched text at 256 KiB.
Repeated searches and fetches use a bounded in-memory TTL cache (100 entries per
provider; 600 s search / 900 s fetch by default, `webCacheTtlSec: 0` disables)
with single-flight deduplication, a `fresh: true` bypass, and
`webSearchCalls` / `webFetchCalls` / `webCacheHits` counters in `/status` and
`/analytics`; failed requests and invalid URLs are never cached (#199).

Select it in the profile:

```yaml
- id: web
  config:
    searchProvider: ollama-cloud
    fetchProvider: ollama-cloud
```

## Architecture

```mermaid
graph LR
    subgraph DSH["DeepSeek Harness Core"]
        Agent["DSH Agent / Chat"]
        Creds["Credentials / launch env"]
    end

    subgraph Plugin["dsh-ollama-cloud-provider"]
        Router{"Route: ollama-cloud"}
        Pool["Account pool<br/>rotation, cooldowns, sticky"]
        Catalog["Live catalog<br/>/v1/models + /api/tags"]
        Usage["Balance & usage<br/>/api/balance + /api/usage"]

        subgraph Transports["Wire protocols"]
            T1["Native /api/chat (NDJSON)"]
            T2["OpenAI /v1/chat/completions (SSE)"]
        end
    end

    subgraph Ollama["Ollama Cloud"]
        Chat["ollama.com/api/chat"]
        OpenAI["ollama.com/v1/chat/completions"]
        Billing["/api/balance, /api/usage"]
    end

    Agent --> Router
    Creds -.-> Pool
    Router --> Pool
    Pool --> Transports
    T1 --> Chat
    T2 --> OpenAI
    Catalog --> Router
    Usage --> Billing
```

## Features

- **Two wire transports** chosen per model: the native Ollama API (NDJSON) and the OpenAI-compatible gateway (SSE).
- **Text, thinking, tool calls, images, usage and finish reasons** on both transports.
- **Unique tool-call IDs** minted across steps and turns, preventing session log collisions when upstream omits an id.
- **Live catalog** from `GET /v1/models`, enriched with capability flags from `GET /api/tags`.
- **Accurate limits** for the dsh picker: context window, input modalities, reasoning levels and their default, tool support, and API visibility.
- **Balance and usage** from the official `/api/balance` and `/api/usage` endpoints: included credits, purchased credits, 24-hour / 7-day / 30-day spend, and spend by model.
- **Multi-account rotation** before any content is streamed: 401/403/429 and quota rejections mark a key and retry with the next one. Cooldowns persist across restarts.
- **Model-scoped marks**: an unsupported model or a per-model quota rejection marks only that key+model for five minutes; other and free models keep using the account.
- **Sticky accounts** per conversation, plus model → account glob rules.
- **Split stream timeouts**: `firstChunkTimeoutMs` bounds the first response event and allows account rotation; `idleChunkTimeoutMs` stops a stalled stream after it started without replaying it; `maxAttemptTimeoutMs` caps a whole attempt.
- **Per-account concurrency limiter**: `maxConcurrentPerAccount` spreads parallel requests to free accounts, queues excess requests FIFO with cancellation and exposes `inFlight`/`queued` counters in `/state` and `/status`.
- **Upstream circuit breaker**: opens after consecutive 502/503/504/network/timeout failures, allows one half-open probe and fails fast with a retry hint; strict `Retry-After` (seconds or HTTP date) drives retries and cooldowns with a cap and ±15% jitter.
- **Tool-call repair**: deterministic normalization of malformed tool-call arguments (markdown fences, trailing commas, raw newlines, double serialization) before events reach DSH. Valid JSON takes the zero-repair fast path; max-tokens truncation is never completed and `repairedToolCalls` is logged to the request log (#197).
- **Adaptive account health**: optional `routingStrategy: adaptive` scores accounts by decayed error rate and TTFT; cold-start accounts stay neutral, explicit model rules and healthy sticky sessions keep priority, and per-account health is exposed in `/status` (#190).
- **Model fallback chains**: `fallbackChains` rules (`pattern → fallbacks`) switch to the next model only before streaming starts when every account for the primary model is exhausted (429/503/504/408, model quota, unsupported model). Up to 3 switches per turn, de-duplicated models, vision/tool compatibility checks, and `requestedModel`/`servedModel`/`fallbackReason` in the request log (#189).
- **Account diagnostics**: `POST /dsh-ollama/accounts/probe` checks all keys with bounded concurrency and an 8-second timeout, never returns keys or raw headers, and powers the Settings **Check all accounts** table; `POST /dsh-ollama/cooldowns/reset` accepts `{ accountId }` for one-account resets (#191).
- **Context auto-calibration**: context-length rejections are classified, the factual ceiling is extracted and stored as `calibratedContextWindow` for 7 days in the catalog cache, and one safe pre-response retry lowers `num_ctx`; messages are never trimmed and prompt-too-long returns a clear error (#204).
- **Automatic transport fallback**: optional `autoTransportFallback` retries once on the other wire transport before streaming when an inherited transport fails with 500/502/422 or `MALFORMED_RESPONSE`, records `transportUsed` / `transportFallback` in the request log, and remembers the working `(model, transport)` pair for 30 minutes; explicit per-model transports are never overridden (#206).
- **Model ping**: `POST /dsh-ollama/models/ping`, `/ollama ping <model>` and a **Test** button in the Models card send a minimal request (`max_tokens: 16`, reasoning off, 15 s timeout) with single-flight and a 3-second per-model rate limit, returning `accountLabel`, `transport`, `ttftMs`, `totalMs`, `httpStatus` and a sanitized error summary; ping entries are marked `isProbe: true` and excluded from heatmap analytics (#208).
- **Sanitized diagnostics**: `GET /dsh-ollama/diagnostics`, `/ollama diag` and **Copy diagnostics** produce an allowlisted ≤32 KiB report with versions, runtime/circuit/cooldown/catalog state and the last 10 request metadata rows, after double-pass masking of tokens, headers, local paths and private IPs (#209).
- **Config portability**: `GET /dsh-ollama/config/export` and `POST /dsh-ollama/config/import` (with `dryRun` preview) move an allowlisted JSON document without any API keys, tokens or local paths; import maps `accountRules` by existing account labels, validates URLs through the SSRF checker, drops secrets/unknown fields, rejects `__proto__`/`constructor`/`prototype`, and enforces a 128 KiB body limit (#202).
- **Web search/fetch cache**: bounded per-provider in-memory TTL cache with single-flight, `fresh: true` bypass and `webSearchCalls`/`webFetchCalls`/`webCacheHits` counters; errors and invalid URLs are never cached (#199).
- **Smart tool budgeting**: `toolPriorityPatterns` and `toolExcludePatterns` select tools before the 128 cap while protecting core harness tools; request-log/state/status expose `toolsTotal`, `toolsSent`, `toolsDroppedCount`, `toolsDroppedSample`, and Settings shows a compact dropped-tools badge (#195).
- **Model pinning and filtering**: `pinnedModels` sort first, `hiddenModels` disappear from the picker but remain resolvable by direct id/fallback chains; Settings adds Pin/Hide actions, search and All/Pinned/Coding/Vision/Thinking/Tools/128k+/Hidden filters (#198).
- **Budget guardrails**: `budgetGuardrails` warns once per day/session at configurable token/spend thresholds and can block a request before the network call with a structured estimated-cost error; editable in the Quota card (#192).
- **Hybrid cloud + local pool**: additional accounts can be `kind: local` with their own `apiBase` and optional key, `fallbackOnly` routing, short-timeout `/api/tags` discovery (`local/` model prefix), cloud-503 fallback, and zero-cost/local accounting; link-local, metadata, embedded-credential and non-HTTP URLs stay blocked (#193).
- **Price estimates** from the published Ollama pricing table, including off-peak rates, with per-model overrides.
- **Browser UI**:
  - **Settings → Ollama Cloud**: key, balance, accounts, rules, model allowlist, per-model transport, connection settings.
  - **Sidebar quota card** (off by default, and it does not poll `/state` while disabled): a ring with the highest used window and rows with remaining credits or legacy windows; an optional `planLabel` is shown next to the provider name.
  - **Center quota panel**: spend windows, spend by model, accounts, routing trace, usage analytics and a request heatmap.
- **`/ollama` command** for status, usage, balance, accounts, models, rules, `test [model]`, `ping <model>` and `diag`.
- **TUI settings section** for terminal profiles.
- **One-click plugin update** in Settings → Ollama Cloud; resolves the target profile through `DSH_PROFILE_DIR`, `DSH_HOME` or `~/.dsh` and refuses installs when the profile name and directory conflict.

## Requirements

- **DeepSeek Harness**: `0.2.0-rc.2 || >=0.2.1-rc.2 <0.2.3-0 || >=0.2.2-0 <0.2.3-0 || >=0.3.0-alpha.1 <0.4.0-0 || >=0.2.3-0 <0.2.4-0 || >=0.4.0-rc.1 <0.5.0-0` (desktop and web profiles).
- **Node.js**: `>=22.0.0`.
- **Ollama Cloud Account**: one or more active API keys from Ollama Cloud or a compatible proxy endpoint.

## Install

Install the published package from the registry:

```bash
dsh plugin --profile web add @goodandready/dsh-ollama-cloud-provider@0.1.51
# DSH Desktop:
dsh plugin --profile desktop add @goodandready/dsh-ollama-cloud-provider@0.1.51
```

Restart dsh (or DSH Desktop), then pick **Ollama Cloud** in the model picker.

The exact registry version is the supported installation source. Build and pack from source only
when developing the plugin itself; see [Development](#development).

## Configure

```yaml
- id: llm-ollama-cloud
  name: "@goodandready/dsh-ollama-cloud-provider"
  config:
    apiKeyEnv: OLLAMA_API_KEY      # default
    # apiKey: ...                  # composition only, never commit
    transport: native              # native | openai-chat
    autoTransportFallback: false   # retry once on the other transport pre-response
    requestTimeoutMs: 300000
    streamIdleTimeoutMs: 300000
    visibleModels: []
    modelTransports: {}
    # pinnedModels: [gpt-oss:120b]
    # hiddenModels: [tiny:1b]
    # toolPriorityPatterns: [mcp__critical__*]
    # toolExcludePatterns: [mcp__noisy__*]
    # webCacheTtlSec: 600            # 0 disables web cache
    # budgetGuardrails:
    #   warnQuotaPercent: 80
    #   dailyTokenLimit: null
    #   dailySpendUsdLimit: null
    #   sessionTokenLimit: null
    #   hardLimitAction: warn       # warn | block
    # contextWindowOverrides: { "model-id": 131072 }
    # maxOutputTokens: 32768
    accounts:
      - label: Work
        apiKeyEnv: OLLAMA_API_KEY_2
      # - label: Local
      #   kind: local
      #   apiBase: http://127.0.0.1:11434
      #   fallbackOnly: true
    activeAccount: ''              # label or credential name to pin
    stickySession: true
    routingStrategy: ordered       # ordered | adaptive
    # fallbackChains:
    #   - pattern: "qwen3-coder*"
    #     fallbacks: [deepseek-v3.2]
    #     enabled: true
    showSidebarQuota: false
    planLabel: ''                  # optional, e.g. PRO
```

Every field except `apiKey` is volatile and appears in dsh settings.

### Settings reference

| Field | Default | Meaning |
|---|---|---|
| `apiKeyEnv` | `OLLAMA_API_KEY` | Credential-reference name of the primary key. |
| `apiKey` | — | Literal key, composition only; never commit. |
| `apiBase` | `https://ollama.com` | Native API root. |
| `openAiBase` | `https://ollama.com/v1` | OpenAI-compatible root. |
| `usageUrl` | `https://ollama.com/api/usage` | Spend endpoint. |
| `balanceUrl` | `https://ollama.com/api/balance` | Balance endpoint. |
| `transport` | `native` | Default wire protocol. |
| `modelTransports` | `{}` | Per-model protocol override. |
| `requestTimeoutMs` | `300000` | Response-header timeout per attempt. |
| `streamIdleTimeoutMs` | `300000` | Max gap between stream chunks (legacy fallback). |
| `firstChunkTimeoutMs` | `attemptTimeoutMs` or `streamIdleTimeoutMs` | Max wait for the first stream event; pre-response timeout allows rotation. |
| `idleChunkTimeoutMs` | `streamIdleTimeoutMs` | Max pause between stream chunks after the stream started; aborts without retry. |
| `attemptTimeoutMs` | `0` | Whole-attempt budget; `0` disables it (kept as fallback). |
| `maxAttemptTimeoutMs` | `attemptTimeoutMs` | Effective whole-attempt budget cap. |
| `maxConcurrentPerAccount` | `0` | Max in-flight requests per account; `0` disables the limiter. |
| `queueTimeoutMs` | `15000` | Max wait in the concurrency queue. |
| `circuitBreakerEnabled` | `true` | Enable the upstream circuit breaker. |
| `autoTransportFallback` | `false` | Retry once on the other transport before streaming on 500/502/422 or malformed protocol errors for inherited transports; TTL 30 minutes. |
| `circuitBreakerFailureThreshold` | `5` | Consecutive upstream failures that open the circuit. |
| `circuitBreakerWindowMs` | `60000` | Window for counting consecutive failures. |
| `circuitBreakerOpenMs` | `30000` | Open duration before the half-open probe (backoff up to 120 s). |
| `retryMaxRetries` | `0` | In-adapter retries before rotation. |
| `retryBaseDelayMs` | `250` | Backoff base. |
| `retryMaxDelayMs` | `2000` | Backoff cap. |
| `retryJitter` | `0.2` | Backoff jitter (0–1). |
| `visibleModels` | `[]` | Explicit allowlist when not showing all. |
| `showAllModels` | `false` | Ignore the allowlist and show everything. |
| `modelVisibility` | `{}` | Per-model explicit show/hide. |
| `manualModels` | `[]` | Hand-defined models absent from the catalog. |
| `modelOverrides` | `{}` | Per-model capabilities, context and reasoning. |
| `modelOrder` | `[]` | Picker order. |
| `pinnedModels` | `[]` | Models pinned first in the picker. |
| `hiddenModels` | `[]` | Models hidden from the picker (still resolvable by id). |
| `toolPriorityPatterns` | `[]` | Tool globs promoted before other tools at the 128 cap. |
| `toolExcludePatterns` | `[]` | Tool globs excluded before the cap; core tools stay protected. |
| `budgetGuardrails` | warnings disabled | `warnQuotaPercent`, daily/session token & estimated-spend limits, `warn`/`block`. |
| `webCacheTtlSec` | default 600/900 | Web cache TTL seconds; `0` disables. |
| `filterModelsByPlan` | `true` | Hide models the plan cannot use. |
| `contextWindow` | model meta | Global context override. |
| `contextWindowOverrides` | `{}` | Per-model context override. |
| `maxOutputTokens` | model meta | Global output cap. |
| `temperature`…`topP`/`minP` | provider default | Sampling. |
| `seed`, `repeatPenalty`, `repeatLastN` | provider default | Sampling. |
| `numCtx`, `keepAlive`, `stop` | provider default | Native generation controls. |
| `autoRefresh` | `true` | Refresh the catalog in the background. |
| `refreshMinutes` | `1440` | Refresh interval; `0` = mount only. |
| `accounts` | `[]` | Extra keys with `label` and `apiKeyEnv`; optional `kind: local`, `apiBase`, `fallbackOnly`. |
| `modelAccountRules` | `[]` | Glob `pattern → account` routing. |
| `stickySession` | `true` | Keep one account per conversation. |
| `routingStrategy` | `ordered` | `ordered` keeps configured/sticky order; `adaptive` prefers the healthier, faster account. |
| `fallbackChains` | `[]` | Ordered `{ pattern, fallbacks, enabled }` model fallback rules. |
| `activeAccount` | `""` | Pin one account by label. |
| `showSidebarQuota` | `false` | Show the sidebar quota card. |
| `planLabel` | `""` | Optional label next to the provider name. |
| `priceOverrides` | `{}` | Per-model price overrides. |
| `userAgent` | `dsh-ollama-cloud-provider/<version>` | Outbound User-Agent. |

### Keys

1. `config.apiKey` (composition only, `role('secret')`).
2. The dsh credential seam under `apiKeyEnv` (default `OLLAMA_API_KEY`).
3. The launch environment (process, project `.env`, `$DSH_HOME/.env`).

Create a key at <https://ollama.com/settings/keys>. Keys do not expire; `x-api-key` is **not** accepted, only `Authorization: Bearer`.

### Accounts and rotation

Add a second account in **Settings → Ollama Cloud → Accounts**: give it a name and a credential reference (for example `OLLAMA_API_KEY_2`), paste its key, then Save. The default account always serves first unless `activeAccount` pins another one.

Rotation happens **before any content is streamed**. When the serving key is rejected with an invalid credential, a rate limit or an exhausted quota, the adapter marks that key and retries the same request with the next usable account. A request that already started streaming is not replayed. Cooldowns are stored in `~/.dsh/storages/dsh-ollama/cooldowns.json` keyed by a SHA-256 fingerprint — raw keys are never written. Authentication rejections (401/403) cool keys for 5 minutes instead of locking them for a day, and quota rejections follow provider Retry-After headers. Cooldowns can be cleared globally via **Reset cooldowns**, per account via the row/probe action, or by sending `POST /dsh-ollama/cooldowns/reset` with an optional `{ "accountId": "<label>" }` (unknown ids return 404). **Check all accounts** runs a read-only probe and shows status, latency, cooldown reason and model-scoped marks per account; raw keys and headers are never returned.

### Adaptive routing and fallback chains

Set `routingStrategy: adaptive` to rank accounts by a decaying health score (recent errors and TTFT). Accounts without history start neutral; explicit `modelAccountRules` and healthy sticky sessions still win. Per-account health snapshots are included in `GET /dsh-ollama/status`.

`fallbackChains` switches to the next model only when every account for the primary model is exhausted before streaming starts (429/503/504/408, model quota, unsupported model). Models already tried are skipped, at most three switches occur per turn, and vision/tool requests skip fallback models lacking the required capability:

```yaml
fallbackChains:
  - pattern: "qwen3-coder*"
    fallbacks: ["deepseek-v3.2"]
    enabled: true
```

### Model → account rules

Pin a model to a preferred account with a glob. The first matching rule wins; `*` and `?` are supported and matching is case-insensitive. Other accounts remain fallbacks.

```yaml
modelAccountRules:
  - pattern: "*flash*"
    account: "Work"
```

## Balance and usage

The plugin uses the documented cloud endpoints:

- `GET /api/balance` → `included.balance_usd` / `included.allowance_usd` / `included.period` and `purchased.balance_usd`. Legacy accounts return `included.session.remaining_percent` and `included.weekly.remaining_percent`; both formats are displayed.
- `GET /api/usage?range=24h|7d|30d&group_by=model` → totals and per-model groups with request count, USD, input, cached input and output tokens.

`/api/usage` is limited to **10 requests per minute per user**, so the reader caches each range (balance 60 s, usage 120 s, failures 30 s) and never polls in the background. Quota failures are fail-open: chat never depends on them.

## Settings page

Open **Settings → Ollama Cloud**:

- **Key** — status, paste a key, clear it, run **Test connection** against a chosen model. The probe disables thinking so the reply is visible.
- **Balance and usage** — credit bar or legacy windows, spend windows, warning at 80 % and exhausted at 95 %.
- **Accounts** — extra keys, per-account spend, pin, remove, set a key, **Check all accounts** diagnostics (latency, status, cooldown reason, model marks), per-account cooldown reset and global reset.
- **Service status** — reachability probe with latency and the last check time.
- **Model → account rules** — glob rules.
- **Routing** — sticky session per conversation and ordered/adaptive routing strategy.
- **Fallback chains** — ordered model fallback rules with enable toggle.
- **Models** — search, refresh the live catalog, hide models, override the wire transport per model (or leave it inherited), see price, context and capabilities, and **Test** one model inline with TTFT/total timing and a sanitized error.
- **Manual catalog entries** — add models the catalog does not list.
- **Generation defaults** — sampling and output limits.
- **Connection** — native and OpenAI bases, usage and balance endpoints, transport, timeouts, output cap and context override.
- **Timeouts & protection** — split first-chunk/idle/max-attempt timeouts, per-account concurrency limit and queue timeout, circuit breaker and automatic transport fallback.
- **Discover** — probe an unsaved endpoint with a one-shot key before saving it.
- **Sidebar** — show or hide the quota card, and an optional plan label (for example `PRO`) shown next to the provider name.
- **Config portability** — **Export** an allowlisted JSON config and **Import** with a dry-run preview, diff, warnings and apply; secrets never enter the file.
- **Diagnostics** — **Copy diagnostics** copies the sanitized Markdown report, with a selectable textarea fallback when clipboard access is unavailable.
- **Plugin update** — current/latest version and **Update now**.

The Host serves `/dsh-ollama/state`, `/health`, `/status`, `/analytics`, `/usage`, `/balance`, `/config`, `/config/export`, `/config/import`, `/key`, `/key/clear`, `/cooldowns/reset`, `/accounts/probe`, `/models/ping`, `/models/refresh`, `/diagnostics`, `/refresh`, `/discover`, `/test` and `/update`. `/status` probes the public tag endpoint without a key or quota and includes the circuit breaker state, per-account `inFlight`/`queued` counters and adaptive `health` metrics. `/accounts/probe` is single-flight and rate-limited (5 s), runs at most 3 concurrent read-only checks with an 8 s per-account timeout and returns sanitized rows without keys. `/models/ping` is single-flight per model, rate-limited to one request per 3 s and capped at 15 s. `/config/export` and `/diagnostics` are allowlisted, sanitized and protected by the read host/origin gate; `/config/import` requires the full write guard and accepts at most 128 KiB. Writes require JSON, an `Origin` or `Referer` matching `Host` (the Desktop renderer is identified by its `dsh-auth-*` cookie and desktop user agent when both headers are absent), and are restricted to loopback (`127.0.0.1` / `::1`); a write without any source identity is rejected with 403.

## Command

```
/ollama status            # provider, accounts, quota and model count
/ollama usage             # 7-day spend windows and spend by model
/ollama balance           # included and purchased credits
/ollama accounts          # labels, source, active/cooling, 7-day spend
/ollama models            # ids, price, context, capabilities
/ollama rules             # model → account rules
/ollama test [model]      # minimal real request
/ollama ping <model>      # live single-model diagnostics with TTFT/total/account/transport
/ollama diag              # copy-ready sanitized Markdown diagnostics report
```

## Verified API facts

Checked live on 2026-10-21:

- `GET https://ollama.com/v1/models` is public and returns `data[]` plus a non-standard `models[]` array carrying `context_window`, `max_context_window`, `input_modalities`, `supported_reasoning_levels`, `default_reasoning_level`, `visibility` and `supported_in_api`.
- `GET https://ollama.com/api/tags` is public and is the only per-model source of `capabilities` (`completion`, `tools`, `thinking`, `vision`).
- The live catalog returned 23 cloud models.
- Native `/api/chat` streams NDJSON and reports `prompt_eval_count`, `prompt_eval_cached_count`, `eval_count` and `done_reason` in the final line.
- OpenAI `/v1/chat/completions` supports streaming, tools, vision, `reasoning_effort` and `stream_options.include_usage`.
- Anthropic compatibility (`/v1/messages`) exists but is partial; this plugin does not use it.

## Development

```bash
npm run typecheck
npm test
npm run build
npm run check         # typecheck + tests + build + smoke-load + pack:check
npm run release       # check + packed tarball
node scripts/probe.mjs
```

`scripts/probe.mjs` is read-only against the public catalog; with `OLLAMA_API_KEY` set it also probes chat, balance and usage and prints the raw shapes.

## Visual verification

Two scrolled views of the Ollama Cloud settings page in DSH Desktop (light theme): budget guardrails and a synthetic local Ollama account, then model filters with pin/hide actions and tool-budget settings.

![Ollama Cloud settings](media/visual-verification.png)

## Security

- Write routes require a loopback socket, a same-origin `Origin`/`Referer` and the host authentication check; a DNS name is never treated as loopback.
- The update route accepts the Desktop renderer only when its `dsh-auth-*` cookie passes host verification against the local host, matching the other write routes.
- API keys are resolved through the DSH credential service; the browser only learns whether a key is configured, never its value.
- Custom endpoint URLs must be absolute `http(s)` without embedded credentials or fragments; link-local and metadata addresses are refused.
- `/status` is cached for 10 seconds, while refresh, test, endpoint-discovery, account-probe and model-ping routes are single-flight and rate-limited; config import is capped at 128 KiB and diagnostics at 32 KiB.
- The account probe returns only `accountId`, status, latency, cooldown metadata and a sanitized error summary; API keys and raw upstream headers never leave the host.
- Config export uses an explicit allowlist with no keys, tokens, env names or local paths; config import enforces the 128 KiB limit, validates URLs through the SSRF checker, drops secret/unknown fields and rejects `__proto__`/`constructor`/`prototype`.
- Diagnostics applies a strict allowlist plus double-pass sanitization for tokens, `Authorization`/cookie headers, local paths and private IPs; the report is capped at 32 KiB and never includes raw environment or full config.

## Troubleshooting

- **No models in the picker** — open `GET /dsh-ollama/health`; `providerError` names the catalog failure. Check `apiBase`, network access and the key.
- **401/403** — the key is rejected and cooled for 5 minutes; fix the credential, then reset cooldowns in Settings or call `POST /dsh-ollama/cooldowns/reset`.
- **All accounts cooling** — the error carries the remaining wait and the reason (`INVALID_CREDENTIAL`, `QUOTA`, `RATE_LIMIT`).
- **The agent has no shell** — Ollama Cloud rejects a request with more than 128 tool declarations, so the plugin caps the list. Core harness tools come first, then other built-in tools, then `mcp__*` declarations, so a large MCP set is truncated before `pwsh` (Windows) or `bash` (POSIX) can be dropped. When the cap does drop something, one warning names the omitted tools.
- **Usage is unavailable after several refreshes** — `/api/usage` allows 10 requests per minute; the plugin reports `usage rate limit reached; retry shortly` instead of an outage. Wait a minute.
- **Update button is disabled** — the DSH CLI entry was not found at runtime; install the exact version with `dsh plugin --profile web add ...@<version>`.
- **Settings are read-only** — the host's settings service is read-only; Save is disabled and the badge says why.
- **502/504 from the gateway** — the key rotates to the next account; the routing table shows `rotation`.
- **Context window exceeded** — the adapter reads the actual limit from the upstream error, caches it for 7 days and retries once with a lower `num_ctx`. If the prompt itself is too large, it returns a clear error with the detected limit and never trims your messages.
- **Fallback model never used** — fallback switches happen only before streaming starts and only on 429/503/504/408, model quota or unsupported-model errors; vision/tool requests skip models lacking those capabilities.
- **Native transport fails with 500 on tools** — enable `autoTransportFallback`; the next request uses the working transport for 30 minutes, and explicit per-model transport overrides disable the fallback. Check `/ollama ping <model>` or the **Test** button for the real transport, account and TTFT.

## Limitations

- **Cloud-first by default.** Local Ollama servers are supported only as explicit opt-in `kind: local` accounts with a user-provided `apiBase`; the plugin never scans the LAN and does not install or manage the local Ollama service.
- Embeddings are not exposed: no cloud model in the live catalog advertises the `embedding` capability.
- File attachments are forwarded as deterministic handle text, not inline bytes.
- The usage endpoint is limited to 10 requests per minute; caches and the UI account for that.
- Cost values are estimates from the published table (including off-peak rates); the gateway is the authority.
- Automatic update requires the DSH CLI entry in the runtime.
- The UI requires a web profile; the TUI keeps the `/ollama` command and the model route.

## License

MIT © [GooDAnDReaDY](https://github.com/GooDAnDReaDY). See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
