# Usage Metering & Billing Engine

A production-grade platform for SaaS usage metering, quota enforcement, and automated billing with Stripe test mode. Built with correctness guarantees for financial operations, integer money math, sub-cent token precision, atomic idempotency, and interactive user interfaces.

---

## 🚀 Key Features

### 1. Security & Administrative Authorization
- **Strict Role Separation**: Administrative operations (`/api/admin/*`, `/api/tenants/*`) require administrative bearer authentication.
- **Tenant Isolation**: Non-admin tenants can only view their own usage summaries and invoices. Any cross-tenant data access attempts are rejected with `403 Forbidden`.
- **Clean Runnability**: The engine starts and operates smoothly from a clean clone without Stripe configured (`503 Service Unavailable` returned gracefully for payment operations).

### 2. API Key Management Lifecycle
- **One-Time Secret Reveal**: Plaintext secrets (`sk_live_...`) are returned strictly once upon creation or rotation.
- **Secure Hash Storage**: PostgreSQL stores only cryptographic SHA-256 hashes and visible 12-character prefixes.
- **Rotation & Immediate Revocation**: Rotating a key atomically revokes the previous key and issues a new secret. Revoked keys immediately fail with `401 Unauthorized`.

### 3. Trustworthy Metering Engine
- **Strict Input Validation**: Rejects non-integer, negative, zero, and unsupported metric quantities with `400 Bad Request`.
- **Atomic Idempotency**: Exactly-once semantics per tenant and idempotency key prevent double-charging on network retries.
- **Conflicting Retry Protection**: Replays with the same idempotency key but different quantity or metric type are rejected with `409 Conflict`.
- **Concurrency-Safe Quotas**: Race-condition-safe quota checks prevent parallel requests from exceeding plan limits (returning `402 Payment Required` or `429 Too Many Requests`).
- **Deduplicated Usage Alerts**: Threshold warnings (80%, 100%) are deduplicated per tenant, metric type, and billing period in `usage_alerts`.

### 4. Accurate AI Token & API Pricing
- **Category Token Breakdown**: Full support for input, cached input, output, and reasoning tokens.
- **Sub-Cent Micro-Units**: Costs are tracked in micro-cents ($0.000001) and accumulated over the billing cycle, preventing small requests from rounding down to zero.
- **Transparent Formula**:
  - API Calls: $0.01 per call (1 cent)
  - Input Tokens: $0.30 per 1M tokens
  - Cached Input Tokens: $0.10 per 1M tokens
  - Output Tokens: $0.60 per 1M tokens
  - Reasoning Tokens: $0.60 per 1M tokens

### 5. Billing & Stripe Lifecycle in Test Mode
- **Defined Pricing Model**: Defined billing periods (`YYYY-MM`) with calendar month boundaries.
- **Idempotent Invoicing**: Invoices derive accurate itemized line items from usage records, protected by a unique database constraint `(tenant_id, billing_period)`. Replays return the existing invoice.
- **Stripe Integration**:
  - Test-mode Stripe Checkout session creation.
  - Raw-body HMAC webhook signature verification.
  - Replay safety via database-backed `webhook_events` tracking.
  - Automatic plan upgrades on `checkout.session.completed` and downgrades on `customer.subscription.deleted`.
  - Payment synchronization on `invoice.paid` and `invoice.payment_failed`.
- **Subscription Drift Reconciliation**: Automated endpoint and job to reconcile state between Stripe subscriptions and local PostgreSQL records.

### 6. Interactive Modern Web UI
- **Dashboard Overview**: Live tenant counts, revenue, calculated monthly growth, billing status bar (paid/pending/failed), and 24-hour real-time usage chart.
- **Tenants & API Keys Manager**: Complete tenant creation, search, inspection drawer with quota gauges, and API key management modal with clipboard copy.
- **Usage & Event Simulator**: Live event stream with token categorization, client-side RFC-4180 CSV export, and an interactive test event simulator.
- **Billing & Invoices**: Itemized line items inspection, Stripe hosted invoice links, and on-demand invoice generation.
- **Settings**: Administrative API key configuration, live Stripe connection testing, reconciliation runner, and configurable quota alert sliders.

---

## 🛠️ Tech Stack

- **Backend**: Node.js, Express 5
- **Database**: PostgreSQL with connection pooling (`pg`)
- **Payments**: Stripe Node SDK (Test Mode)
- **Frontend**: React, Vite, Tailwind CSS, Lucide Icons
- **Testing**: Jest, Supertest (69 automated tests across 10 suites)
- **Money Handling**: Micro-cent integer arithmetic

---

## ⚡ Quickstart

### 1. Prerequisites
- Node.js (v18+)
- Docker & Docker Compose

### 2. Setup & Database Initialization
```bash
# Install root dependencies
npm install

# Install frontend dependencies
npm run install:frontend

# Copy environment configuration
cp .env.example .env

# Start PostgreSQL container
npm run db:start

# Run schema migrations and setup constraints
npm run db:init
```

### 3. Seed Reproducible Demo Environment
```bash
npm run seed
```
Creates:
- **Acme AI Technologies** (Pro Plan - Active, Stripe customer, 8 usage events, 2 invoices) with a randomly generated `demo_key_...` API key.
- **Startup Studio** (Free Plan - Quota alert test, 85,000 / 100,000 tokens used, 80% warning alert) with a randomly generated `demo_key_...` API key.

### 4. Run Locally
```bash
# Run both backend and frontend concurrently
npm run dev:all
```
- **Backend API**: `http://localhost:3001`
- **Frontend UI**: `http://localhost:5173`

---

## 🧪 Automated Test Suite

The test suite consists of **69 automated tests** across **10 test suites** (3 unit suites, 7 real-database integration suites) running under Jest with `--runInBand` and clean test database safety guarantees.

### Test Environment Setup (Real PostgreSQL & Redis)

Integration tests execute against dedicated isolated test containers running PostgreSQL on port `5433` and Redis on port `6380`:

```bash
# Start test database and redis containers
npm run test:db:start

# Initialize clean test database schema
npm run test:db:init
```

### Running Tests

```bash
# Run the complete test suite (all 10 suites, 69 tests)
npm test

# Run isolated unit tests (30 tests - zero database dependency)
npm run test:unit

# Run database & Redis integration tests (39 tests)
npm run test:integration

# Run CI test execution with coverage report
npm run test:ci

# Stop test infrastructure containers
npm run test:db:stop
```

### Test Suites Breakdown:

#### Unit Test Suites (`tests/unit/` — 30 tests)
1. `pricing.test.js` (16 tests): Tiered pricing transitions, tier boundaries, micro-cents integer precision, AI token rates, reasoning tokens, and cache discounts.
2. `metering-validation.test.js` (8 tests): Input validation, positive integer checks, allowed usage types, and UUID formatting.
3. `permissions.test.js` (6 tests): RBAC permission matrix for Platform Admin, Tenant Owner, Billing Admin, Developer, and Member.

#### Integration Test Suites (`tests/integration/` — 39 tests)
4. `metering.integration.test.js` (7 tests): Live PostgreSQL ingestion, idempotency deduplication (200), conflicting payload retries (409), 50 parallel identical requests deduplicated, 50 parallel unique events recorded.
5. `quota.integration.test.js` (3 tests): Exact boundary enforcement (8->1, 9->1, 10->1, 9->2 rejected with 429), 50 concurrent requests against a 10-call limit: exactly 10 accepted, 40 rejected.
6. `invoices.integration.test.js` (5 tests): Accurate bill generation from usage events, duplicate idempotency via `(tenant_id, billing_period)` constraint, concurrent generation safety, `amount_cents === sum(line_items)`, calendar month boundaries.
7. `stripe-webhooks.integration.test.js` (7 tests): Missing signature (400), invalid HMAC signature (400), valid session marks processed, duplicate replay deduplicated, concurrent processing conflict (409), failed event retry, stale processing lock recovery.
8. `auth-rbac.integration.test.js` (6 tests): Missing Bearer token (401), expired JWT (401), invalid signature (401), valid Developer role granted access (200), Developer denied billing access (403), cross-tenant isolation enforcement (Tenant A cannot access Tenant B data, 403).
9. `api-keys.integration.test.js` (7 tests): Secure key creation returning plaintext secret only once with `sk_live_` format, secret and hash never exposed on list, authenticates usage requests (201), rotation revokes old key and activates new key, revoked keys fail (401), unknown keys fail (401), suspended tenant keys rejected (403).
10. `rate-limiter.integration.test.js` (4 tests): Distributed Redis rate limiting across two cluster nodes sharing rate counter, fail-closed policy (503) when disconnected, fail-open policy (200), health check (`checkHealth()`).

---

## 📦 Production Build

```bash
npm run build:frontend
```
Compiles and bundles the production frontend assets in `frontend/dist/` with 0 warnings or errors.

---

## 📖 API Documentation Summary

### Core Metering & Ingestion
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/usage` | Tenant API Key | Record usage event (atomic, idempotent) |
| POST | `/api/generate` | Tenant API Key | Simulated AI generate endpoint with token calculation |
| GET | `/api/usage` | Tenant API Key | Get current tenant usage summary and exact costs |
| GET | `/api/usage/:tenant_id` | Scoped Tenant / Admin | Get tenant usage summary |
| GET | `/api/invoices` | Tenant API Key | List current tenant invoices |
| GET | `/api/invoices/:tenant_id` | Scoped Tenant / Admin | List tenant invoices |

### Administration
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| GET | `/api/admin/metrics` | Admin Key | Global metrics and billing status |
| GET | `/api/admin/tenants` | Admin Key | List tenants with real-time usage & revenue |
| POST | `/api/tenants` | Admin Key | Provision new tenant |
| PUT | `/api/admin/tenants/:id` | Admin Key | Update tenant plan or status |
| DELETE | `/api/admin/tenants/:id` | Admin Key | Delete tenant |
| GET | `/api/admin/usage/history` | Admin Key | Global usage feed with exact calculated costs |
| GET | `/api/admin/usage/realtime` | Admin Key | Hourly 24-hour database usage aggregation |

### API Key Lifecycle
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/tenants/:id/api-keys` | Admin Key | Create key (returns raw secret once) |
| GET | `/api/tenants/:id/api-keys` | Admin Key | List tenant keys (prefix and status only) |
| POST | `/api/tenants/:id/api-keys/:keyId/rotate` | Admin Key | Rotate key (revokes old, issues new) |
| DELETE | `/api/tenants/:id/api-keys/:keyId` | Admin Key | Revoke key immediately |

### Stripe & Billing (Test Mode)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| POST | `/api/stripe/checkout` | Public / Admin | Create Stripe checkout session |
| POST | `/api/stripe/webhooks` | Stripe Signature | Replay-safe raw-body webhook handler |
| POST | `/api/stripe/reconcile` | Admin Key | Trigger subscription state drift reconciliation |
| POST | `/api/invoices/generate` | Admin Key | Idempotently generate invoice for period |

---

## 📄 License
MIT
