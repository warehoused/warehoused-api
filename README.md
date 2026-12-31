# Warehoused API

Modular monolith behind the [Warehoused dashboard](https://github.com/warehoused/warehoused-web). NestJS on Fastify, Drizzle, PostgreSQL.

```sh
pnpm install
pnpm dev
```

Without `DATABASE_URL` it uses an embedded PostgreSQL in `.data`, fills it with demo data and writes generated passwords to `.data/demo-credentials.json`. API documentation is at http://localhost:4000/docs.

## Interfaces

| Path | For | Authentication |
|---|---|---|
| `/api/v1` | Dashboard and integrations | Session cookies |
| `/ws` | Live updates: one snapshot, then numbered changes | Session cookies |
| `/device/v1`, `/device/ws` | Trackers, scanners, the simulator | Device key |
| `/health/live`, `/health/ready` | Orchestrators | None |

## Modules

`identity`, `sites`, `storage`, `inventory`, `receiving`, `control`, `shipments`, `yard`, `fleet`, `device`, `alerts`, `insights`, `realtime`.

`storage` owns positions and aisles, `inventory` owns pallets and the movement ledger, `receiving` owns deliveries, `control` owns counts and decides about refills, damage and expiry, and `fleet` hands out all physical work.

Rules that keep them separable:

- Each module owns one database schema. No joins or foreign keys cross modules.
- A module imports another only through its `index.js`. Lint fails otherwise.
- Changes are announced with versioned events, stored in an outbox in the same transaction as the change. Each handler processes an event once, even if it is delivered again.

To split a module out: move its folder and schema, replace `InProcessBus` with an adapter for your broker, and replace calls to its service with HTTP. No broker adapter is included yet.

**Current limit:** run one instance. Changes are serialised in memory, and positions and socket clients live in the process. Running several needs a shared broker and lock first.

## Security

- Argon2id passwords, account lockout and login rate limits
- 15-minute access tokens and rotating refresh tokens in `HttpOnly`, `SameSite=Strict` cookies. Reusing an old refresh token ends the session
- Roles (viewer, operator, manager, admin) and per-site access, applied to REST and live updates. Routes that declare no access rule are refused
- Device keys are stored hashed, can be limited to sites, and can be revoked. Repeated events and telemetry are rejected
- Every operator action goes to an audit log that the database itself protects from changes. Commands accept an `Idempotency-Key` and check the version you last saw

## Configuration

| Variable | Default | Notes |
|---|---|---|
| `PORT`, `HOST` | `4000`, `127.0.0.1` | |
| `DATABASE_URL` | embedded | Required in production |
| `JWT_SECRET` | generated in `DATA_DIR` | Required in production, 32+ characters |
| `WEB_ORIGINS` | `http://localhost:5180` | Comma separated. Required in production |
| `DEMO_MODE` | on, except in production | Seeds data and enables `/api/v1/demo` |
| `DEMO_RESET_HOURS` | `0` | Restores the demo data this often. 0 never does |
| `DEMO_PUBLIC_ACCOUNTS` | `false` | Shows the demo accounts and passwords to every visitor. Turns off account lockout and changes to device keys, so visitors cannot break the demo for each other |
| `TRUST_PROXY` | `0` | Number of proxies in front of the API |
| `DATA_DIR` | `.data` | |

## Tests

`pnpm test` uses an in-memory PostgreSQL. Set `TEST_DATABASE_URL` to run the same tests on a server. After changing a `schema.ts`, run `pnpm db:generate`.

## Upgrading from 0.1

Migrations run at start. In demo mode, stock from before 0.3 has no pick faces or expiry dates, so demo data is rebuilt once. Accounts, passwords and the audit log stay. Clients and devices must move to contracts 0.3 at the same time.
