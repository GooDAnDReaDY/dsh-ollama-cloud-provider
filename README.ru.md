# 📦 @goodandready/dsh-ollama-cloud-provider

<div align="center">

<h3>Плагин-провайдер Ollama Cloud для DeepSeek Harness</h3>

<p>
  <a href="https://goodandready.app/"><img src="https://img.shields.io/badge/🌐_DSH_Hub-goodandready.app-ff4500.svg?style=for-the-badge&labelColor=1a1a2e" alt="Витрина GoodAndReady"></a>
  <a href="https://www.npmjs.com/package/@goodandready/dsh-ollama-cloud-provider"><img src="https://img.shields.io/npm/v/@goodandready/dsh-ollama-cloud-provider?style=for-the-badge&color=crimson&logo=npm" alt="npm версия"></a>
  <a href="https://github.com/GooDAnDReaDY/dsh-ollama-cloud-provider/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg?style=for-the-badge" alt="Лицензия"></a>
</p>

</div>

<table align="center">
  <tr>
    <td align="center">
      ⭐ <strong>Если вам нравится этот плагин, поставьте ему Star на GitHub</strong> — это покажет мне, что плагин полезен, и добавит мотивации продолжать его развитие.
      <br><br>
      🐛 <strong>Если вы нашли баг или хотите предложить новую функцию</strong>, создайте Issue на GitHub на любом языке — я рассмотрю предложение и реализую полезные улучшения в одной из следующих версий плагина.
    </td>
  </tr>
</table>

---

Плагин-провайдер **Ollama Cloud** для [DeepSeek Harness](https://deepseek-harness.github.io/deepseek-harness/) (dsh).

Плагин регистрирует один нативный LLM-маршрут `ollama-cloud` (`https://ollama.com`) и поддерживает два протокола передачи данных:

| Транспорт | Эндпоинт | Назначение |
|---|---|---|
| `native` (по умолчанию) | `POST /api/chat` | thinking, вызовы инструментов (tool calls), счётчики usage (NDJSON) |
| `openai-chat` | `POST /v1/chat/completions` | Совместимость с OpenAI API и резервный транспорт (SSE) |

Ключи разрешаются динамически на каждый вызов: смена credential применяется мгновенно без перезапуска сервера.

## Архитектура

```mermaid
graph LR
    subgraph DSH["Ядро DeepSeek Harness"]
        Agent["DSH Агент / Чат"]
        Creds["Сервис учетных данных / окружение"]
    end

    subgraph Plugin["dsh-ollama-cloud-provider"]
        Router{"Маршрут: ollama-cloud"}
        Pool["Пул аккаунтов<br/>ротация, cooldown, sticky"]
        Catalog["Живой каталог<br/>/v1/models + /api/tags"]
        Usage["Баланс и расход<br/>/api/balance + /api/usage"]

        subgraph Transports["Протоколы передачи"]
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

## Полный обзор возможностей

- **Два транспорта**, выбираемые индивидуально для каждой модели: нативный протокол Ollama API (NDJSON) и совместимый шлюз OpenAI (SSE).
- **Поддержка всех режимов**: текст, reasoning/thinking, вызовы функций/инструментов, изображения (vision), подсчёт токенов и finish reasons на обоих транспортах.
- **Уникальные идентификаторы вызовов инструментов**: генерация глобально уникальных ID для каждого шага исключает коллизии в мультишаговых сессиях агентов и защищает журнал сессий DSH от повреждения.
- **Живой каталог моделей**: автоматическое чтение `GET /v1/models`, дополненное флагами возможностей `capabilities` (`tools`, `thinking`, `vision`) из `GET /api/tags`.
- **Точные лимиты и метаданные**: контекстное окно, входные модальности, уровни reasoning и значение по умолчанию, статус поддержки инструментов и видимость в API.
- **Баланс и аналитика расхода**: интеграция с официальными облачными эндпоинтами `/api/balance` и `/api/usage` — включённые и купленные кредиты, расход за 24 часа / 7 дней / 30 дней, а также группировка по моделям.
- **Пул аккаунтов с авто-ротацией до первого токена**: при получении 401, 403, 429 или ответа об исчерпании квоты ключ переводится в cooldown, а запрос автоматически перенаправляется на следующий доступный аккаунт. Состояния cooldown сохраняются между перезапусками по SHA-256 fingerprint.
- **Sticky sessions**: закрепление одного аккаунта за конкретным диалогом, плюс гибкие правила `модель ➔ аккаунт` по glob-паттернам.
- **Раздельные таймауты стрима**: `firstChunkTimeoutMs` ограничивает ожидание первого события и допускает ротацию аккаунта; `idleChunkTimeoutMs` прерывает зависший стрим после старта без повтора; `maxAttemptTimeoutMs` задаёт общий бюджет попытки.
- **Ограничитель параллельности на аккаунт**: `maxConcurrentPerAccount` распределяет параллельные запросы по свободным аккаунтам, ставит лишние в FIFO-очередь с отменой и отдаёт счётчики `inFlight`/`queued` в `/state` и `/status`.
- **Circuit Breaker upstream**: открывается после серии 502/503/504/network/timeout, пропускает одну half-open пробу и быстро отклоняет запросы с подсказкой повтора; строгий `Retry-After` (секунды или HTTP-date) управляет ретраями и cooldown с cap и jitter ±15%.
- **Ремонт tool-call аргументов**: детерминированная нормализация слегка битых аргументов (markdown-обёртка, хвостовые запятые, сырые переводы строк, двойная сериализация) до передачи событий в DSH. Валидный JSON проходит быстрый путь, обрыв `length` никогда не дописывается, счётчик `repairedToolCalls` пишется в request-log (#197).
- **Адаптивное здоровье аккаунтов**: опциональная `routingStrategy: adaptive` оценивает аккаунты по затухающей доле ошибок и TTFT; новые аккаунты стартуют нейтрально, явные правила и здоровый sticky сохраняют приоритет, метрики видны в `/status` (#190).
- **Цепочки fallback-моделей**: правила `fallbackChains` (`pattern → fallbacks`) переключают модель только до начала стриминга, когда все аккаунты основной модели исчерпаны (429/503/504/408, квота модели, неподдерживаемая модель). Не более 3 переключений за ход, дедупликация, проверка vision/tools, поля `requestedModel`/`servedModel`/`fallbackReason` в request-log (#189).
- **Диагностика аккаунтов**: `POST /dsh-ollama/accounts/probe` проверяет все ключи с ограниченной параллельностью и таймаутом 8 с, не возвращает ключи и сырые заголовки и питает таблицу «Проверить все» в настройках; `POST /dsh-ollama/cooldowns/reset` принимает `{ accountId }` для точечного сброса (#191).
- **Авто-калибровка контекста**: ошибки переполнения контекста классифицируются, фактический предел сохраняется как `calibratedContextWindow` на 7 дней в кэше каталога, выполняется один безопасный pre-response retry с уменьшенным `num_ctx`; сообщения не обрезаются, а переполнение промпта даёт понятную ошибку (#204).
- **Автоматический fallback транспорта**: опция `autoTransportFallback` один раз повторяет запрос на другом транспорте до стриминга при 500/502/422 или `MALFORMED_RESPONSE` для унаследованного транспорта, пишет `transportUsed`/`transportFallback` в request-log и запоминает рабочую пару `(model, transport)` на 30 минут; явный per-model транспорт не переопределяется (#206).
- **Ping модели**: `POST /dsh-ollama/models/ping`, `/ollama ping <model>` и кнопка **Test** в карточке моделей отправляют минимальный запрос (`max_tokens: 16`, reasoning off, таймаут 15 с) с single-flight и лимитом 1 запрос в 3 с на модель; ответ содержит `accountLabel`, `transport`, `ttftMs`, `totalMs`, `httpStatus` и санитизированную ошибку; запись помечается `isProbe: true` и исключается из heatmap-аналитики (#208).
- **Санитизированный диагностический бандл**: `GET /dsh-ollama/diagnostics`, `/ollama diag` и **Copy diagnostics** формируют allowlisted-отчёт ≤32 KiB с версиями, состоянием runtime/circuit/cooldown/кэша каталога и последними 10 метаданными запросов после двойной санитизации токенов, заголовков, локальных путей и приватных IP (#209).
- **Переносимость конфигурации**: `GET /dsh-ollama/config/export` и `POST /dsh-ollama/config/import` (с `dryRun`-предпросмотром) переносят allowlisted JSON без API-ключей, токенов и локальных путей; импорт маппит `accountRules` по меткам существующих аккаунтов, валидирует URL SSRF-валидатором, отбрасывает секреты/неизвестные поля, отклоняет `__proto__`/`constructor`/`prototype` и ограничен 128 KiB (#202).
- **Кэш web-поиска/загрузки**: bounded in-memory TTL-кэш на провайдера (100 записей; 600 с поиск / 900 с загрузка по умолчанию, `webCacheTtlSec: 0` отключает) с single-flight, обходом `fresh: true` и счётчиками `webSearchCalls`/`webFetchCalls`/`webCacheHits` в `/status` и `/analytics`; ошибки и невалидные URL не кэшируются (#199).
- **Умный бюджет инструментов**: `toolPriorityPatterns` и `toolExcludePatterns` отбирают инструменты до лимита 128, защищая core harness tools; request-log/state/status отдают `toolsTotal`, `toolsSent`, `toolsDroppedCount`, `toolsDroppedSample`, а настройки показывают компактный бейдж отброшенных инструментов (#195).
- **Закрепление и фильтрация моделей**: `pinnedModels` идут первыми, `hiddenModels` скрываются из пикера, но остаются доступны по прямому id/fallback-цепочкам; в настройках — Pin/Unpin, Hide/Show, поиск и фильтры All/Pinned/Coding/Vision/Thinking/Tools/128k+/Hidden (#198).
- **Бюджетные guardrails**: `budgetGuardrails` предупреждает один раз в день/сессию по порогам токенов/оценочной стоимости и может заблокировать запрос до сети структурированной ошибкой с текущим/максимальным значением; редактируется в карточке квоты (#192).
- **Гибридный пул cloud + local**: аккаунт может быть `kind: local` со своим `apiBase` и опциональным ключом, флагом `fallbackOnly`, коротким discovery `/api/tags` (`local/` префикс моделей), fallback при облачном 503 и нулевой стоимостью/пометкой `local`; link-local, metadata, embedded credentials и не-HTTP схемы по-прежнему запрещены (#193).
- **Оценка стоимости**: тарификация по официальному прайс-листу Ollama Cloud, включая ночные скидки (off-peak rates) и возможность ручного переопределения цен на модель.
- **Интерфейс в браузере (Web UI)**:
  - **Настройки → Ollama Cloud**: управление ключами, отображение баланса, пул аккаунтов, правила маршрутизации, allowlist моделей, выбор транспорта.
  - **Карточка квоты в сайдбаре**: кольцевой индикатор с наиболее загруженным окном и детализацией остатка кредитов (по умолчанию выключена и не нагружает сеть фоновыми опросами; рядом с названием можно показать `planLabel`, например `PRO`).
  - **Центральная панель квот**: окна расходов, разбивка по моделям, трейс маршрутизации, аналитика токенов и интерактивный heatmap запросов.
- **Команда `/ollama`**: статус провайдера, квоты, баланс, список аккаунтов, моделей, правил, `test [model]`, `ping <model>` и `diag`.
- **Интеграция с терминалом (TUI)**: специальная секция настроек в терминальном режиме.
- **One-Click обновление плагина**: проверка npm registry и кнопка обновления в Web UI; профиль определяется через `DSH_PROFILE_DIR`, `DSH_HOME` или `~/.dsh`, при конфликте имени и каталога установка отклоняется.

## Requirements / Требования

- **DeepSeek Harness**: `0.2.0-rc.2 || >=0.2.1-rc.2 <0.2.3-0 || >=0.2.2-0 <0.2.3-0 || >=0.3.0-alpha.1 <0.4.0-0 || >=0.2.3-0 <0.2.4-0 || >=0.4.0-rc.1 <0.5.0-0` (профили desktop и web).
- **Node.js**: `>=22.0.0`.
- **Аккаунт Ollama Cloud**: один или несколько действующих API-ключей Ollama Cloud или совместимого прокси.

## Установка

Установите опубликованный пакет из registry:

```bash
dsh plugin --profile web add @goodandready/dsh-ollama-cloud-provider@0.1.51
# DSH Desktop:
dsh plugin --profile desktop add @goodandready/dsh-ollama-cloud-provider@0.1.51
```

После установки перезапустите dsh (или DSH Desktop) и выберите **Ollama Cloud** в списке моделей.

Поддерживаемый источник установки — точная версия из registry. Сборка из исходников нужна только
при разработке самого плагина; см. `README.md`, раздел Development.

## Веб-поиск и загрузка страниц

Если в DSH есть сервис `web`, плагин регистрирует Ollama Cloud как провайдера поиска и загрузки
страниц (`id: ollama-cloud`). Используются `POST <apiBase>/api/web_search` и
`POST <apiBase>/api/web_fetch` с тем же credential reference, что и чат. Редиректы запрещены,
транспортный сбой повторяется один раз, результаты поиска ограничены 10, текст страницы — 256 KiB.

Повторные вызовы обслуживает bounded in-memory TTL-кэш с single-flight и обходом `fresh: true`; счётчики `webSearchCalls`/`webFetchCalls`/`webCacheHits` видны в `/status` и `/analytics`, ошибки и невалидные URL не кэшируются (#199).

```yaml
- id: web
  config:
    searchProvider: ollama-cloud
    fetchProvider: ollama-cloud
```

## Конфигурация

```yaml
- id: llm-ollama-cloud
  name: "@goodandready/dsh-ollama-cloud-provider"
  config:
    apiKeyEnv: OLLAMA_API_KEY      # имя переменной или credential
    # apiKey: ...                  # только в composition, не коммитить в git
    transport: native              # native | openai-chat
    autoTransportFallback: false   # один retry на других транспортах pre-response
    requestTimeoutMs: 300000
    streamIdleTimeoutMs: 300000
    visibleModels: []
    modelTransports: {}
    # pinnedModels: [gpt-oss:120b]
    # hiddenModels: [tiny:1b]
    # toolPriorityPatterns: [mcp__critical__*]
    # toolExcludePatterns: [mcp__noisy__*]
    # webCacheTtlSec: 600            # 0 отключает web-кэш
    # budgetGuardrails:
    #   warnQuotaPercent: 80
    #   dailyTokenLimit: null
    #   dailySpendUsdLimit: null
    #   sessionTokenLimit: null
    #   hardLimitAction: warn       # warn | block
    accounts:
      - label: Work
        apiKeyEnv: OLLAMA_API_KEY_2
      # - label: Local
      #   kind: local
      #   apiBase: http://127.0.0.1:11434
      #   fallbackOnly: true
    activeAccount: ''              # метка для принудительного закрепления
    stickySession: true
    routingStrategy: ordered       # ordered | adaptive
    # fallbackChains:
    #   - pattern: "qwen3-coder*"
    #     fallbacks: [deepseek-v3.2]
    #     enabled: true
    showSidebarQuota: false
    planLabel: ''                  # необязательно, например PRO
```

Все поля, кроме `apiKey`, доступны для изменения в интерфейсе настроек DSH.

### Справочник настроек

| Поле | По умолчанию |
|---|---|
| `apiKeyEnv` | `OLLAMA_API_KEY` |
| `apiKey` | — (только composition) |
| `apiBase` | `https://ollama.com` |
| `openAiBase` | `https://ollama.com/v1` |
| `usageUrl` | `https://ollama.com/api/usage` |
| `balanceUrl` | `https://ollama.com/api/balance` |
| `transport` | `native` |
| `modelTransports` | `{}` |
| `requestTimeoutMs` | `300000` |
| `streamIdleTimeoutMs` | `300000` |
| `firstChunkTimeoutMs` | `attemptTimeoutMs` или `streamIdleTimeoutMs` |
| `idleChunkTimeoutMs` | `streamIdleTimeoutMs` |
| `attemptTimeoutMs` | `0` (выключен) |
| `maxAttemptTimeoutMs` | `attemptTimeoutMs` |
| `maxConcurrentPerAccount` | `0` (выключен) |
| `queueTimeoutMs` | `15000` |
| `circuitBreakerEnabled` | `true` |
| `autoTransportFallback` | `false` |
| `circuitBreakerFailureThreshold` | `5` |
| `circuitBreakerWindowMs` | `60000` |
| `circuitBreakerOpenMs` | `30000` |
| `retryMaxRetries` | `0` |
| `retryBaseDelayMs` | `250` |
| `retryMaxDelayMs` | `2000` |
| `retryJitter` | `0.2` |
| `visibleModels` | `[]` |
| `showAllModels` | `false` |
| `modelVisibility` | `{}` |
| `manualModels` | `[]` |
| `modelOverrides` | `{}` |
| `modelOrder` | `[]` |
| `pinnedModels` | `[]` (закреплённые модели идут первыми) |
| `hiddenModels` | `[]` (скрыты в пикере, но доступны по id) |
| `toolPriorityPatterns` | `[]` |
| `toolExcludePatterns` | `[]` |
| `budgetGuardrails` | предупреждения выключены |
| `webCacheTtlSec` | 600/900 по умолчанию (`0` отключает) |
| `filterModelsByPlan` | `true` |
| `contextWindow` | из метаданных модели |
| `contextWindowOverrides` | `{}` |
| `maxOutputTokens` | из метаданных модели |
| `temperature`, `topK`, `topP`, `minP` | значение провайдера |
| `seed`, `repeatPenalty`, `repeatLastN` | значение провайдера |
| `numCtx`, `keepAlive`, `stop` | значение провайдера |
| `autoRefresh` | `true` |
| `refreshMinutes` | `1440` (`0` — только при старте) |
| `accounts` | `[]` (опционально `kind: local`, `apiBase`, `fallbackOnly`) |
| `modelAccountRules` | `[]` |
| `stickySession` | `true` |
| `routingStrategy` | `ordered` (`ordered` \| `adaptive`) |
| `fallbackChains` | `[]` |
| `activeAccount` | `""` |
| `showSidebarQuota` | `false` |
| `planLabel` | `""` |
| `priceOverrides` | `{}` |
| `userAgent` | `dsh-ollama-cloud-provider/<версия>` |

### Получение и хранение ключей

1. `config.apiKey` в файле конфигурации (`role('secret')`).
2. Системный сервис учетных данных DSH по имени `apiKeyEnv` (по умолчанию `OLLAMA_API_KEY`).
3. Переменные окружения процесса, `.env` проекта или `$DSH_HOME/.env`.

Ключ создается в личном кабинете: <https://ollama.com/settings/keys>. Ключи бессрочные; облачный API принимает только заголовок `Authorization: Bearer`.

### Пул аккаунтов и ротация

Дополнительный аккаунт добавляется в **Настройки → Ollama Cloud → Аккаунты**: укажите имя метки и credential reference (например, `OLLAMA_API_KEY_2`), вставьте токен и сохраните. Ротация происходит **строго до начала генерации потока**: отклонённый ключ получает cooldown, а запрос повторяется со следующим готовым аккаунтом.

Состояния cooldown сохраняются в `~/.dsh/storages/dsh-ollama/cooldowns.json` по SHA-256 хешу ключа. Ошибки авторизации (401/403) охлаждают ключ на 5 минут вместо суток, ошибки квоты учитывают Retry-After. Сбросить охлаждение можно глобально кнопкой «Сбросить охлаждение», точечно из строки аккаунта/результата проверки, либо вызовом `POST /dsh-ollama/cooldowns/reset` с необязательным `{ "accountId": "<метка>" }` (неизвестный аккаунт даёт 404). Кнопка «Проверить все» запускает безопасную read-only проверку и показывает статус, задержку, причину cooldown и модельные метки по каждому аккаунту; ключи и сырые заголовки не возвращаются.

### Адаптивный роутинг и цепочки fallback

При `routingStrategy: adaptive` аккаунты ранжируются по затухающему рейтингу здоровья (свежие ошибки и TTFT); аккаунты без истории получают нейтральный скор, явные `modelAccountRules` и здоровый sticky сохраняют приоритет. Снимки здоровья по аккаунтам отдаются в `GET /dsh-ollama/status`.

`fallbackChains` переключают модель только при исчерпании всех аккаунтов основной модели до начала стриминга (429/503/504/408, модельная квота, неподдерживаемая модель). Уже опробованные модели пропускаются, лимит — 3 переключения за ход; запросы с изображениями/инструментами пропускают модели без нужной возможности:

```yaml
fallbackChains:
  - pattern: "qwen3-coder*"
    fallbacks: ["deepseek-v3.2"]
    enabled: true
```

### Правила привязки «модель ➔ аккаунт»

```yaml
modelAccountRules:
  - pattern: "*flash*"
    account: "Work"
```

Первый совпавший glob-паттерн направляет модель на указанный аккаунт, остальные аккаунты остаются в резерве.

## Баланс и мониторинг расхода

- `GET /api/balance` — поддерживает новый формат (`included.balance_usd`, `allowance_usd`, `period`, `purchased.balance_usd`) и legacy-формат (`session` / `weekly` с `remaining_percent`).
- `GET /api/usage?range=24h|7d|30d&group_by=model` — суммарные показатели и разбивка по моделям.

Эндпоинт `/api/usage` ограничен лимитом в **10 запросов в минуту**, поэтому баланс кэшируется на 60 секунд, статистика расхода — на 120 секунд. Фоновых опросов нет; временная недоступность квот не прерывает работу чата.

## Страница настроек Web UI

В разделе **Настройки → Ollama Cloud**:
- **Key**: статус ключа, вставка, очистка, кнопка **Test connection**.
- **Balance & Usage**: шкалы кредитов, окна расходов, предупреждения при 80% и 95%.
- **Accounts**: управление пулом дополнительных учетных записей, кнопка «Проверить все» (статус, задержка, причина cooldown, модельные метки) и точечный сброс охлаждения по аккаунту.
- **Service status**: доступность, задержка и время последней проверки.
- **Model rules**: настройка правил ротации по моделям.
- **Routing**: sticky-сессия для диалога и стратегия `ordered`/`adaptive`.
- **Fallback chains**: упорядоченные цепочки fallback-моделей с переключателем.
- **Models**: поиск, принудительное обновление каталога моделей, allowlist, переопределение транспорта (или наследование значения по умолчанию) и кнопка **Test** для одной модели с TTFT/общим временем и санитизированной ошибкой.
- **Manual catalog entries**: добавление моделей, которых нет в каталоге.
- **Generation defaults**: параметры сэмплинга и лимиты вывода.
- **Connection**: базовые адреса, таймауты, лимиты токенов, переопределение контекста.
- **Timeouts & protection**: раздельные таймауты первого чанка/простоя/бюджета, лимит параллельности с таймаутом очереди, Circuit Breaker и автоматический fallback транспорта.
- **Discover**: проверка несохранённого эндпоинта одноразовым ключом.
- **Sidebar**: показ карточки квоты и метка плана.
- **Config portability**: **Export** выгружает allowlisted JSON, **Import** сначала показывает dry-run-дифф и предупреждения, затем применяет настройки; секреты в файл не попадают.
- **Diagnostics**: **Copy diagnostics** копирует санитизированный Markdown-отчёт и показывает selectable textarea, если clipboard недоступен.
- **Plugin update**: проверка обновлений и кнопка **Update now**.

Хост также обслуживает `/dsh-ollama/config/export`, `/config/import`, `/models/ping` и `/diagnostics`: экспорт/диагностика защищены read-only Host/Origin и allowlist-санитизацией; импорт требует полный write guard и ограничен 128 KiB; ping модели — single-flight, лимит 3 с и таймаут 15 с.

## Команды CLI

```bash
/ollama status            # статус провайдера, квоты, модели
/ollama usage             # окна расходов и статистика по моделям
/ollama balance           # баланс кредитов
/ollama accounts          # список аккаунтов и их расход
/ollama models            # каталог моделей и параметры
/ollama rules             # правила модель ➔ аккаунт
/ollama test [model]      # проверочный запрос к модели
/ollama ping <model>      # живая диагностика модели: TTFT/время/аккаунт/транспорт
/ollama diag              # готовый к копированию санитизированный Markdown-отчёт
```

## Проверенные факты API (2026-10-21)

- `GET https://ollama.com/v1/models` возвращает стандартный `data[]` и расширенный массив `models[]` с метаданными контекста и модальностей.
- `GET https://ollama.com/api/tags` служит источником флагов `capabilities` по моделям.
- Нативный `/api/chat` передает NDJSON с подробной статистикой токенов в финальном объекте.
- Совместимый эндпоинт OpenAI `/v1/chat/completions` поддерживает стриминг, инструменты, зрение (vision) и `reasoning_effort`.

## Безопасность

- Write-маршруты требуют loopback-сокет, same-origin `Origin`/`Referer` и проверку подлинности хоста; DNS-имя никогда не считается loopback.
- Маршрут обновления принимает Desktop-рендерер только после проверки его cookie `dsh-auth-*` через локальный хост, как и остальные write-маршруты.
- Ключи читаются через сервис учётных данных DSH; браузер узнаёт только факт наличия ключа, но не его значение.
- Собственные адреса эндпоинтов должны быть абсолютными `http(s)` без встроенных учётных данных и фрагментов; link-local и metadata-адреса отклоняются.
- `/status` кэшируется на 10 секунд, а маршруты обновления, теста, поиска эндпоинтов, проверки аккаунтов и ping модели ограничены по частоте и выполняются в единственном экземпляре; импорт конфигурации ограничен 128 KiB, диагностика — 32 KiB.
- Проверка аккаунтов возвращает только статус, задержку, метаданные cooldown и санитизированную сводку ошибки; API-ключи и сырые заголовки upstream не покидают хост.
- Экспорт конфигурации использует явный allowlist без ключей, токенов, имён env и локальных путей; импорт ограничен 128 KiB, валидирует URL через SSRF-валидатор, отбрасывает секреты/неизвестные поля и отклоняет `__proto__`/`constructor`/`prototype`.
- Диагностика применяет строгий allowlist и двойную санитизацию токенов, заголовков `Authorization`/cookie, локальных путей и приватных IP; отчёт ограничен 32 KiB и не выводит сырой env или полный конфиг.

## Диагностика

- **В списке моделей пусто** — проверьте `GET /dsh-ollama/health`: поле `providerError` называет причину. Проверьте `apiBase`, сеть и ключ.
- **401/403** — ключ отклонён и остывает 5 минут; исправьте credential, затем сбросьте cooldowns в настройках или вызовите `POST /dsh-ollama/cooldowns/reset`.
- **Все аккаунты остывают** — ошибка содержит оставшееся время и причину (`INVALID_CREDENTIAL`, `QUOTA`, `RATE_LIMIT`).
- **У агента нет shell** — Ollama Cloud отклоняет запрос, где объявлено больше 128 инструментов, поэтому плагин ограничивает список. Сначала идут базовые инструменты харнесса, затем прочие встроенные, затем объявления `mcp__*`, поэтому крупный MCP-набор усекается раньше, чем может пропасть `pwsh` (Windows) или `bash` (POSIX). Если ограничение всё же что-то выбросило, одно предупреждение перечисляет имена.
- **Расход «недоступен» после нескольких обновлений** — `/api/usage` допускает 10 запросов в минуту; плагин сообщает `usage rate limit reached; retry shortly`. Подождите минуту.
- **Переполнение контекста** — адаптер извлекает фактический предел из ошибки upstream, кэширует его на 7 дней и один раз повторяет запрос с меньшим `num_ctx`; если промпт сам слишком велик, возвращается понятная ошибка с пределом без обрезки сообщений.
- **Fallback-модель не срабатывает** — переключение происходит только до старта стриминга и только на 429/503/504/408, модельную квоту или неподдерживаемую модель; запросы с vision/tools пропускают модели без нужной возможности.
- **Нативный транспорт отдаёт 500 на tools** — включите `autoTransportFallback`: следующие 30 минут запросы пойдут через рабочий транспорт; явный per-model транспорт отключает fallback. Проверьте `/ollama ping <model>` или кнопку **Test** — там видны транспорт, аккаунт и TTFT.
- **Кнопка обновления неактивна** — CLI DSH не найден в runtime; установите точную версию через `dsh plugin --profile web add ...@<версия>`.
- **Настройки read-only** — сервис настроек хоста только для чтения; Save отключён, бейдж объясняет причину.
- **502/504 от шлюза** — ключ переключается на следующий аккаунт; в таблице маршрутизации видно `rotation`.

## Ограничения

- Облако используется по умолчанию; локальные серверы Ollama поддерживаются только как явные opt-in аккаунты `kind: local` с пользовательским `apiBase`; плагин не сканирует LAN и не управляет сервисом Ollama.
- Эмбеддинги (embeddings) в облачном API не предоставляются.
- Файловые вложения передаются текстовыми дескрипторами (handle), а не бинарными байтами.
- Интерфейс требует web-профиль; в терминальном TUI доступны команда `/ollama` и маршрут модели.

## Лицензия

MIT © [GooDAnDReaDY](https://github.com/GooDAnDReaDY). См. [LICENSE](./LICENSE) и [NOTICE](./NOTICE).
