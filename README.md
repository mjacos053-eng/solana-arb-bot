# Solana Arbitrage Bot

Solana Arbitrage Bot is a TypeScript-based scanner + executor for WSOL-based arbitrage across Solana DEXes. It uses real-time account updates (Helius LaserStream) plus an in-memory account cache and local quote engine (no per-route RPC) and submits atomic swaps through an on-chain router. Transactions are sent via Helius Sender (dual routing to validators + Jito) with dynamic compute/priority fee tuning.

## 🚀 Features

- **Multi-DEX Support**: Raydium (CLMM, Standard, CPMM), Orca Whirlpools, Meteora DLMM, Phoenix/Openbook orderbooks (optional/disabled by default)
- **Low-Latency Account Stream**: Helius LaserStream (`helius-laserstream`) with WS fallback for pool + dependency accounts
- **In-Memory Quotes**: Account snapshot cache drives local swap quotes without per-route RPC
- **Smart Routing**: 2–3 hop routes with optional same-DEX + 3-hop whitelist (bridge tokens for middle pools)
- **Reactive Scanner**: Event-driven scans on account updates with batch fallback
- **Fresh Quote Execution**: Refreshes swap context from the latest account cache before execution
- **On-chain Profit Guard**: Router enforces min profit on-chain
- **On-chain Pool Guards**: DLMM activeBin + Whirlpool/CLMM sqrtPrice deviation checks
- **Helius Sender**: Dual-route submission with priority fee estimation and optional rebates
- **ALT Support**: Multi-table ALTs + pre-population to keep v0 tx size small
- **Stale Filters**: Scan/execution timeouts to avoid stale opportunities

## 📦 Installation

```bash
git clone git@github.com:sanyo4ever/solana-arb-bot.git
cd solana-arb-bot
npm install
```

## ⚙️ Configuration

1. Copy the example environment file:

```bash
cp .env.example .env
```

2. Open `.env` and fill in all required environment variables.

### Helius (RPC + Streaming)

```bash
HELIUS_API_KEY=...
HELIUS_RPC_URL=https://mainnet.helius-rpc.com/?api-key=...

POOL_STREAM_ENABLED=true
POOL_STREAM_MODE=laser
HELIUS_LASERSTREAM_URL=https://laserstream-mainnet-fra.helius-rpc.com
HELIUS_LASERSTREAM_X_TOKEN=...
POOL_STREAM_WS_URL=wss://atlas-mainnet.helius-rpc.com/?api-key=...
POOL_STREAM_HTTP_URL=https://mainnet.helius-rpc.com/?api-key=...
```

### Account Stream (pool + dependency accounts)

```bash
ACCOUNT_STREAM_ENABLED=true
ACCOUNT_STREAM_MODE=laser
ACCOUNT_STREAM_WS_URL=wss://atlas-mainnet.helius-rpc.com/?api-key=...
ACCOUNT_STREAM_HTTP_URL=https://mainnet.helius-rpc.com/?api-key=...
ACCOUNT_STREAM_TTL_MS=1000
ACCOUNT_STREAM_MAX_ACCOUNTS_PER_STREAM=2000
ACCOUNT_STREAM_WS_PER_CONNECTION=100
```

### Account Cache (no per-route RPC)

```bash
ACCOUNT_CACHE_TTL_MS=500
ACCOUNT_CACHE_STRICT=true
ACCOUNT_CACHE_MAX=10000
CONTEXT_CACHE_MIN_SIZE=50
ACCOUNT_PREFETCH_ON_START=true
ACCOUNT_PREFETCH_BATCH_SIZE=100
ACCOUNT_PREFETCH_CONCURRENCY=4
CONTEXT_ALLOW_RPC=false
```

### Execution (atomic swaps)

Enable execution by setting:

- `EXECUTE_ARBS=true`
- `MAX_SLIPPAGE_BPS` (default: `50` = 0.5%)
- `MIN_PROFIT_LAMPORTS` (desired profit; must be `>= 0`)
- `COMPUTE_UNIT_LIMIT` (default: `1400000`)
- `EXECUTION_DYNAMIC_COMPUTE_UNITS=true`
- `EXECUTION_DYNAMIC_PRIORITY_FEE=true`
- `SKIP_PREFLIGHT=true`
- `GUARD_ENABLED=true` (enable on-chain pool state guards)
- `DLMM_MAX_BIN_DEVIATION` (activeBin tolerance)
- `WHIRLPOOL_MAX_DEVIATION_BPS` (sqrtPrice tolerance)
- `RAYDIUM_CLMM_MAX_DEVIATION_BPS` (sqrtPriceX64 tolerance)

Notes:
- Runtime min-profit adds base fee + priority fee + tip floor (+ buffer). See `EXECUTION_GUIDE.md` for details.
- `BASE_ADDRESS_TOKEN` must be WSOL (`So11111111111111111111111111111111111111112`).
- The bot pre-creates ATAs at startup and refreshes them per scan cycle.

### Reactive fallback (safety net)

```bash
REACTIVE_FALLBACK_ENABLED=true
REACTIVE_FALLBACK_INTERVAL_MS=30000
REACTIVE_FALLBACK_MIN_SCANS=1
```

If the reactive stream stalls (no scans in the last interval), the bot runs a full scan to avoid going idle.

### Route Expansion (same-DEX + 3-hop)

```bash
# Allow same-DEX routes (fee-tier + type arbitrage)
ALLOW_SAME_DEX=true

# Enable 3-hop routes (WSOL -> via -> mid -> WSOL)
MIN_HOPS=2
MAX_HOPS=3
THREE_HOP_ENABLED=true
THREE_HOP_MIN_PROFIT_MULTIPLIER=1.5
THREE_HOP_MAX_ROUTES=500
THREE_HOP_MIN_POOL_TVL=10000
THREE_HOP_FILTER_SAME_TYPE=false
THREE_HOP_WHITELIST_ONLY=true
THREE_HOP_TRIANGLES=USDC-USDT,USDC-mSOL,USDC-jitoSOL,mSOL-jitoSOL

# Bridge tokens allow non-WSOL middle pools (USDC-USDT, USDC-mSOL, etc.)
BRIDGE_TOKENS=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB,7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs,3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh,mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So,J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn,bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1
```

### Helius Sender (recommended submission path)

```bash
HELIUS_SENDER_ENABLED=true
HELIUS_SENDER_URL=http://fra-sender.helius-rpc.com/fast
HELIUS_SENDER_MIN_TIP_LAMPORTS=200000
```

Sender requires:
- **Tip instruction** to a Helius/Jito tip account (min 0.0002 SOL)
- **Priority fee** via `ComputeBudgetProgram.setComputeUnitPrice`
- `skipPreflight=true`

### Helius Rebates (optional)

```bash
HELIUS_REBATE_ENABLED=true
HELIUS_REBATE_ADDRESS=<your SOL address>
HELIUS_REBATE_RPC_URL=https://mainnet.helius-rpc.com/?api-key=...
```

### ALT (Address Lookup Tables)

```bash
ALT_ENABLED=true
ALT_AUTO_CREATE=true
ALT_AUTO_EXTEND=false
ALT_CACHE_TTL_MS=300000
```

`ALT_AUTO_EXTEND=false` keeps execution fast; missing addresses will be inlined (larger tx). See `ALT_SYNC_GUIDE.md`.

### Optional DEX sources (Phoenix/Openbook/Lifinity)

Phoenix/Openbook adapters read pool data from a URL or a local JSON file. The JSON must include token mints, decimals, and a price (tokenB per tokenA). Optional fields like `tvl` and `volume24h` are used for filtering.
Adapters are disabled in `src/app.ts` by default; uncomment to enable.

Environment variables:
- `PHOENIX_POOLS_URL` or `PHOENIX_POOLS_FILE`
- `OPENBOOK_POOLS_URL` or `OPENBOOK_POOLS_FILE`
- `PHOENIX_PROGRAM_ID`, `OPENBOOK_PROGRAM_ID` (optional metadata)
- `LIFINITY_POOLS_URL` (default: `https://api.lifinity.io/v1/pools`)
- `FIXED_DEX_FEE_BPS` (default: `25` for 0.25%)
- `ORDERBOOK_PRICE_TTL_MS` (default: `5000` ms cache for best bid/ask)

Example JSON (file or URL response):
```json
[
  {
    "id": "market_or_pool_address",
    "tokenA": { "symbol": "SOL", "address": "So11111111111111111111111111111111111111112", "decimals": 9 },
    "tokenB": { "symbol": "USDC", "address": "Es9vMFrzaCERmJfrF4H2FYr3bSxi4bP8CrdFf3K6qT8m", "decimals": 6 },
    "price": 150.12,
    "tvl": 100000,
    "volume24h": 50000
  }
]
```

### Legacy Jito bundles (optional)

Jito bundle submission exists but is **disabled by default** (`JITO_ENABLED=false`). If you re-enable it, see `JITO_INTEGRATION.md` for notes and required settings.

## 🚀 Running

### Development mode

```bash
npm run dev
```

### Single deal and stop

```bash
npm run dev-once
```

### Utility Commands

Scan wallet to register existing ATA/OpenOrders (rent accounts):

```bash
npm run scan-wallet
```

Close empty rent accounts from the registry (ATA/OpenOrders + ALT lookup tables):

```bash
npm run close-rents
```

Recover all rent (scan + close):

```bash
npm run recover-all
```

Sync ALT tables from blockchain:

```bash
npm run sync-alts
```

Tip: Stop the bot first, and set `ALT_ENABLED=false` if you don't want tables recreated.

Router admin helpers:

```bash
npm run router-status
npm run pause-router
npm run resume-router
```

### Build the project

```bash
npm run build
```

### Run in production

```bash
npm run prod
```

> Alternative with process cleanup:
```bash
npm run prodd
```

## 📚 Tech Stack

- TypeScript
- PM2
- Solana Web3.js
- Raydium SDK
- Orca Whirlpools SDK
- Meteora DLMM SDK
- Helius LaserStream (`helius-laserstream`)
- Helius Sender + Priority Fee API

## 📖 Documentation

- `EXECUTION_GUIDE.md` - Atomic execution system and safety features
- `ARCHITECTURE_OVERVIEW.md` - Current runtime architecture
- `ALT_SYNC_GUIDE.md` - ALT synchronization and pre-population
- `JITO_INTEGRATION.md` - Legacy Jito bundle integration notes
- `JITO_CONFIG_RECOMMENDATIONS.md` - Sender/Jito config notes
- `IMPROVEMENTS.md` - Roadmap and ideas

## 👤 About Me

I’m an AI Solutions Architect and a veteran of the fight against russia. I build practical, production‑grade systems that prioritize speed, safety, and reliability.

## ❤️ Support

If this project saves you time or money, consider supporting its development:
- PayPal: sanyo4ever@gmail.com

## 📄 License

ISC (see `LICENSE`)
