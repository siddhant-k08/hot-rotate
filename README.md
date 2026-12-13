# hot-rotate

Zero-downtime API key hot-rotation backed by a [1Claw](https://1claw.co) HSM vault.

## What It Demonstrates

Rotating an upstream API key in production usually causes a brief outage if the old key is revoked before every service instance refreshes its cache. `hot-rotate` demonstrates how to rotate secrets with **zero failed requests**:

1. **60s Vault Cache (`src/api.mjs`)**: Express server exposes `GET /quote`, reads `api-keys/upstream` from 1Claw, caches both the JWT and secret in memory (never polling faster than 60s), and returns `{ ok, keyVersion }` on every response without ever exposing the raw secret.
2. **Graceful Dual-Key Rotation (`src/rotate.mjs`)**: Generates a new random key, registers it with the upstream server while keeping the old key valid, writes the new key to 1Claw at `api-keys/upstream` (`PUT /v1/vaults/{vault_id}/secrets/api-keys/upstream`), waits **90 seconds** (`> 60s` cache TTL) so `api.mjs` naturally picks up the new version, and only then revokes the old key.
3. **Failure Window Comparison (`--no-grace`)**: Running `npm run rotate:bad` (`node src/rotate.mjs --no-grace`) revokes the old key immediately after writing to 1Claw. `load.mjs` catches the resulting `401`/`502` failure window until the 60s cache expires, proving why the overlap window matters.
4. **Free-Tier Protection**: In-memory JWT caching, enforced `>= 60s` secret caching, and an automatic 1Claw API request counter printed when `api.mjs` or `rotate.mjs` exits.

## Project Structure

```text
hot-rotate/
├── src/
│   ├── api.mjs             # Express API server (GET /quote) with 60s 1Claw cache
│   ├── rotate.mjs          # Key generator, 1Claw writer, and graceful/bad revoker
│   ├── upstream-mock.mjs   # Localhost mock upstream validating active keys
│   ├── load.mjs            # 2s load generator with teal version-change highlights
│   └── lib/
│       ├── 1claw.mjs       # 1Claw REST client, JWT/secret caches, request counter
│       ├── env.mjs         # .env loader, fail-fast validation, secret masking
│       ├── state.mjs       # Non-secret rotation timestamp handoff for summary stats
│       └── ui.mjs          # ANSI colors and red/white 1Claw ASCII banner
├── test/
│   └── hot-rotate.test.mjs # Unit and end-to-end tests (node --test)
├── .env.example
├── .gitignore
├── LICENSE
├── package.json
└── README.md
```

## Architecture Diagram

```mermaid
sequenceDiagram
    autonumber
    participant Load as load.mjs (every 2s)
    participant API as api.mjs (60s cache)
    participant Vault as 1Claw Vault (api-keys/upstream)
    participant Rot as rotate.mjs
    participant Up as upstream-mock.mjs

    Note over API,Up: Steady state with Key v1
    Load->>API: GET /quote
    API->>Vault: POST /v1/auth/agent-token (cached JWT)
    API->>Vault: GET /v1/vaults/{id}/secrets/api-keys/upstream
    Vault-->>API: Key v1 (cached 60s)
    API->>Up: GET /quote (Bearer Key v1)
    Up-->>API: 200 OK
    API-->>Load: 200 { ok: true, keyVersion: "v1" }

    Note over Rot,Up: Graceful Rotation (90s overlap)
    Rot->>Up: POST /keys (add Key v2; v1 still active)
    Rot->>Vault: PUT /v1/vaults/{id}/secrets/api-keys/upstream (Key v2)
    Note over API,Up: 0s..60s: api.mjs uses cached Key v1 -> 200 OK (0 failures)
    Note over API,Vault: ~60s: cache expires -> api.mjs fetches Key v2
    API->>Vault: GET /v1/vaults/{id}/secrets/api-keys/upstream
    Vault-->>API: Key v2
    API->>Up: GET /quote (Bearer Key v2)
    Up-->>API: 200 OK
    API-->>Load: 200 { ok: true, keyVersion: "v2" } (TEAL highlight)
    Note over Rot,Up: 90s: grace period ends
    Rot->>Up: DELETE /keys (revoke Key v1)
```

## 1Claw API Calls

Uses only documented 1Claw REST API endpoints (no Shroud, no paid features):

- `POST /v1/auth/agent-token`: Exchanges `ONECLAW_AGENT_ID` + `ONECLAW_API_KEY` for a short-lived JWT (`access_token`), cached in memory until 60s before `expires_in`.
- `GET /v1/vaults/{vault_id}/secrets/{path}`: Fetches the latest version of `api-keys/upstream`, cached in memory for `CACHE_TTL_MS` (minimum `60000` ms).
- `PUT /v1/vaults/{vault_id}/secrets/{path}`: Writes a new immutable version of `api-keys/upstream` (`{ type: "api_key", value: "..." }`).

## Prerequisites

- **Node.js 20+** (ESM `.mjs` modules and native `fetch`)
- A **1Claw** account, vault, and agent with `ocv_...` API key

## Setup Steps

### 1. Install Dependencies

```bash
npm install
```

### 2. Configure 1Claw Vault & Agent Policy

In the [1Claw Dashboard](https://1claw.co):

1. Create (or pick) a Vault and copy its **Vault ID** (`VAULT_ID`).
2. Register an Agent and save its **Agent ID** (`ONECLAW_AGENT_ID`) and **API Key** (`ONECLAW_API_KEY`).
3. Create a policy grant giving that Agent **read and write** access to `api-keys/upstream` (or `api-keys/*`).
   - If you prefer to keep your runtime agent read-only, you can run `api.mjs` with a read-only agent and update `api-keys/upstream` via a write-capable credential or the 1Claw dashboard/CLI.

### 3. Create `.env`

```bash
cp .env.example .env
```

Edit `.env` and fill in your three 1Claw credentials:

```env
ONECLAW_API_KEY=ocv_your_agent_api_key
ONECLAW_AGENT_ID=your-agent-uuid
VAULT_ID=your-vault-uuid
```

All other variables in `.env.example` are optional non-secret config (`PORT`, `UPSTREAM_PORT`, `CACHE_TTL_MS`, `GRACE_SECONDS`, `LOAD_INTERVAL_MS`).

## Running the Demo

Open four terminals in the project directory:

1. **Terminal 1 (Upstream Mock)**:
   ```bash
   npm run mock
   ```
2. **Terminal 2 (Bootstrap Initial Key, one-time)**:
   ```bash
   npm run init-key
   ```
3. **Terminal 3 (API Server)**:
   ```bash
   npm run api
   ```
4. **Terminal 4 (Load Generator)**:
   ```bash
   npm run load
   ```

Once `load.mjs` is printing green `200` lines with `keyVersion=v1`, trigger a rotation in Terminal 2:

- **Graceful rotation (zero failures)**:
  ```bash
  npm run rotate
  ```
- **Bad mode (immediate revocation, shows failure window)**:
  ```bash
  npm run rotate:bad
  ```

Press `Ctrl+C` in `load.mjs` after the rotation completes to print the summary (`Total requests`, `Failures`, `Rotation time`, `Time to pick up key`), and press `Ctrl+C` in `api.mjs` to see the 1Claw request counter.

## Testing

```bash
npm run check
npm test
```

## How to Record the Demo

For a clean, readable screen recording (OBS, QuickTime, asciinema, or terminal split):

1. **Arrange 4 terminal panes** in a 2x2 grid (`tmux`, iTerm2, or GNOME Terminator):
   - **Top-Left**: `npm run mock`
   - **Top-Right**: `npm run api`
   - **Bottom-Left**: `npm run load`
   - **Bottom-Right**: Control pane for `npm run init-key`, `npm run rotate`, and `npm run rotate:bad`
2. **Start the stack** (`mock` -> `init-key` -> `api` -> `load`). Wait for 4-5 green `200` lines on `load.mjs`.
   - [SCREENSHOT: 4-pane steady state showing the red/white 1Claw ASCII banner and green 200 responses at keyVersion=v1]
3. **Run the graceful rotation** in Bottom-Right:
   ```bash
   npm run rotate
   ```
   Point out on screen:
   - `upstream-mock.mjs` logs `+ ADDED KEY` (`activeKeys=2`).
   - `load.mjs` keeps printing green `200` responses throughout the 60s cache window (zero failures).
   - Around 60s after the last vault fetch, `api.mjs` logs `(vault-refresh)` and `load.mjs` highlights the switch in **teal**: `*** KEY VERSION CHANGED: v1 -> v2 ***`.
   - At 90s, `rotate.mjs` revokes the old key (`activeKeys=1`) with zero errors.
   - [SCREENSHOT: Teal highlight line in load.mjs as keyVersion transitions from v1 to v2 with 0 failures]
4. **Stop `load.mjs` (`Ctrl+C`)** to show the clean summary (`Failures: 0 (zero failed requests)`, `Rotation time`, `Time to pick up key`).
   - [SCREENSHOT: load.mjs Load Summary showing 0 failures and key pickup latency]
5. **Contrast with `--no-grace` (Bad Mode)**:
   - Restart `npm run load` in Bottom-Left.
   - Run `npm run rotate:bad` in Bottom-Right.
   - Point out the immediate red `401 REJECTED` / `502` failure window on `load.mjs` until the 60s cache expires and recovers on `v3`.
   - [SCREENSHOT: Red failure window during --no-grace followed by teal recovery to v3]
6. **Stop `api.mjs` (`Ctrl+C`)** to show the `[1Claw Usage | api.mjs]` request counter at exit.
   - [SCREENSHOT: api.mjs exit output showing low 1Claw free-tier request count]
