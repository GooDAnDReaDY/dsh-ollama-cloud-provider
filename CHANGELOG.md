## 0.1.51 (2027-01-01)

### Added
- Web search/fetch cache: per-provider bounded in-memory LRU/TTL cache (100 entries; defaults 600s search / 900s fetch, `webCacheTtlSec: 0` disables), normalized query/URL keys (URL fragments ignored), single-flight deduplication, `fresh: true` bypass, no caching for errors/invalid URLs, and `webSearchCalls` / `webFetchCalls` / `webCacheHits` counters exposed in `/status` and `/analytics` (#199).
- Smart tool budgeting: `toolPriorityPatterns` and `toolExcludePatterns` glob rules applied before the 128-tool cap, core harness tools protected from broad exclusions, request-log/status/state telemetry (`toolsTotal`, `toolsSent`, `toolsDroppedCount`, `toolsDroppedSample`), and a Settings badge with the dropped sample (#195).
- Model pinning and filtering: `pinnedModels` sort first in the DSH picker, `hiddenModels` are removed from the picker while staying resolvable by direct id/fallback chains, and Model rows gain Pin/Unpin, Hide/Show actions plus All/Pinned/Coding/Vision/Thinking/Tools/128k+/Hidden filters with search and counts (#198).
- Budget guardrails: `budgetGuardrails` (`warnQuotaPercent`, `dailyTokenLimit`, `dailySpendUsdLimit`, `sessionTokenLimit`, `hardLimitAction: warn|block`) with estimated cost from published prices, deduplicated day/session warnings, pre-request structured blocking (current/limit/estimated) before network calls, UI fields and configurable quota warning threshold (#192).
- Hybrid Ollama Cloud + local pool: account `kind: local`, own `apiBase` and optional key, `fallbackOnly` routing, opt-in local discovery via `/api/tags` with a 2s timeout and `local/` model prefix, cloud-503 fallback to a local backend, local zero-cost accounting and `local` request-log marker; local URLs still reject link-local, metadata, embedded credentials and non-HTTP schemes (#193).
- Config portability now exports/imports real `pinnedModels`, `hiddenModels`, `toolPriorityPatterns`, `toolExcludePatterns` and `budgetGuardrails`.

### UI/Settings
- Settings: quota card edits budget guardrail thresholds/action and shows estimated daily usage; Models card adds capability filters, immediate Pin/Hide saving, tool priority/exclude patterns, web cache TTL and a compact tool-budget badge; Accounts card supports `Cloud`/`Local Ollama`, local API base URL and fallback-only toggle; EN/ZH locale keys added.

### Security
- Local backend URLs are validated with the shared endpoint guard (`checkEndpoint`) before config persistence and discovery; cloud endpoints keep all existing restrictions; local discovery only talks to explicitly configured URLs, never scans the LAN, and uses a short timeout.
- Web cache is in-memory only and never stores failed requests; tool exclusions cannot accidentally remove core harness tools through broad globs.

### Fixed
- Tool cap telemetry now records total/sent/dropped counts and sample in request logs; state/status expose last request tool budget, budget snapshot and web cache counters.
- Audit fixes: web fetch cache returns the current caller's URL even when normalized (fragmentless) keys hit (#242); `BudgetTracker` bounds tracked sessions (LRU 500) and keeps session-limit warning dedup independent from day rollover, cleaning stale warnings on day reset (#243); `pingModel` now honors budget guardrails before network calls, records ping usage, orders `fallbackOnly` local entries last, and reports structured local-model errors (#244); local catalog discovery resolves credential-backed API keys through the adapter/key pool and the scheduler (#245); local model requests with no eligible local backend return `MODEL_UNSUPPORTED` with zero fetch calls (#246); stale `local/` catalog metadata is purged on refresh (#247); rapid Settings Pin/Hide actions serialize saves and use the latest draft so rapid clicks cannot overwrite each other (#248); model rows now keep Pin/Hide/Test/Edit and transport controls in a dedicated wrapped action row so they no longer overlap (#250).

355 tests.

## 0.1.50 (2026-12-29)

### Added
- Automatic transport fallback: `autoTransportFallback` (default `false`) retries once on the other wire transport before streaming on 500/502/422 or `MALFORMED_RESPONSE` for inherited transports, records `transportUsed` / `transportFallback` in the request log, warns once, and caches the working `(model, transport)` pair for 30 minutes; explicit per-model transports are respected and 401/429 and mid-stream failures never switch (#206).
- Model ping: `POST /dsh-ollama/models/ping` sends a minimal request (`max_tokens: 16`, reasoning off, 15 s timeout) with single-flight and a 3-second per-model rate limit, returning sanitized `accountLabel`, `transport`, `ttftMs`, `totalMs`, `httpStatus` and `errorSummary`; `/ollama ping <model>` and the Models-card **Test** button render inline results, and ping log entries carry `isProbe: true` while heatmaps exclude probes (#208).
- Sanitized diagnostics bundle: `GET /dsh-ollama/diagnostics`, `/ollama diag` and **Copy diagnostics** return an allowlisted ≤32 KiB report with versions, config summary, health/circuit, cooldown reasons/remaining time, catalog-cache age/count and the last 10 request metadata rows (`at`, `model`, `ok`, `error`, `ttftMs`, `toolsDroppedCount`), double-sanitized for tokens, headers, paths and private IPs; clipboard fallback uses a selectable textarea (#209).
- Config portability: `GET /dsh-ollama/config/export` and `POST /dsh-ollama/config/import` (`dryRun`, diff, warnings, apply) move an explicit allowlist (`modelOverrides`, `accountRules`, `accountLabels`, `pinnedModels`, `hiddenModels`, `fallbackChains`, future sections, `showSidebarQuota`, `defaultTransport`) with no API keys, tokens or local paths; import maps account rules by existing labels, validates URLs with `checkEndpoint`, drops unknown/secret fields, rejects `__proto__`/`constructor`/`prototype`, and enforces 128 KiB. Settings gains Export/Import UI with dry-run preview (#202).

### UI/Settings
- Models card gains inline **Test** per model; Settings adds **Config portability** and **Diagnostics** cards; Timeouts & protection exposes `autoTransportFallback`; EN/ZH labels added.

### Security
- Config export/import and diagnostics use strict allowlists; import and diagnostics are covered by write/read route guards and SSRF/prototype/size validation; ping is a rate-limited write route; request-log gains `transportUsed`, `transportFallback`, `isProbe` and `toolsDroppedCount` metadata.

### Fixed
- Audit fixes: ping error summaries use the diagnostics sanitizer and log structured error codes, and respect the pinned `activeAccount` (#232); transport fallback passes the attempt model to `send()` so the `Accept` header matches the actual transport and protocol failures no longer cool/rotate accounts, with success routing trace recorded only after the stream completes (#238, #233); diagnostics ignores out-of-range request timestamps, formats safely and masks private/loopback/link-local IPv6 addresses (#237); config import validates `exportedAt`/`pluginVersion` types and skips data sections during URL scanning (#234); ping host-verification coverage and 0.1.50 rate-guard/limit docs updated (#235, #236).

326 tests.

## 0.1.49 (2026-12-29)

### Added
- Tool-call repair: deterministic normalization of malformed tool-call arguments (markdown fences, trailing commas, raw newlines/control chars, double-serialized JSON) in native and OpenAI-compatible transports before events reach DSH; valid JSON stays on the fast path, `done_reason=length` payloads are never completed, `repairedToolCalls` is recorded in the request log and repair kinds go to debug logs without argument dumps (#197).
- Adaptive account health scoring: `routingStrategy: 'adaptive'` ranks accounts by exponentially decayed error rate and TTFT over a bounded 20-sample / 15-minute window; cold-start accounts get a neutral score, explicit `modelAccountRules` and healthy sticky assignments keep priority, degraded sticky accounts soft-rebind, and per-account health snapshots are exposed in `GET /dsh-ollama/status` (#190).
- Model fallback chains: `fallbackChains` (`pattern`, `fallbacks`, `enabled`) switch models only pre-response when every account for the primary model is exhausted by 429/503/504/408, model quota or `MODEL_UNSUPPORTED`; models are de-duplicated, at most 3 switches per turn, vision/tool requests skip incompatible fallbacks, and `requestedModel` / `servedModel` / `fallbackReason` are recorded in the request log with warnings (#189).
- Account diagnostics: `POST /dsh-ollama/accounts/probe` performs bounded-concurrency (3) read-only checks with an 8-second per-account timeout, single-flight reuse and a 5-second rate limit, returning sanitized status/latency/cooldown/model-mark rows without keys or raw headers; `POST /dsh-ollama/cooldowns/reset` accepts optional `{ accountId }` for targeted reset with atomic persistence and 404 for unknown accounts (#191).
- Context auto-calibration: context-length errors are classified with `detectedLimit` parsing (1024..2,000,000 range), `calibratedContextWindow` is persisted atomically to the catalog cache for 7 days, one safe pre-response retry lowers `num_ctx`, messages are never trimmed, and unrecoverable prompt-too-long returns a structured error with the detected limit and advice (#204).

### UI/Settings
- Accounts card: **Check all accounts** probe results with status, latency, cooldown reason and model marks per account, plus per-account cooldown reset; Routing card gains the ordered/adaptive strategy selector; new collapsible **Fallback chains** card; EN/ZH locale keys added.
- TUI settings: routing strategy selector and fallback chain rule field.

### Security
- Probe and targeted cooldown-reset routes use the full write guard (loopback host/socket, same-origin or Desktop shell, host verification, JSON body); probe responses never contain keys or raw upstream headers.

### Fixed
- Audit fixes: account probe empty catch replaced with `bestEffortFailed` and the per-account timeout now holds even when a custom fetch ignores `AbortSignal` (#222); OpenAI streaming tool-call blocks start before text/reasoning block-end after repair (#223); context-length classification wins over quota wording on 400 responses (#224); stale `modelAccountRules` entries no longer disable adaptive or sticky routing (#225); catalog cache rejects `__proto__`/`constructor`/`prototype` keys (#226); TUI fallback rules preserve `[off]` disabled state, config/settings round-trip tests and account-specific reset button labels added (#227); README/DESIGN/testing docs aligned (#228).

306 tests.

## 0.1.48 (2026-12-29)

### Added
- Split stream timeouts: `firstChunkTimeoutMs` (pre-response first chunk, allows account rotation), `idleChunkTimeoutMs` (mid-stream watchdog with `idle_chunk_timeout` and no retry) and `maxAttemptTimeoutMs`; `attemptTimeoutMs` remains the fallback (#207).
- Per-account concurrency limiter: `maxConcurrentPerAccount` spreads requests to free accounts, queues a FIFO waiter with `queueTimeoutMs` and AbortSignal handling, and releases slots on every exit path; `inFlight`/`queued` counters are exposed in `/state`, `/health` and `/status` (#205).
- Upstream circuit breaker (`circuitBreakerEnabled`, failure threshold/window/open settings) with a single half-open probe, exponential open backoff and fail-fast `SERVER` errors; strict RFC 9110 `Retry-After` parsing (seconds and HTTP-date) with cap and ±15% jitter for retries and account cooldowns; breaker state in `/health`/`/status`, reset via `/cooldowns/reset` (#201).

### Fixed
- `deploy.sh verify/install` works on host-auth-enabled production: `DSH_WEB_COOKIE` or `DSH_WEB_TOKEN` (or the service journal token exchanged for a session cookie), secrets kept out of argv, and host-auth 401 is distinguished from plugin failure (#183).
- Plugin updater resolves named profiles under `DSH_HOME`, trims empty `DSH_HOME`, and refuses automatic installs when the profile name and explicit directory conflict; regression tests cover `DSH_HOME`, named profile, explicit dir, empty `DSH_HOME` and conflicts (#185).
- Audit fixes: pre-response retry wait is interruptible by `AbortSignal` and `Retry-After` uses ±15% jitter (#201); non-SSE JSON completion bodies honor `firstChunkTimeoutMs` and cancellation (#207); `deploy.sh` rejects backslash in `DSH_WEB_COOKIE`; project paths and threat model refreshed (#216, #217).

### UI/Settings
- New collapsible "Timeouts & protection" card in Settings → Ollama Cloud for split timeouts, concurrency limiter and circuit breaker fields; EN/ZH locale keys.

260 tests.

## 0.1.47 (2026-12-27)

### Compatibility
- DSH `0.4.0-rc.1`: `engines.dsh` and DSH `@deepseek-ai/dsh-*` peer ranges extended with `>=0.4.0-rc.1 <0.5.0-0` while preserving 0.2/0.3 support (#213).
- Verified DSH 0.4 runtime/UI contracts and added semver regression coverage.

## 0.1.46 (2026-12-24)

### Added
- Vendored internal dsh-plugin-kit 0.2.0 into lib/kit/ (no runtime package dependency).
- Standard files and scripts/dsh-plugin-check.mjs; npm run check:self.

# Changelog
## 0.1.45 ? 2026-12-18

- DSH Desktop 0.3 (#4): write routes and the plugin updater now recognise the `dsh-desktop-session=<secret>` cookie injected by the Desktop shell proxy (still loopback-only and validated by `verifyHost`), while keeping the legacy desktop user-agent + `dsh-auth-*` path. Fixes `403 request origin required` on config/key/test/refresh/update routes.
- Settings UI: the save error is repeated next to the Save/Discard row so a failed save is visible without scrolling to the top banner.

## 0.1.44 — 2026-12-17

- UI/Localization: quota bars and spend windows carry English labels for CLI output while the settings page renders localized `labelKey` values; the quota spend table no longer shows blank labels (#175).
- Settings: account key buffers use stable per-row ids, so removing another account no longer shifts a typed key; per-model transport offers explicit inherit and model override reset clears transport overrides; quota and Discover details keep the user-collapsed state across re-renders (#175).
- Updater: one-click update accepts the DSH Desktop renderer only after host cookie verification, matching the other write routes (#175).
- Security: endpoint validation rejects IPv4-mapped IPv6 link-local/metadata addresses, well-known metadata hostnames and additional metadata IPs; in-band quota/rate-limit stream errors use the proper cooldown reason and duration (#175).
- Web: search responses are capped at MAX_SEARCH_RESULTS (10) and requests always send bounded `max_results` (#175).
- Packaging: `pack-check.mjs` asserts required files (lib entry types/client, README trio, CHANGELOG, cordis patch, media) and rejects forbidden paths (docs, scripts, tests, sources, maps, archives) in addition to the 256 KiB limit (#175).
- Diagnostics: provider card shows a failed badge instead of loading on fetch failure; update card offers Retry when the initial status request fails; analytics cache is bounded to 16 entries (#175).
- Catalog: removed unused generated `transport` metadata; default `User-Agent` version is derived from `package.json` (`PLUGIN_VERSION`) (#175).
- Tests/Docs: direct `OllamaCloudSettingsPage` component tests and pack-check integration tests added; README trio, DESIGN route/publication sections, index, AGENTS, DEPLOYMENT and CI branch filter updated; dead CSS, slot declaration and locale key removed (#175).

- Docs/Lockfile: README trio, package-lock and compat tests now carry the declared DSH 0.3 host range (#177).

224 tests.

## 0.1.43 (2026-12-12)

- Fix:  теперь покрывает предрелизы 0.3 явно (`>=0.2.1-rc.2 <0.4.0-0 || >=0.3.0-alpha.1 <0.4.0-0`). Прежний диапазон не включал `0.3.0-rc.1` по правилам semver для prerelease, из-за чего загрузчик dsh 0.3.0-rc.1 отсекал бандл.

## 0.1.42 — 2026-11-23

- Tool cap: at the 128-tool limit the survivors are chosen in three tiers — core harness tools, other built-in tools, then `mcp__*` declarations. DSH hands the list over sorted by name, and one MCP server can contribute hundreds of entries, so a large MCP set used to evict every built-in tool sorting after `m`. MCP declarations are truncated first because they are the ones that arrive in bulk (GitHub #3).
- Tool cap: `pwsh` is now protected alongside `bash`, because the standard preset registers `tool-pwsh` on Windows and disables `tool-bash` there; `pwsh7_status`/`pwsh7_install` are protected too, since `dsh-win-pwsh7` cannot restore a declaration that was never sent (GitHub #3).
- Tool cap: `task`, `todo` and `notebook` left the core set — DSH registers none of them. The real todo tool is `todo_write` (`@deepseek-ai/dsh-tool-todo`).
- Tool cap: the one-time warning now names the omitted tools (up to ten, then `+N more`) instead of only counting them, so a missing shell is diagnosable from the log alone (GitHub #3).
- DSH 0.2.3: declared compatibility extends to the `0.2.3` line through its own `>=0.2.3-0 <0.2.4-0` clause — semver excludes prereleases from a wider lower bound, so widening `<0.2.3-0` alone would not accept `0.2.3-alpha.2`. Tested releases gained `0.2.2-rc.5` and `0.2.3-alpha.2`, and `cordis`/`schemastery` gained the matching alpha ranges.
- DSH 0.2.3: three real breaks fixed, found by typechecking against the published `@deepseek-ai/dsh-llm@0.2.3-alpha.2`. `UNSUPPORTED_MODEL` became `MODEL_UNSUPPORTED` and the non-canonical `PROVIDER_HTTP_ERROR` became the taxonomy's `HTTP_<status>` (or `MALFORMED_RESPONSE` for a broken stream), because 0.2.3 types the code as a strict union where 0.2.2 accepted any string. `ImageRequestTarget` now carries `maxBytes` (read by ≤0.2.2) together with `maxImageBytes`/`imageTargetBytes` (read by 0.2.3), so one adapter serves the whole range.

207 tests.

## 0.1.41 — 2026-11-21

- Settings: the page is a list of collapsible cards (`<details>/<summary>`, keyboard accessible) with the DSH card metrics (12px radius, 15px/600 title, 14×16 header); Key and the model editor are open by default, the quota card opens on its 80 % warning and Discover opens on an error. Actions inside a header no longer toggle the card (#148).
- Localization: one typed `locale.register(NS, { en, zh })` call, a shared `format.ts` for relative time and dates (following the DSH language), translated routing reasons and quota labels, so the Chinese UI no longer mixes English strings (#149).
- Config: record validation lives only in `config.ts`; `routes-values` delegates to it, including manual models and account rules with the same 1..10,000,000 bounds, so a value can no longer be saved and then silently dropped (#146).
- Documentation: install instructions are registry-first in all three languages; all 45 settings are listed; RU/ZH gained the web search/fetch section; all three gained Troubleshooting; ZH gained the settings-page section; `dist/*.tgz` removed (#150).
- Release record: DESIGN, index and CHANGELOG match the code; `scripts/smoke-load.mjs` is fixed, builds-aware and runs inside `npm run check` without network (#151).
- Refactor: unused exports removed, the NDJSON/SSE idle reader shared, and account labels computed in one place (#147).
- Audit: `relativeLabel` rolls 60m→1h and 24h→1d, invalid locale tags no longer throw, and the shared card CSS no longer affects non-collapsible cards.

198 tests.

## 0.1.40 — 2026-11-21

- Settings: an empty numeric field is now unset (`null`) instead of being replaced by a default, invalid values are reported per field and block the save, and `configWritable` disables Save on a read-only host (#140).
- Settings: manual-model rows keep a stable identity while editing, account key buffers are tied to the row, and a cancelled drag clears its state (#141).
- Catalog: cold loads are single-flight, a failed refresh is stored with a zero timestamp instead of looking fresh, and one scheduler reads `autoRefresh`/`refreshMinutes` on every tick (#139).
- Diagnostics: a catalog failure surfaces as `providerError` instead of an empty model list, the local usage rate limit is reported as a rate limit, and quota refresh errors are shown (#144).
- Transports: tool-call ids stay stable within a block even when the upstream id arrives late, NDJSON/SSE frames are capped at 1 MiB, idle timeouts keep their `TIMEOUT` code, and readers are cancelled cleanly (#145, #152).
- Security: `redirect: 'error'` on every key-bearing request, `0600/0700` state files, prototype keys ignored, discovery pinned to the validated IP, `providerError`/`source` redacted (#152).

194 tests.

## 0.1.39 — 2026-11-15

- Security: loopback Host detection now requires an IP literal, so a DNS-rebinding page can no longer pass the read host gate or the update endpoint (#135).
- Security: endpoint URLs (`apiBase`, `openAiBase`, `usageUrl`, `balanceUrl`) must be absolute `http(s)` without embedded credentials or fragments; link-local and metadata addresses are refused, and an unsafe value falls back to the default (#136).
- Security: update status requires a local Host and same-origin Origin, while refresh, model refresh, connection test and endpoint discovery are single-flight and rate-limited; `/status` is cached for 10 seconds (#137).
- Reliability: HTTP 504/408 responses now rotate to the next account instead of failing the turn, matching the exception path (#138).
- Reliability: request-log compaction writes through a temporary file and renames it, so a concurrent reader never sees an empty or partial log (#142).
- Tooling: `deploy.sh install` works again (`local` outside a function aborted it), and `verify` fails instead of warning when `/health` is not 200 (#143).
- Documentation: added a Security section to all three READMEs and fixed the escaped version ranges in Requirements.

175 tests.

## 0.1.38 — 2026-11-12

- Architecture & Contracts: established canonical `docs/design/DESIGN.md` (following `project-design-contract`), `AGENTS.md`, `index.md`, `deploy.sh`, and `docs/deployment/DEPLOYMENT.md` (#127).
- Artifact Guard & Packaging: implemented automated pack guard `scripts/pack-check.mjs` preventing root release tarballs and enforcing DSH Store file size limit (<256 KiB) as part of `npm run check` and `npm run release` (#128, #131).
- Publication Boundary: established `.gitattributes` publication layer with `export-ignore` excluding internal documents, deployment scripts, plans, and `scripts/` from public exports while maintaining git tracking (#130).
- Error Diagnostics & Health: replaced 10 unmonitored silent catches across adapter, catalog, index, routes, and transports with `bestEffortFailed` logging via `ctx.logger`; augmented `GET /dsh-ollama/health` with provider error surfacing (`ok: false` and `providerError` field) on discovery failures (#131).
- Modularity: decomposed monolithic 6033-line `lib/index.js` into clean domain-separated modules (`routes.js`, `adapter.js`, `config.js`, etc.) with `tsdown` unbundling, reducing primary entry point to ~150 lines (#131).
- Repository Hygiene: audited and pruned 12 stale and detached worktrees, documenting SHAs and ancestor relationships (#129).

## 0.1.37 — 2026-11-11

- Session Integrity & Tool Calls: eliminated tool-call ID collisions across multiple steps and turns by minting globally unique UUID-based identifiers (`call_${randomUUID()}`) whenever Ollama Cloud omits `id` or returns an empty string, across both native and OpenAI-compatible transports (`src/transports/tool-call-id.ts`, `native.ts`, `openai-chat.ts`). Preserves upstream `call.id` when supplied by Ollama. Prevents session log corruption (`SessionFormatError: PTC dispatch repeats subCallId`) that previously caused multi-step conversations to silently disappear on DSH startup (GitHub #2, Gitea #125).

## 0.1.36 — 2026-11-09

- Resilience: shortened 401/403 credential rejection cooldown from 24 hours to 5 minutes, added explicit reset endpoint (`POST /dsh-ollama/cooldowns/reset`) and "Reset cooldowns" UI action in settings page, and surfaced exact remaining wait time and root cause (`INVALID_CREDENTIAL`, `QUOTA`, `RATE_LIMIT`) when all keys are cooling (#117).
- Security & Hygiene: untracked internal agent instructions (`AGENTS.md`), project metadata (`index.md`), Gitea templates (`.gitea/`), and internal design/audit documentation (`docs/`) from git mirror trees and added them to `.gitattributes` with `export-ignore`, preventing leakage into archive-based mirrors (#118).
- Security: added `trustedHost` check to `readOnly` route validation, rejecting DNS rebinding attacks on `/dsh-ollama/health` and `/dsh-ollama/status` when non-local `Host` headers are supplied (#119).
- Protocol Conformance: prioritized token exhaustion `done_reason === 'length'` (`max-tokens`) over partial in-band tool call markers in native transport streaming (`src/transports/native.ts`) (#120).
- State Persistence: replaced direct file writes with atomic file write (`atomicWriteFile` using temp file + `rename`) for `cooldowns.json` and `sticky.json` to prevent file corruption on unexpected crashes (#121).
- Plugin Identifier: updated Cordis plugin export `name` in `src/index.ts` to match the canonical package name `@goodandready/dsh-ollama-cloud-provider` (#122).
- Worktree & Branch Hygiene: pruned 20 merged stale worktrees and 26 merged local branches to eliminate ~1.4 GB repository bloat while preserving active and uncommitted branches (#123).

## 0.1.35 — 2026-11-09

- Security: enforce host authentication check (`verifyHost`) across all loopback write routes (`/config`, `/key`), closing unauthenticated mutation bypass on non-desktop browser requests (#111).
- Security: validate request `Referer` when `Origin` is omitted on GET endpoints to reject cross-origin ambient read requests (#112).
- Security: validate URL scheme in `OllamaWebFetchProvider.fetch` to reject non-HTTP schemes (`file:`, `ftp:`) and malformed URLs with structured `WebError` (#115).
- Localization: localized all 11 sampling and generation parameter labels and tokens header in the Chinese dictionary (`const zh`) (#113).
- Accessibility: added explicit `aria-label` attributes to standalone form controls (model selection checkbox, API key inputs, account credentials, model routing rules, model search) in the settings UI for WCAG 2.1 SC 4.1.2 compliance (#114).

## 0.1.34 — 2026-11-07

- Security: patched transient zod memory exhaustion vulnerability (GHSA-mrhx-c7xc-m3w5) in dependencies via package overrides, achieving 0 audit vulnerabilities (#108).
- Component Testing: added automated test coverage for interactive state loading, failure reporting, and unmounting of `OllamaProviderCard` (#109).

## 0.1.33 — 2026-11-07

- Security: closed fake-cookie verification bypass on write routes (`/config`, `/key`) and sensitive read routes (`/state`, `/analytics`, `/usage`, `/balance`) by requiring an anonymous control probe to fail with 401 or 403, failing closed against public or synthetic hosts (#42, #56).
- Localization: localized weekday labels in request heatmap and tooltips/KPI descriptions in usage analytics across English and Chinese interfaces (#55).
- Model Visibility: fixed zero-model selection to persist `showAllModels: false` and clear positive overrides, added "Hide all" UI action, and pruned stale `modelVisibility` overrides (#63).
- Test Hygiene: replaced forbidden `rm(..., { recursive: true, force: true })` calls across all unit tests with safe non-force directory cleanup and graceful ENOENT handling (#106).
- Automated UI Coverage: added automated component action and interaction test suite covering settings loading/saving, updater retry/update flows, language switching, and clean unmounting (#61).

## 0.1.32 — 2026-11-06

- Reliability: handled already-aborted signal check in adapter test mock to prevent hanging promises under load (#102).
- Diagnostics: routed catalog snapshot cleanup and TUI registration errors through `bestEffortFailed` (#103).
- Accessibility: added `aria-expanded` and CSS-rotated chevron indicator to collapsible model groups (#104).

## 0.1.31 — 2026-11-06

- Robustness: wrapped ndjson streaming chunk and tail JSON parsing in try/catch
  to safely discard or report corrupted chunks without aborting the connection abruptly (#97).
- Route Security: restricted `readOnly` check in route handlers to non-GET methods only
  (`req.method !== 'GET'`), avoiding premature rejects on idempotent read probes (#98).
- Deterministic Tests: enforced `--test-concurrency=1` in `package.json` test runner
  to ensure deterministic test order and prevent timer/teardown races under Node 24 (#99).
- UI Defaults: explicitly verified and locked invariant that all on-screen UI badges and
  widgets (specifically `showSidebarQuota`) remain disabled by default (`false`) and must
  be explicitly enabled by user in settings (#100).

## 0.1.30 — 2026-11-05

- Security: credential writes now accept only the configured default/account
  refs; the allowlist no longer falls through to every `OLLAMA_*` name.
- Security: private-read host verification uses the local socket origin instead
  of the request Host and rejects a public 404 probe, closing DNS-rebinding
  cookie/SSRF exposure while preserving DSH's authenticated-404 behavior.
- Security: unsaved-endpoint discovery now requires HTTPS and rejects
  loopback/link-local/private/reserved addresses; test-only private targets are
  explicit.
- Build: declared `react-dom` and `@types/react-dom`; clean `npm ci` now passes
  the full test/build gate. Added host-verification coverage; 132/132.

## 0.1.29 — 2026-11-05

- Made the plugin cloud-only. Removed the local endpoint mode, local model
  management (`/api/tags`, `/api/ps`, pull/remove), local GUI/CLI, `/api/show`
  probes and the empty-key local credential path. `apiKeyEnv` now falls back to
  the cloud credential reference instead of enabling a local endpoint.
- Added the native `settings.models.provider-card` provider card showing
  provider identity, key state, model count, transport and quota bars; the
  existing settings page remains available.
- Removed local tests/docs and added provider-card render coverage; 130/130.

## 0.1.27 — 2026-11-05

- Usage reader keeps the last good snapshot per key/range and returns it as
  `stale` when balance and usage later fail; the card marks stale data instead
  of losing the meters.
- Usage requests retry transient/429/5xx failures with bounded backoff.
- Added session/weekly/monthly aliases and per-window model activity
  (`byWindow`) alongside the existing 24h/7d/30d windows and sidebar meters.
- Added last-good, retry and window tests; 138/138.

## 0.1.26 — 2026-11-05

- Added configurable pre-response retry/backoff (`retryMaxRetries`, base/max
  delay, jitter). Only headers/pre-first-token failures retry; post-token
  streams never retry, and account rotation is not duplicated.
- Sanitized endpoint URLs, provider errors, status errors and web errors:
  userinfo and secret query parameters are stripped, control characters and
  tokens are redacted, and long messages are bounded before logs/UI.
- Added retry/backoff and sanitizer tests, plus a 503 retry adapter test;
  137/137.

## 0.1.25 — 2026-11-05

- Added safe model discovery against an unsaved endpoint with an optional
  one-shot key. The key is used only for that request and is never persisted,
  saved or logged; discovery has no state side effects.
- Discovery returns a draft catalog preview (v1/models with tags fallback),
  rejects invalid/credential-bearing URLs, and keeps the current provider
  settings unchanged.
- Added discovery UI and 401/no-leak/invalid-URL tests; 132/132.

## 0.1.24 — 2026-11-05

- Added per-model capability/thinking overrides (`modelOverrides`) for
  context, vision, thinking, reasoning efforts/default and enabled; the
  override wins over manual entries and live discovery. Disabled models are
  hidden from the picker.
- Added a model override editor exposing context, input/output/cacheRead
  prices, visibility, vision/thinking/enabled tri-state and reset-to-live.
- `/api/show` capability probes remain TTL-cached and are invalidated on local
  pull/remove.
- Added override precedence and validation tests; 129/129.

## 0.1.23 — 2026-11-05

- Richer model catalog rows grouped by effective context, collapsible groups,
  drag reorder persisted as `modelOrder`, and context labels/badges.
- Added manual catalog entries/overrides with id, display name, context,
  max output, vision, thinking, reasoning efforts/default and tools. Entries
  merge over live discovery; disabled entries are hidden from the picker and
  invalid ids are rejected.
- Added model grouping/reorder/render tests and manual merge tests; 128/128.

## 0.1.22 — 2026-11-05

- Added `/ollama-context` with 4k/8k/16k/32k/64k/128k presets, custom token
  values, follow, status and reset. The override is session-scoped and wins
  over configured `num_ctx`; sessions remain isolated.
- Added an independent whole-attempt budget (`attemptTimeoutMs`, default off)
  for chat, catalog and web requests. Each retry gets a fresh budget; caller
  cancellation is distinguished from timeout.
- Added settings for the attempt budget and tests for budget/timeout/session
  isolation; 124/124 tests.

## 0.1.21 — 2026-11-05

- Added local Ollama model management: `/api/tags` disk inventory, `/api/ps`
  running models and VRAM, `/api/show` details, `/api/pull` progress streaming,
  and confirmed `/api/delete`. Cloud endpoints are rejected.
- Added `/ollama local [models|ps|show|pull|remove]` CLI commands; removal
  requires `--yes` and never forces a delete.
- Added the local models settings card with pull progress, disk/running totals,
  details and a two-step remove confirmation.
- Extended the mock Ollama contract with tags sizes, ps, pull and delete;
  119/119 tests.

## 0.1.20 — 2026-11-05

- Persisted the catalog snapshot under `$DSH_HOME/cache/dsh-ollama-cloud/`
  with atomic temp+rename writes, schema/endpoint validation, and corrupt-file
  recovery. Offline starts serve the last snapshot immediately.
- Added `autoRefresh` and `refreshMinutes` controls: mount refresh, periodic
  forced refresh, and a settings UI; turning auto-refresh off leaves the cache
  untouched.
- Retired models explicitly missing from `/api/show` (404/410), while
  transient show failures keep the previous model.
- Added cache, offline, retirement and settings tests; 115/115 tests.

## 0.1.19 — 2026-11-05

- Added configurable native generation defaults: temperature, top_k, top_p,
  min_p, seed, repeat_penalty, repeat_last_n, num_ctx, keep_alive and stop.
  Request options override config; Ollama-only fields are not sent to the
  OpenAI transport. Added settings fields for all values.
- Normalized thinking ladders: boolean switches become off/high, level lists
  are ordered and deduplicated, and known families get a default effort
  (GLM-5.x/Kimi K3 max, Kimi K2/DeepSeek V4/MiniMax M3 high, GPT-OSS medium,
  Nemotron low) only when that level is offered.
- Added generation/reasoning tests; 112/112 tests.

## 0.1.18 — 2026-11-05

- Added local/self-hosted Ollama mode: an explicit empty `apiKeyEnv` means no
  authentication. Native and OpenAI requests omit `Authorization`, the key pool
  returns a synthetic empty credential, and usage/balance requests are skipped.
- `/api/show` probing enriches local model discovery with context window,
  vision, tools and thinking capabilities; successful probes are cached for five
  minutes and cleared with the catalog cache or explicitly.
- Catalog discovery now falls back to `/api/tags` ids when `/v1/models` is
  empty and adopts `/api/show` metadata for local endpoints.
- Added local-mode, probe-cache and no-auth tests; 109/109 tests.

## 0.1.17 — 2026-11-05

- Added Ollama web capabilities behind `ctx.web`: a search provider and a fetch
  provider with id `ollama-cloud`, using `POST /api/web_search` and
  `POST /api/web_fetch` with the configured credential.
- Web requests fail closed on redirects, use a 15s per-attempt timeout, retry
  one pre-response transport/timeout failure, cap search results at 10 and
  bound fetched bodies at 256 KiB with a `truncated` result.
- Registered the providers only when the `web` service exists; selecting them is
  a profile policy (`web.searchProvider` / `web.fetchProvider`).
- Added a deterministic mock Ollama contract server and tests for
  `/api/tags`, `/api/show`, `/api/chat`, `/api/web_search` and `/api/web_fetch`.

## 0.1.16 — 2026-11-04

- Added DSH 0.2.2 support: `0.2.2-alpha.2`, `0.2.2-alpha.3` and `0.2.2-rc.1`
  are in `compatibility.dshReleases`; the accepted range is now
  `0.2.0-rc.2 || >=0.2.1-rc.2 <0.2.3-0` in `engines.dsh`,
  `compatibility.dsh` and every DSH peer dependency.
- Added the Cordis and Schemastery generations used by 0.2.2:
  `~4.0.6-alpha.1`/`~4.1.0` and `~3.18.6-alpha.1`/`~3.19.0`.
- Adapted host route registration to the 0.2.2 `WebRoute | WebResourceRoute`
  union; command handlers use `WebRoute['handler']` without changing runtime
  behavior.
- Verified 0.2.2-alpha.3 and 0.2.2-alpha.2 with typecheck/build and the key
  runtime suites; 0.2.2-rc.1 passes the full 99-test suite, typecheck and build.

## 0.1.15 — 2026-11-02

- Desktop write requests are no longer accepted from a cookie name and a
  Desktop user agent alone. After the loopback Host/socket checks, the plugin
  verifies the `dsh-auth-*` cookie against the host's authenticated
  `/api/version`; a 401/403 or a failed probe rejects the write. Forged
  Desktop headers now return 403 (#42).
- Truncated streams now fail instead of reporting success: the native parser
  rejects EOF before `done:true`, and the OpenAI parser rejects EOF before
  `[DONE]`/`finish_reason` without emitting `block-end` or `finish`. Malformed
  SSE JSON is an error instead of being skipped (#43).
- Added project-specific `AGENTS.md` and `index.md` with architecture,
  constraints, compatibility, testing, security, and deployment facts (#44).
- Investigated the dev-only Zod advisory (#46). DSH core packages pin
  `zod@4.4.3` exactly in rc.4, rc.5, and 0.2.2-alpha, so no in-range
  dependency update exists; forced overrides are not used. The production tree
  (`npm audit --omit=dev`) reports zero because the plugin has no runtime npm
  dependencies. The dev-only advisory remains tracked upstream.
- Removed the local multi-version `test:engine` loop. It created its own DSH
  runtime, installed a `file:` worktree package, and used forced cleanup,
  contrary to the project test-server rules. Compatibility checks now follow
  the approved test-server procedure in `docs/testing/test-server.md` (#47).
- SSE normalization now operates on the accumulated buffer, so CRLF split
  between network chunks and split UTF-8 sequences parse correctly (#48).
- Live catalog metadata is scoped by API base, pruned when models disappear,
  and invalidated together with the cache; a generation guard discards a
  background refresh that finishes after a clear (#49).
- Request analytics no longer deduplicates independent requests by timestamp;
  concurrent requests that start in the same millisecond and their errors are
  counted (#50).
- Per-field price overrides now win over generated off-peak rates; partial
  overrides apply only to the overridden field (#51).
- `/ollama test` disables reasoning, uses 64 tokens, and reports an empty or
  reasoning-only reply as an error instead of `OK` (#52).
- Analytics scans the newest projection files by mtime when the directory
  exceeds 5000 files and marks the report as truncated; the UI shows the
  incompleteness warning (#53).
- The update card distinguishes a failed registry check from “up to date” and
  offers a retry; the install button is disabled while the check has failed
  (#54).
- Quota labels, window labels and credit detail are localized in English and
  Chinese instead of rendering English strings directly (#55).
- Sensitive read routes (`state`, `analytics`, `usage`, `balance`) require a
  host-verified session cookie; `health` and `status` remain public (#56).
- The usage reader honors its 30-second failure cache, caches a total failure,
  and deduplicates concurrent reads (#57).
- Credential config patches and key writes are restricted to the plugin's
  `OLLAMA_*` namespace, closing the two-step `OTHER_PLUGIN_API_KEY` mutation
  path (#60).
- Saving or clearing a key refreshes server state without discarding an
  unsaved settings draft (#62).
- Added an explicit `showAllModels` switch: an empty `visibleModels` list with
  `showAllModels:false` now means “hide all” and survives save/reload; legacy
  configs with an absent switch keep the previous empty-means-all behavior
  (#63).
- Updated the design contract, README install examples and the default user
  agent to the current version (#59).
- Removed the unused SSE event parser and the redundant stored image `base64`
  field; transports keep using the single `dataUrl` representation (#58).

## 0.1.14 — 2026-10-29

- Model-scoped rejections (unsupported model or per-model quota) mark only that
  account+model for five minutes; the key remains usable for other and free
  models. Account-wide quota, credential and rate-limit rejections still cool
  the key.

## 0.1.13 — 2026-10-29

- Account cards now show per-account balance/remaining credits, purchased
  amount, reset date and the time of the last usage read (or the 5-hour/weekly
  bars for legacy accounts).
- Model-scoped rejections (unsupported model or per-model quota) now mark only
  that account+model for five minutes; the key stays usable for other and free
  models. Account-wide quota still cools the key.
- Added `npm run test:engine`: an isolated boot matrix that installs every
  declared `dshReleases` core, composes the plugin, checks `--dump-config` and
  waits for `/dsh-ollama/health` in a real web host. Supports
  `--versions 0.2.1-rc.4` for a single release.

## 0.1.12 — 2026-10-29

- The sidebar quota card and panel now pause polling while the document is
  hidden and refresh immediately when it becomes visible again.
- Settings gained a **Service status** row: a local, keyless probe of the
  public tag endpoint with latency, checked time and an error state. Ollama
  Cloud has no public status page, so this row reports host-to-gateway
  reachability only.
- Error mapping now recognizes context-window overflow (using the harness
  `CONTEXT_WINDOW_EXCEEDED_CODE`), model capability rejections for images/tools
  and oversized request bodies, instead of returning a generic 400 message.

## 0.1.11 — 2026-10-29

- Compatibility declarations now use the same-channel range
  `0.2.0-rc.2 || >=0.2.1-rc.2 <0.2.2-0` in `engines.dsh`,
  `compatibility.dsh` and all DSH peer dependencies. Future `0.2.1-rc.*`
  releases are admitted without a new plugin release; `dshReleases` remains the
  tested engine matrix. A compatibility test guards the range, release list and
  devDependency versions.
- The model catalog is stale-while-revalidate: a cached catalog is returned
  immediately after its TTL and refreshed in the background; only the first
  load waits for the network. A failed background refresh keeps the cached rows.
- Tool schema normalization is memoized per `parameters` object with a
  `WeakMap`, so large MCP tool lists are not re-normalized on every request.

## 0.1.10 — 2026-10-28

- Stabilized the native stream parser tests: a referenced keep-alive holds the
  test event loop until idle/abort rejections settle, a guard timeout turns a
  missed rejection into a readable failure, and the idle-cancel assertion polls
  instead of racing the cancel callback. Production behavior is unchanged; the
  idle timer stays unref'd. Verified with three concurrent `npm test` runs and
  preflight's configured test run.

## 0.1.9 — 2026-10-28

- Support DSH core `0.2.1-rc.4`: `compatibility.dshReleases`, `engines.dsh` and
  every `@deepseek-ai/dsh-*` peer range now include it; devDependencies and the
  lockfile are pinned to rc.4. Verified with `npm run check` (59/59) and an
  isolated rc.4 web profile (activation, settings, catalog and a real request).

## 0.1.8 — 2026-10-26

- Support DSH core `0.2.1-rc.3`: `compatibility.dshReleases`, `engines.dsh` and
  every `@deepseek-ai/dsh-*` peer range now include it; devDependencies and the
  lockfile are pinned to rc.3. Verified with `npm run check` (59/59) and three
  concurrent test runs.

## 0.1.7 — 2026-10-22

- Identify the Desktop renderer by the signed host auth cookie plus the desktop
  user agent when Origin and Referer are absent (the dsh-app protocol strips
  both). Plain LAN clients without either still receive 403 (#28).

## 0.1.6 — 2026-10-22

- Accept the DSH Desktop renderer origin `dsh-app://app` on write routes after
  the loopback Host and socket checks. Without this explicit exception the
  same-origin guard in 0.1.5 rejected every Desktop settings write (#28).

## 0.1.5 — 2026-10-22

- Write routes now require an `Origin` or `Referer` whose host matches `Host`;
  a request with neither is rejected with 403. This closes the LAN-bridge path
  that rewrites both Host and socket to loopback (#28).
- Added route-guard tests for 405, non-loopback Host/socket, cross-origin and
  missing sources, plus native stream parser tests for text, thinking, tool
  calls, in-band quota errors, aborts, idle timeouts, abrupt closes and empty
  streams (#26).
- `prepare` now sends tsdown output to stderr, so `npm pack --json` stays
  parseable and preflight can inspect the package (#25).
- DESIGN.md now records the 64-token Test connection budget and its reason (#27).

## 0.1.4 — 2026-10-21

- Model list rows now use the reference three-column grid: badges live inside
  the name cell, so rows no longer stretch, wrap into empty gaps or truncate the
  model id to a single character (#20).
- The sidebar quota card uses the reference 16px ring and no longer appends the
  internal `default` account label. An optional `planLabel` (for example `PRO`)
  can be shown next to the provider name instead (#21).

## 0.1.3 — 2026-10-21

- Aligned README documentation trio with dsh-documentation-standard: added standardized Hero headers, goodandready.app hub badges, support tables, and Mermaid architecture diagrams across English, Russian, and Chinese documentations.
- Updated installation instructions and package version parity.

## 0.1.2 — 2026-10-21

- Test connection falls back to the reasoning text when a thinking model returns
  no content, and uses a 64-token budget (#17).
- Production acceptance of 0.1.1 confirmed chat, catalog and balance; the probe
  is the only follow-up defect.

## 0.1.1 — 2026-10-21

Audit fixes (Gitea #1–#15):

- A transient transport/timeout/server failure no longer cools down the only
  configured account; the harness retry policy can recover. Credential and quota
  rejections still cool the key (#1).
- Removed the unimplemented `toolUpdate: 'addition-only'` declaration so the
  model always receives the full tool list (#2).
- `/dsh-ollama/key` and `/key/clear` only accept this plugin's credential
  references (`apiKeyEnv`, configured account refs and `OLLAMA_*`) (#3).
- The sidebar quota card honors `showSidebarQuota`, stays unmounted while the
  setting is off and stops polling `/state` (#4).
- The injected stylesheet carries `data-dsh-plugin` so neighbouring plugin
  cleanup cannot strip it (#5).
- Analytics uses the shared `estimateCost` implementation and applies
  `priceOverrides` (#7).
- Empty catch blocks report through `bestEffortFailed` at debug level (#8).
- Removed unused modules and exports (`quota-runway`, `requireImages`,
  `clearAnalyticsCache`, `PLUGIN_PROVIDERS`, `showUrlFor`) (#9).
- Heatmap and theme values no longer hardcode colors (#10).
- Test-connection requests disable thinking and use a 32-token budget (#11).
- The request log is flushed on shutdown (#12).
- Architecture documentation consolidated into `docs/design/DESIGN.md`; the
  design contract lives in `docs/design/DESIGN.md` (#13).
- Added wiring, analytics, route-guard and adapter regression tests (#14).
- Account rows show the 7-day spend without a meaningless percentage (#15).

## 0.1.0

Initial release.

- Registers the `ollama-cloud` provider route for DeepSeek Harness.
- Native `/api/chat` transport (NDJSON) with thinking, tool calls, images and usage counters.
- OpenAI-compatible `/v1/chat/completions` transport selectable per model.
- Live model catalog from `/v1/models` enriched with `/api/tags` capabilities, plus an offline snapshot.
- Balance from `/api/balance` (credits and legacy percentage windows) and spend from `/api/usage`
  with 24-hour, 7-day and 30-day windows and per-model groups.
- Multi-account rotation before the first streamed token, persistent cooldowns, sticky sessions and
  model → account glob rules.
- Price estimates including off-peak rates and per-model overrides.
- Settings page, sidebar quota card, quota/analytics panel with a request heatmap, `/ollama` command,
  TUI settings section and one-click plugin update.
