# Architecture Overview (Solana Arb Bot)

Last updated: 2026-01-28

This document consolidates the current runtime architecture and flow for review.

---

## Purpose
- Scan multi-DEX routes for WSOL-based arbitrage.
- Validate profitability off-chain with per-hop simulation.
- Execute via on-chain router with profit protection.
- Submit via Helius Sender (dual routing) with RPC fallback.

---

## High-Level Flow
1. Load pools from adapters (Raydium, Orca, Meteora, Phoenix/Openbook), including WSOL + bridge-token pairs.
2. Build 2–3 hop routes from WSOL base mint (same-DEX optional; 3-hop can be whitelist-limited).
3. Start account update streams (pool + dependency accounts via LaserStream / WS).
4. Reactive scanner processes only affected routes, with batch fallback.
5. If profit >= threshold, build tx via router and submit (Sender/RPC).

---

## Components

### Adapters
- `src/raydium`, `src/orca`, `src/meteora` (default)
- `src/phoenix`, `src/openbook` (optional/disabled in `src/app.ts`)
- Provide pool lists and swap simulation context.

### Account & Pool Streams
- `src/stream/poolUpdateStream.ts` (pool accounts)
- `src/stream/accountUpdateStream.ts` (pool + dependency accounts)
- `POOL_STREAM_MODE=laser` uses `helius-laserstream` (auto replay + low latency).
- WS fallback available via `src/stream/wsPoolStream.ts` and `src/stream/wsAccountStream.ts`.
- Updated accounts feed the in-memory cache and hot-route selection.

### Account Cache + Dependency Registry
- `src/stream/accountSnapshotCache.ts` (in-memory account data)
- `src/rpc/cachedConnection.ts` (account-cache-backed Connection)
- `src/stream/accountDependencyRegistry.ts` (pool → account mapping)
- Prefetch fills cache on startup + for hot pools; stream keeps it fresh.

### Scanner
- `src/scanner/scanner.ts`
- Hybrid mode: reactive scans on account updates + periodic batch fallback.
- Uses pre-filter (theoretical edge) + local quote engine before SDK fallback.
- Context cache (`CONTEXT_CACHE_TTL_MS`) + hot-pool prefetch keep data fresh.
- Route priority scoring to focus on historically profitable paths.

### Local Quote Engine
- `src/quote/*`
- Local math for Raydium (CLMM/CPMM/Standard), Orca Whirlpool, Meteora DLMM.
- Uses account snapshots + dependency registry; no per-route RPC.
- SDK fallback stays available when local quote cannot be computed.

### Execution (Router)
- `programs/arb_router/src/lib.rs`
- Router program executes atomic multi-hop swaps with min profit guard.
- Client assembles: deposit -> executeRoute -> withdraw.

### Submission (Helius Sender)
- `src/execution/heliusSender.ts`
- Sender submission with tip instruction + priority fee.
- Optional rebate submission via `src/execution/heliusRebate.ts`.
- RPC broadcast fallback uses `EXECUTE_RPC_BROADCAST_URLS`.
- Aggressive rebroadcast (`src/execution/rebroadcast.ts`) improves landing rate.
- Jito bundles exist in code, but are disabled by default.

### ALT (Address Lookup Tables)
- `src/execution/alt.ts`, `data/alt_accounts.json`
- Prepopulate ALTs at startup to reduce tx size.
- Cached ALT fetches with TTL; optional auto-extend.

---

## Runtime Flow (Detailed)

### Startup
- Load env from `.env`.
- Verify base mint is WSOL.
- Init adapters and load pools.
- Build routes from base mint (2–3 hops; same-DEX optional).
- Precreate ATAs.
- Prepopulate ALTs.
- Start scanner loop + pool stream.

### Scan Loop
- Use updated accounts (pool + dependencies) to select routes.
- Prefetch swap contexts for updated pools (fills dependency registry).
- Reactive scans handle updated pools; batch scans are fallback.
- For each route:
  - For each hop, fetch cached context (or RPC) and simulate.
  - Compute expected out and profit.
  - Skip if below `MIN_PROFIT_LAMPORTS`.
  - Skip if scan time > `SCAN_MAX_TIME_MS`.
  - Execute via router if enabled.
- After a successful submission, the scan cycle restarts to avoid stale context.

### Execution
- Build hop plans using fresh pool state.
- Add compute budget + priority fee.
- Prepare ALT lookup tables (cached, auto-extend optional).
- Stale check before submission (`EXECUTION_MAX_TOTAL_TIME_MS`).
- Submit via Helius Sender (optional rebate + RPC fallback).

---

## Profit Protection
- Off-chain: scanner checks expected profit.
- On-chain: router enforces `minProfitLamports`.
- On-chain: pool state guards validate `activeBin` (DLMM) and `sqrtPrice`/`sqrtPriceX64` (Whirlpool/CLMM).
- If profit slips, router returns `0x177a` (NotProfitable).

---

## Key Config Knobs

### Profit and Size
- `BASE_AMOUNT_TOKEN`
- `MIN_PROFIT_LAMPORTS`
- `MAX_SLIPPAGE_BPS`

### Scanner Performance
- `SCAN_BATCH_SIZE`, `SCAN_BATCH_DELAY_MS`, `SCAN_MAX_TIME_MS`
- `CONTEXT_CACHE_TTL_MS`
- `ROUTE_PRIORITY_*`
- `REACTIVE_SCAN_*`, `PRE_FILTER_*`, `LOCAL_QUOTE_*`
- `REACTIVE_FALLBACK_*`, `CONTEXT_CACHE_MIN_SIZE`, `POOL_ERROR_REFRESH_THRESHOLD`
- `ALLOW_SAME_DEX`, `MIN_HOPS`, `MAX_HOPS`
- `THREE_HOP_*`, `THREE_HOP_WHITELIST_ONLY`, `THREE_HOP_TRIANGLES`

### Route Filtering
- `FILTER_MIN_TVL`, `FILTER_MIN_VOLUME_24H`
- `FILTER_ALLOWED_TYPES`, `FILTER_VIA_TOKEN_SYMBOLS`
- `BRIDGE_TOKENS`, `POOL_BLACKLIST`

### Pool Stream
- `POOL_STREAM_ENABLED`, `POOL_STREAM_MODE`
- `HELIUS_LASERSTREAM_URL`, `HELIUS_LASERSTREAM_X_TOKEN`
- `POOL_STREAM_TTL_MS`, `POOL_STREAM_MIN_ROUTES`, `POOL_STREAM_MAX_ROUTES`
- `POOL_STREAM_PREFETCH_ENABLED`, `POOL_STREAM_PREFETCH_CONCURRENCY`

### Account Stream + Cache
- `ACCOUNT_STREAM_ENABLED`, `ACCOUNT_STREAM_MODE`
- `ACCOUNT_STREAM_TTL_MS`, `ACCOUNT_STREAM_MAX_ACCOUNTS_PER_STREAM`
- `ACCOUNT_CACHE_TTL_MS`, `ACCOUNT_CACHE_STRICT`, `ACCOUNT_CACHE_MAX`
- `ACCOUNT_PREFETCH_ON_START`, `ACCOUNT_PREFETCH_BATCH_SIZE`, `ACCOUNT_PREFETCH_CONCURRENCY`
- `CONTEXT_ALLOW_RPC` (should be `false` for RPC-free scanning)

### Submission (Helius)
- `HELIUS_SENDER_ENABLED`, `HELIUS_SENDER_URL`, `HELIUS_SENDER_MIN_TIP_LAMPORTS`
- `EXECUTION_DYNAMIC_PRIORITY_FEE`, `PRIORITY_FEE_MICROLAMPORTS`
- `HELIUS_REBATE_ENABLED`, `HELIUS_REBATE_ADDRESS`, `HELIUS_REBATE_RPC_URL`

### ALT
- `ALT_ENABLED`, `ALT_AUTO_CREATE`, `ALT_AUTO_EXTEND`
- `ALT_CACHE_TTL_MS`

### Legacy Jito (optional)
- `JITO_ENABLED`, `JITO_MIN_TIP_LAMPORTS`, `JITO_TIP_PERCENTAGE`

---

## Observability
- `out.log` includes:
  - Scan loop timing and route counts.
  - Simulation failures (CLMM/DLMM liquidity issues).
  - Execution timing (alt_setup, sender submission).
  - Pending tx monitor status.

---

## Current Constraints / Notes
- WSOL base mint is enforced.
- MAX_HOPS is configurable (3-hop optional and whitelistable).
- Many failures are simulation failures (0x177a), not tip-related.
- DLMM/CLMM pools can error if bin/tick arrays are missing or illiquid.
- With `ACCOUNT_CACHE_STRICT=true` and `CONTEXT_ALLOW_RPC=false`, missing account snapshots will skip routes until prefetch/streams fill the cache.

---

## Entry Points
- `src/index.ts` (CLI and startup)
- `src/app.ts` (init sequence and scanner start)
- `src/scanner/scanner.ts` (core loop)
- `src/execution/executor.ts` (tx build and submit)
- `programs/arb_router/src/lib.rs` (on-chain execution)
