# AI VARSH Backend Architecture, Security & Production Readiness Guide

Production REST backend for **AI VARSH** (`https://api.aivarsh.in`) built with **Node.js + TypeScript (Native ESM)** on **Vercel Serverless Functions** inside the existing Vite + React repository, backed by **PostgreSQL** (`pg`), **AES-256-GCM** encrypted token persistence, **Meta WhatsApp Cloud API**, and **Google Gemini** (`@google/genai`).

---

## 1. Architecture Overview

- **Runtime & Module System:**
  - Node.js Serverless Functions using Web Standard `Request` / `Response` (`export default { async fetch(request) }`).
  - Native ESM (`"type": "module"`, `tsconfig.api.json` with `module: "nodenext"`, explicit `.js` relative import specifiers).
- **Routing Separation (`vercel.json`):**
  - `/api/*` requests are routed directly to Vercel Serverless Functions under `api/`.
  - Frontend SPA routes (`/`, `/privacy`, `/terms`, `/support`, `/data-deletion`, `/whatsapp-connect`, `/offbeat`) are preserved cleanly via `"cleanUrls": true` and `"/((?!api(?:/|$)).*)" -> "/"`.
  - `"functions": { "api/**/*.ts": { "includeFiles": "lib/**" } }` ensures all backend libraries are bundled reliably.
- **Directory Layout:**

```text
api/
├── health.ts                          # GET /api/health (liveness)
├── ready.ts                           # GET /api/ready (DB, crypto, Meta, Gemini readiness)
└── v1/
    └── whatsapp-ai/
        ├── oauth/
        │   ├── start.ts               # GET /api/v1/whatsapp-ai/oauth/start
        │   └── callback.ts            # GET /api/v1/whatsapp-ai/oauth/callback
        ├── webhook.ts                 # GET (verify) & POST (events + AI dispatch)
        └── worker.ts                  # POST /api/v1/whatsapp-ai/worker (async queue endpoint)

db/
└── migrations/
    └── 001_init.sql                   # PostgreSQL schema, indexes, constraints & RLS policies

lib/
├── ai/
│   └── gemini.ts                      # Server-side @google/genai client (timeouts + retries)
├── db/
│   └── pool.ts                        # Serverless-safe singleton pg.Pool (SSL + idle eviction)
├── meta/
│   └── whatsapp.ts                    # OAuth exchange, Graph API text sender & payload parser
├── whatsapp/
│   ├── processor.ts                   # Modular handler registry (text active; media stubs ready)
│   └── queue.ts                       # Queue adapter (external webhook worker or bounded inline)
├── config.ts                          # Strict fail-closed config & key validators
├── crypto.ts                          # AES-256-GCM encryption/decryption with tenant AAD + PII hashing
├── http.ts                            # Security headers, strict CORS, rate limiting, response helpers
├── logger.ts                          # Structured JSON logger with secret & patient PII redaction
├── rateLimit.ts                       # Per-IP sliding bucket limiter (429 + Retry-After)
├── retry.ts                           # Bounded exponential backoff with jitter
├── security.ts                        # Webhook HMAC verification, mandatory OAuth CSRF cookie/state checks
└── storage.ts                         # PostgreSQL persistence implementation (no silent prod fallback)

scripts/
├── run-api-tests.mjs                  # Compiles & runs Node test suite
└── run-migrations.mjs                 # Idempotent transactional SQL migration runner

tests/
└── api.test.ts                        # Full security, DB, OAuth, webhook, Gemini & tenant tests
```

---

## 2. Database Setup & Migrations (`PostgreSQL`)

### Required Tables (`db/migrations/001_init.sql`)
1. `tenants` — Tenant registry, activation status, `ai_enabled`, per-tenant `ai_system_instruction` and `ai_model`.
2. `whatsapp_integrations` — Encrypted Meta OAuth tokens (`access_token_ciphertext`, `token_iv`, `token_auth_tag`, `token_key_version`), expiration, and unique partial index on active `phone_number_id` for strict 1:1 tenant routing.
3. `oauth_states` — Durable single-use OAuth CSRF state `nonce` records with expiration and atomic `consumed_at` locking.
4. `webhook_events` — Durable Meta webhook audit log with `UNIQUE (provider, event_key)` enforcing idempotent duplicate rejection across all serverless instances.
5. `message_logs` — Tracks inbound/outbound message AI latency, Meta `outbound_message_id`, delivery status updates (`outbound_delivery_status`), and enforces `UNIQUE (tenant_id, inbound_message_id)` to prevent duplicate replies.

### Token Encryption at Rest (`lib/crypto.ts`)
- Tokens are encrypted with **AES-256-GCM** using a dedicated 32-byte `TOKEN_ENCRYPTION_KEY`, unique random 96-bit IV per write, and **Additional Authenticated Data (`AAD`)** bound to `meta_whatsapp:<tenantId>`.
- Tampered ciphertext or cross-tenant ciphertext copying fails authentication (`SecretDecryptionError`).
- Patient `wa_id` / phone numbers are hashed via `hashPiiIdentifier` before storing `recipient_hash` in `message_logs`.

### Serverless Connection Handling (`lib/db/pool.ts`)
- Reuses a single `pg.Pool` per connection string across warm invocations (`max: 5`, `idleTimeoutMillis: 10000`, `connectionTimeoutMillis: 5000`, `allowExitOnIdle: true`).
- Uses unnamed parameterized queries compatible with PgBouncer / Supabase transaction pooling.
- **No insecure silent fallback:** Production handlers fail closed with HTTP `503` if `DATABASE_URL` or `TOKEN_ENCRYPTION_KEY` is missing.

### Running Database Migrations
Provide `DATABASE_URL` in your shell or `.env.local`, then run:

```bash
# Using exported environment variable:
DATABASE_URL="postgresql://..." npm run db:migrate

# Or loading local env file (Node 20.6+):
node --env-file=.env.local scripts/run-migrations.mjs
```

---

## 3. Environment Variables Configuration

Copy `.env.example` to `.env.local` for local verification (**never commit `.env` or `.env.local`**):

| Variable | Required For | Notes |
| :--- | :--- | :--- |
| `META_APP_ID` | OAuth Start & Callback | Meta Developer App ID. |
| `META_APP_SECRET` | OAuth & Webhook `POST` | Meta App Secret (`X-Hub-Signature-256` HMAC & code exchange). |
| `META_GRAPH_API_VERSION` | OAuth & WhatsApp Send | Format `vXX.X` (e.g., `v21.0`). |
| `META_REDIRECT_URI` | OAuth Start & Callback | Default: `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback` (HTTPS enforced in prod). |
| `META_WEBHOOK_VERIFY_TOKEN` | Webhook `GET` | Random secret matching Meta App Dashboard Verify Token. |
| `META_OAUTH_CONFIG_ID` | Optional (OAuth Start) | Embedded Signup `config_id` when using Facebook Login for Business. |
| `OAUTH_STATE_SECRET` | OAuth Start & Callback | **Mandatory dedicated secret** (`>= 16` chars, must differ from `META_APP_SECRET`). |
| `TOKEN_ENCRYPTION_KEY` | OAuth & Webhook `POST` | **Mandatory 32-byte key** (`64` hex chars or 32-byte base64) for AES-256-GCM. |
| `DATABASE_URL` | OAuth, Webhook, Ready | PostgreSQL connection URL (`postgres://` or `postgresql://`). |
| `GEMINI_API_KEY` | AI Replies | Server-side Google Gemini API key (`@google/genai`). |
| `GEMINI_MODEL` | Optional AI Config | Default: `gemini-4-hydrogen` (or `gemini-3.5-flash-lite`). |
| `GEMINI_SYSTEM_INSTRUCTION` | Optional AI Config | Global fallback system prompt when tenant prompt is unset. |
| `GEMINI_TIMEOUT_MS` | Optional AI Config | Default `5500` ms (`1000`–`20000`). |
| `WHATSAPP_QUEUE_WEBHOOK_URL` | Optional Async Queue | HTTPS worker URL (e.g., `https://api.aivarsh.in/api/v1/whatsapp-ai/worker` via relay). |
| `WHATSAPP_QUEUE_SECRET` | Optional Async Queue / Worker | Bearer secret verified by `/api/v1/whatsapp-ai/worker` via `timingSafeEqual`. |
| `FRONTEND_URL` | CORS & OAuth Redirect | Primary origin (default: `https://www.aivarsh.in`). |
| `ALLOWED_ORIGINS` | Optional CORS | Extra approved origins (non-local `http://` rejected). |

---

## 4. Meta Developer Console, OAuth & Webhook Setup

### A. OAuth Flow (`/oauth/start` -> Meta -> `/oauth/callback` -> `/whatsapp-connect`)
1. Register exact Valid OAuth Redirect URI in Meta:
   `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback`
2. Initiate OAuth via `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start?tenantId=<tenant_id>`.
   - Issues signed HMAC state (`v1.<payload>.<sig>`) using `OAUTH_STATE_SECRET`, records nonce in `oauth_states`, sets `HttpOnly; SameSite=Lax; Secure` cookie `aivarsh_oauth_state` (`Path=/api/v1/whatsapp-ai/oauth`), and redirects to Meta.
3. On callback (`/api/v1/whatsapp-ai/oauth/callback`):
   - **Unconditionally requires** `aivarsh_oauth_state` cookie (`403 OAUTH_STATE_COOKIE_MISSING` if absent).
   - Verifies cookie binding, signature, expiration (`10m`), and atomic PostgreSQL single-use nonce consumption (`403 INVALID_OAUTH_STATE` on replay/tamper/expiry).
   - Exchanges authorization `code` server-side, encrypts `accessToken` with AES-256-GCM + tenant AAD, persists in `whatsapp_integrations`, clears cookie, and `302` redirects browser requests to `https://www.aivarsh.in/whatsapp-connect?status=connected&...` (never placing tokens in URLs, responses, or logs).

### B. WhatsApp Webhook Setup (`/api/v1/whatsapp-ai/webhook`)
1. Configure **Callback URL**: `https://api.aivarsh.in/api/v1/whatsapp-ai/webhook`
2. Configure **Verify Token**: identical string set in Vercel `META_WEBHOOK_VERIFY_TOKEN`.
3. Subscribe to field **`messages`** under WhatsApp Business Account webhooks.
4. Verification & event pipeline:
   - `GET`: Validates `hub.mode=subscribe`, compares `hub.verify_token` with `timingSafeEqualString`, returns `200 text/plain` exact `hub.challenge` (or `403` `Forbidden` / `400`).
   - `POST`: Enforces `256 KB` body cap -> verifies `X-Hub-Signature-256` against exact raw bytes -> parses payload -> claims durable `webhook_events` row (`UNIQUE (provider, event_key)`) -> routes `status` updates to `message_logs` and inbound `messages` to either `WebhookQueueAdapter` (external worker) or `InlineMessageQueueAdapter` -> claims `message_logs` (`UNIQUE (tenant_id, inbound_message_id)`) -> generates reply via Gemini (`store: false`) -> dispatches WhatsApp Cloud API reply with decrypted tenant token.

---

## 5. Implemented vs. External Infrastructure Still Required

### Implemented & Verified Locally (With Mocks)
- OAuth start/callback security hardening (mandatory cookie check, dedicated `OAUTH_STATE_SECRET`, replay defense, frontend status redirect route `/whatsapp-connect`).
- PostgreSQL SQL migration (`001_init.sql`), migration runner (`scripts/run-migrations.mjs`), AES-256-GCM token encryption/decryption with tenant AAD, connection pooling, atomic deduplication, and duplicate-reply prevention (`mock PgQueryable` verified).
- Gemini SDK integration (`@google/genai` `gemini-4-hydrogen`, timeouts, transient retries, fallback handling) and WhatsApp Graph API text dispatch + modular message handler registry (verified with mocked transports).
- Readiness check (`/api/ready`), liveness check (`/api/health`), authenticated worker (`/api/v1/whatsapp-ai/worker`), rate limits, redacted structured logging, and strict CORS.

### External Provisioning & Credentials Required Before Live Production
1. **Provision PostgreSQL database** (e.g., Supabase or Neon), run `npm run db:migrate`, and set `DATABASE_URL` in Vercel Production env vars.
2. **Generate & store secrets in Vercel Production env vars**: `TOKEN_ENCRYPTION_KEY`, `OAUTH_STATE_SECRET`, `META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `META_GRAPH_API_VERSION`, `GEMINI_API_KEY` (and optional `WHATSAPP_QUEUE_SECRET`).
3. **DNS & Domain Binding:** Attach `api.aivarsh.in` in Vercel Project Domains and add the CNAME record in Hostinger DNS.
4. **Tenant WABA Provisioning:** Complete OAuth or bind active `waba_id` + `phone_number_id` rows in `whatsapp_integrations` for each clinic tenant.
5. **External Queue Relay (Recommended for High Volume):** If inline Gemini + Meta calls approach serverless timeout under load, configure Upstash QStash (or Supabase queue relay) targeting `/api/v1/whatsapp-ai/worker` via `WHATSAPP_QUEUE_WEBHOOK_URL` and `WHATSAPP_QUEUE_SECRET`.

---

## 6. Local Validation & Testing Commands

```bash
npm run check:api   # Strict TypeScript check on api/, lib/, tests/
npm run test:api    # Runs comprehensive mocked security, DB, OAuth, webhook & AI tests
npm run lint        # Oxlint check
npm run build       # Frontend TypeScript + Vite build + postbuild SEO generation
```

> Do **not** deploy, push, modify DNS, or update Vercel production environment variables without explicit user approval.

---

## 7. Production Security Checklist

- [ ] `OAUTH_STATE_SECRET` is `>= 32` random characters and distinct from `META_APP_SECRET`.
- [ ] `TOKEN_ENCRYPTION_KEY` is 32 random bytes generated locally (`crypto.randomBytes(32).toString('hex')`).
- [ ] `DATABASE_URL` uses SSL (`sslmode=verify-full` / TLS verified) and `001_init.sql` migration has run cleanly.
- [ ] Preview / staging deployments use sandbox Meta App & test PostgreSQL credentials rather than production keys.
- [ ] `/api/ready` returns HTTP `200` (`status: "ready"`) with all `checks` `true` after Vercel env configuration.
- [ ] Meta App Dashboard Verify Token and Valid OAuth Redirect URI match production Vercel values exactly.

---

## 8. Known Limitations

- Rate limiting (`InMemoryRateLimitStore`) operates per serverless instance until backed by Upstash Redis (`RateLimitStore` interface is ready for drop-in Redis implementation).
- Inbound message AI automation currently processes `text` messages (`image`, `audio`, `document`, `video`, `sticker` are cleanly acknowledged & skipped by stub handlers ready for multimodal Gemini expansion).
- Inline Gemini + Meta dispatch runs synchronously inside the webhook `POST` handler unless `WHATSAPP_QUEUE_WEBHOOK_URL` + `WHATSAPP_QUEUE_SECRET` are configured to offload work asynchronously.
