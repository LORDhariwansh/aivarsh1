# AI VARSH Backend Setup & Production Readiness Guide

Production REST backend for **AI VARSH** (`https://api.aivarsh.in`) built with **Node.js + TypeScript** on **Vercel Serverless Functions** inside the existing Vite + React repository, integrated with the **Meta WhatsApp Cloud API**.

---

## 1. Backend Architecture

- **Runtime:** Node.js (Vercel supported runtime, Web Standard `Request`/`Response` exports via `export default { async fetch(request) }`).
- **Module System:** Native ESM (`"type": "module"` in `package.json`, `module: "nodenext"` in `tsconfig.api.json`, explicit `.js` relative import extensions).
- **Routing Separation (`vercel.json`):**
  - `/api/*` requests are served directly by Vercel Serverless Functions under `api/`.
  - Frontend SPA routes (`/`, `/privacy`, `/terms`, `/support`, `/data-deletion`, `/offbeat`) are preserved cleanly via `"cleanUrls": true` and negative-lookahead SPA rewrite `"/((?!api(?:/|$)).*)" -> "/"`.
- **Security Controls (`lib/security.ts`, `lib/http.ts`, `lib/logger.ts`):**
  - Strict CORS origin allowlist (`FRONTEND_URL` + explicitly configured `ALLOWED_ORIGINS`).
  - HTTP method enforcement returning `405 Method Not Allowed` with `Allow` header.
  - Security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Strict-Transport-Security`, `Content-Security-Policy`, `Cache-Control: no-store`, `X-Request-Id`).
  - Raw request body byte-limit enforcement (`256 KB`) + HMAC SHA-256 verification (`X-Hub-Signature-256`) using `crypto.timingSafeEqual`.
  - HMAC-signed, time-limited, single-use OAuth CSRF state validation.
  - Structured JSON logging with recursive secret and PII redaction (`access_token`, `client_secret`, `code`, phone numbers, message contents).

---

## 2. Folder Structure

```text
api/
├── health.ts                          # GET /api/health
└── v1/
    └── whatsapp-ai/
        ├── oauth/
        │   ├── start.ts               # GET /api/v1/whatsapp-ai/oauth/start (redirects to Meta)
        │   └── callback.ts            # GET /api/v1/whatsapp-ai/oauth/callback
        └── webhook.ts                 # GET (verify) & POST (events) /api/v1/whatsapp-ai/webhook

lib/
├── config.ts                          # Per-endpoint env var validation
├── http.ts                            # Response helpers, security headers, strict CORS
├── logger.ts                          # Structured JSON logger with secret & PII redaction
├── security.ts                        # HMAC-SHA256 verification, OAuth CSRF state, raw body limiter
├── storage.ts                         # TokenPersistenceAdapter & IdempotencyStore interfaces
└── meta/
    └── whatsapp.ts                    # Meta OAuth token exchange & WhatsApp webhook parser

tests/
└── api.test.ts                        # Automated unit/integration tests with mocked Meta APIs

.env.example                           # Environment variable template (no real credentials)
tsconfig.api.json                      # Strict TypeScript config for api/, lib/, tests/
tsconfig.api.test.json                 # Test build config
scripts/run-api-tests.mjs              # Node test runner script
vercel.json                            # Vercel SPA rewrites excluding /api/* + lib/** bundling
```

---

## 3. In-Memory Limitations & PostgreSQL Persistence Implementation Plan

### Current In-Memory Limitations
`lib/storage.ts` intentionally refuses to store permanent OAuth tokens in memory or `/tmp`, while `InMemoryIdempotencyStore` provides single-instance TTL caching for development and tests only:
1. **No cross-instance state sharing:** Concurrent or cold-started Vercel serverless containers do not share warm process memory, so a duplicate Meta webhook or replayed OAuth `state` hitting a fresh container cannot be detected across instances.
2. **Volatile across deployments & recycles:** All cached OAuth nonces and webhook event keys clear on container teardown.
3. **Bounded cache (`MAX_LOCAL_CACHE_ENTRIES = 2000`):** Traffic spikes above 2,000 events evict older entries early.
4. **No durable queue/retry store:** Webhook `POST` currently stops after signature verification, normalization, and honest `verified_and_acknowledged_only` responses (`messagesProcessed: false`, `repliesDispatched: false`).

### PostgreSQL (Supabase) Persistence Implementation Plan
Before onboarding production clinic or business tenants:

1. **Provision PostgreSQL via `DATABASE_URL` + Encryption Key (`TOKEN_ENCRYPTION_KEY`)**
   - Create core tables:
     - `tenants (id uuid PK, name text, status text, created_at timestamptz)`
     - `oauth_states (nonce text PK, tenant_id text, expires_at timestamptz, consumed_at timestamptz)`
     - `whatsapp_integrations (id uuid PK, tenant_id text, waba_id text, phone_number_id text, access_token_ciphertext text, token_iv text, token_auth_tag text, key_version int, expires_at timestamptz, status text, updated_at timestamptz)`
     - `webhook_events (id uuid PK, provider text, event_key text, object_type text, waba_id text, phone_number_id text, payload_json jsonb, status text, attempts int, next_retry_at timestamptz, created_at timestamptz, processed_at timestamptz, UNIQUE (provider, event_key))`
2. **Replace Storage Adapters in `lib/storage.ts`:**
   - Implement `PostgresTokenPersistenceAdapter` encrypting `accessToken` with AES-256-GCM before `INSERT ... ON CONFLICT DO UPDATE`.
   - Implement `PostgresOAuthStateStore` using atomic `UPDATE oauth_states SET consumed_at = now() WHERE nonce = $1 AND consumed_at IS NULL AND expires_at > now() RETURNING nonce`.
   - Implement `PostgresIdempotencyStore` using `INSERT INTO webhook_events (...) ON CONFLICT (provider, event_key) DO NOTHING RETURNING id`.
3. **Optional Upstash Redis Layer:** Add Redis if sub-5ms rate limiting and high-volume webhook deduplication are needed ahead of Postgres writes.

---

## 4. Local Installation

Install existing workspace dependencies (no new runtime server frameworks are required):

```bash
npm install
```

Typecheck, run automated backend tests, lint, and verify frontend production build locally:

```bash
npm run check:api
npm run test:api
npm run lint
npm run build
```

---

## 5. Environment Variable Configuration

Copy `.env.example` to `.env.local` for local testing only (**never commit `.env` or `.env.local`**):

| Variable | Mandatory For | Description |
| :--- | :--- | :--- |
| `FRONTEND_URL` | All endpoints | Approved primary CORS origin (default `https://www.aivarsh.in`). |
| `ALLOWED_ORIGINS` | Optional (All) | Comma-separated additional approved dev origins (e.g. `http://localhost:5173`). |
| `META_APP_ID` | OAuth Start & Callback | Meta Developer App ID. |
| `META_APP_SECRET` | OAuth & Webhook POST | Meta App Secret used for OAuth code exchange and `X-Hub-Signature-256` HMAC validation. |
| `META_REDIRECT_URI` | OAuth Start & Callback | Exact redirect URI registered in Meta (`https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback`). |
| `META_GRAPH_API_VERSION` | OAuth Start & Callback | Meta Graph API version format `vXX.X` (e.g. `v21.0`). |
| `META_OAUTH_CONFIG_ID` | Optional (OAuth Start) | Embedded Signup `config_id` when using Facebook Login for Business configuration IDs. |
| `OAUTH_STATE_SECRET` | Optional (OAuth) | Dedicated HMAC secret for signing OAuth `state` (falls back to `META_APP_SECRET`). |
| `META_WEBHOOK_VERIFY_TOKEN` | Webhook GET | Secret verification token entered in Meta Webhooks settings. |
| `META_ACCESS_TOKEN` | Optional (Outbound) | Server-side Meta token if outbound Graph API calls are later added. |
| `DATABASE_URL` | Optional (Persistence) | PostgreSQL / Supabase connection URL when persistence adapter is wired. |

**Separation of Environments:**
- Add production values **only** in **Vercel Dashboard -> Project Settings -> Environment Variables** scoped to **Production**.
- Use separate Meta Test App / Sandbox credentials scoped strictly to **Preview / Development**.

---

## 6. Local Development

Because Vite (`npm run dev`) only serves the frontend bundle, run Vercel CLI locally when testing `/api/*` HTTP endpoints interactively:

```bash
npx vercel dev
```

For fast automated verification of all endpoints and security edge cases without network calls or real secrets:

```bash
npm run test:api
```

---

## 7. Vercel Deployment & Domain Configuration (Hostinger + Vercel)

> Do **not** deploy or change DNS/environment variables until ready for production approval.

1. **Vercel Project:** Keep using the existing connected Vercel project (`aivarsh`) linked to the GitHub repository (`main` branch). Do not create a duplicate Vercel project.
2. **Environment Variables:** Populate the Production environment variables in Vercel Dashboard from `.env.example`.
3. **Custom Backend Domain (`api.aivarsh.in`):**
   - In **Vercel Dashboard -> Project -> Settings -> Domains**, add `api.aivarsh.in` as an alias on the **same project** (keeping `www.aivarsh.in` and `aivarsh.in` redirects untouched).
   - In **Hostinger DNS Zone Editor** for `aivarsh.in`, add the exact `CNAME` record shown by Vercel (typically `Name: api`, `Target: cname.vercel-dns.com` or the Vercel-assigned target).
   - Wait for SSL certificate issuance in Vercel before registering URLs in Meta.

---

## 8. Meta Developer App Configuration

1. **OAuth Initiation & Redirect URIs (Facebook Login for Business / Embedded Signup):**
   - Start authorization by sending business administrators to:
     `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/start` (optional `?tenantId=<id>`)
   - Register the exact Valid OAuth Redirect URI in Meta:
     `https://api.aivarsh.in/api/v1/whatsapp-ai/oauth/callback`
2. **WhatsApp Webhook Registration:**
   - **Callback URL:** `https://api.aivarsh.in/api/v1/whatsapp-ai/webhook`
   - **Verify Token:** Exact value configured in Vercel `META_WEBHOOK_VERIFY_TOKEN`.
3. **Webhook Verification Flow:**
   - Meta sends `GET https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.verify_token=...&hub.challenge=...`.
   - The backend performs a constant-time SHA-256 comparison of `hub.verify_token` and returns HTTP `200 text/plain` with the raw `hub.challenge` string (or HTTP `403` on mismatch).
4. **Subscribe to Webhook Fields:**
   - Subscribe to `messages` under WhatsApp Business Account webhooks once verified.

---

## 9. Production Testing & Verification

After deployment and DNS/SSL readiness, run read-only checks against `https://api.aivarsh.in`:

```bash
# 1. Health check (expect HTTP 200 JSON)
curl -i https://api.aivarsh.in/api/health

# 2. Frontend stays intact (expect HTTP 200)
curl -I https://www.aivarsh.in/privacy

# 3. Webhook verification failure test (expect HTTP 403)
curl -i "https://api.aivarsh.in/api/v1/whatsapp-ai/webhook?hub.mode=subscribe&hub.verify_token=invalid&hub.challenge=test123"

# 4. Unsigned webhook POST rejection test (expect HTTP 401)
curl -i -X POST https://api.aivarsh.in/api/v1/whatsapp-ai/webhook \
  -H "Content-Type: application/json" \
  -d '{"object":"whatsapp_business_account","entry":[]}'
```

---

## 10. Troubleshooting

- **404 on `/api/...`:** Verify `vercel.json` excludes `/api` in `rewrites` (`"/((?!api(?:/|$)).*)"`) and check Vercel Functions deployment logs.
- **500 `SERVER_CONFIG_ERROR` on OAuth or Webhook:** Check Vercel Production Environment Variables (`META_APP_ID`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`, `META_GRAPH_API_VERSION`) and redeploy after adding env vars.
- **401 `INVALID_WEBHOOK_SIGNATURE`:** Confirm `META_APP_SECRET` in Vercel matches the Meta App Dashboard **App Secret** (not the access token or verify token), and ensure no reverse proxy modifies the raw JSON body before Vercel receives it.
- **403 `INVALID_OAUTH_STATE`:** Ensure OAuth flow starts with an HMAC state token signed with `OAUTH_STATE_SECRET` (or `META_APP_SECRET`) within the 10-minute TTL window and without URL truncation.
- **403 on Meta Webhook Verify:** Ensure `META_WEBHOOK_VERIFY_TOKEN` matches the Meta App Dashboard **Verify Token** with no trailing spaces.
