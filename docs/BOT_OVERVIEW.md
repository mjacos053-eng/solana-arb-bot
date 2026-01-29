# Solana Arbitrage Bot - Technical Overview

## Architecture

Multi-DEX arbitrage bot for Solana that executes atomic 2–3 hop circular routes (WSOL → Token → WSOL), with optional same-DEX routes and 3-hop whitelist.

### Supported DEXes
- **Raydium** (AMM v4, CPMM, CLMM/Concentrated)
- **Orca Whirlpool** (Concentrated liquidity)
- **Meteora DLMM** (Dynamic liquidity market maker)

### Key Components

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Pool Loaders   │────▶│  Route Builder   │────▶│    Scanner      │
│  (Raydium/Orca/ │     │  (2–3 hop routes)│     │  (Golden search │
│   Meteora)      │     │                  │     │   optimization) │
└─────────────────┘     └──────────────────┘     └────────┬────────┘
                                                          │
┌─────────────────┐     ┌──────────────────┐              │
│  LaserStream    │────▶│  Account Cache   │◀─────────────┘
│  (Real-time     │     │  (In-memory      │
│   updates)      │     │   quoting)       │
└─────────────────┘     └──────────────────┘
                                 │
                                 ▼
                        ┌──────────────────┐     ┌─────────────────┐
                        │    Executor      │────▶│  On-chain       │
                        │  (TX builder)    │     │  Router Program │
                        └──────────────────┘     └─────────────────┘
```

## Data Flow

1. **Pool Loading**: Fetch pools from DEX APIs, filter by TVL ($20k+), cache locally
2. **Route Building**: Generate 2–3 hop routes (same-DEX optional, 3-hop whitelist + bridge tokens)
3. **Real-time Updates**: LaserStream (Helius) pushes account updates for subscribed pools
4. **Reactive Scanning**: On account update, re-quote affected routes
5. **Quote Engine**: Local in-memory quoting (no RPC calls per quote)
6. **Execution**: Build TX via on-chain router program, submit via Helius staked connection

## Current Configuration

```bash
# Base settings
BASE_AMOUNT_TOKEN=1              # 1 SOL per trade
MIN_PROFIT_LAMPORTS=300000       # ~0.0003 SOL minimum profit
FILTER_MIN_TVL=20000             # $20k minimum pool TVL
CONTEXT_CACHE_MIN_SIZE=50        # Auto-recover if cache shrinks

# Routes
MAX_HOPS=3                       # 2–3 hop routes (WSOL → X → WSOL)
ALLOW_SAME_DEX=true              # Same-DEX routes (fee-tier + type arb)
THREE_HOP_WHITELIST_ONLY=true    # Limit 3-hop to known triangles
THREE_HOP_TRIANGLES=USDC-USDT,USDC-mSOL,USDC-jitoSOL,mSOL-jitoSOL
BRIDGE_TOKENS=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB,7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs,3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh,mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So,J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn,bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1
SKIP_CLMM_TO_CLMM=false          # Allow CLMM-to-CLMM routes

# Execution
JITO_ENABLED=false               # Using Helius staked sender instead
HELIUS_SENDER_ENABLED=true       # Priority execution via Helius
PRIORITY_FEE_MICROLAMPORTS=100000

# Real-time
POOL_STREAM_MODE=laser           # Helius LaserStream for updates
ACCOUNT_STREAM_ENABLED=true      # In-memory account cache
REACTIVE_SCAN_ENABLED=true       # Event-driven scanning
REACTIVE_FALLBACK_ENABLED=true   # Full scan if reactive stalls
```

## Pool Statistics

| DEX | Pools | Pool Types |
|-----|-------|------------|
| Raydium | varies | AMM v4, CPMM, CLMM |
| Orca | varies | Whirlpool (concentrated) |
| Meteora | varies | DLMM |
| **Total** | **varies** | |

**Routes Generated**: variable (same-DEX + 3-hop whitelist enabled)

## Performance Metrics

- **Scan rate**: ~12-15 routes/sec (reactive mode)
- **LaserStream updates**: ~1000/min
- **Memory usage**: ~230 MB RSS
- **Quote latency**: <1ms (local quote engine)

## On-Chain Router Program

Custom Anchor program deployed at: `8Vyogk2Gq8nidQrhDJ7h9atZ3Ki9rhuGT8U3zVoU4EvZ`

Features:
- Atomic multi-hop execution (2-3 hops)
- Per-hop CPI to DEX programs
- Profit validation on-chain
- Price guards (DLMM activeId, Whirlpool sqrtPrice, Raydium CLMM sqrtPriceX64)

## The Problem

Despite correct implementation:
- **No profitable opportunities found** over extended periods
- Best profit seen: **-0.0008 SOL** (negative, meaning loss)
- Threshold: **0.000655 SOL** (including fees)

### Profit Gap Analysis

```
Expected profit threshold: 0.000655 SOL
├── MIN_PROFIT_LAMPORTS:  0.000300 SOL
├── Base TX fee:          0.000005 SOL
├── Priority fee:         0.000140 SOL
└── Jito tip:             0.000200 SOL
                          ─────────────
                          0.000645 SOL + buffer
```

Best opportunities seen are ~0.0006 SOL below threshold.

---

# Questions for Solana Developers

## 1. Latency & Competition

We use Helius LaserStream for real-time updates and staked connections for TX submission.

**Questions:**
- What latency should we expect from LaserStream to actual slot?
- Are there faster data sources used by successful arb bots?
- Is sub-100ms reaction time competitive, or do we need <10ms?

## 2. Route Strategy

Currently scanning 2–3 hop routes (same-DEX enabled; 3-hop whitelist).

**Questions:**
- Are the 3-hop whitelist triangles sufficient, or should we expand them?
- Are there specific DEX pairs known for price discrepancies?
- Should we bias toward specific pool types (CLMM vs AMM)?

## 3. Base Amount Optimization

Trading 1 SOL per arb attempt.

**Questions:**
- Is 1 SOL optimal, or should we use variable amounts?
- How do successful bots determine optimal trade size?
- Does larger size reduce competition (fewer bots can match)?

## 4. MEV & Jito

Currently using Helius staked sender instead of Jito bundles.

**Questions:**
- Is Jito essential for profitable arb on Solana in 2025?
- What tip levels are competitive? (We configured 5% of profit)
- Are there alternative MEV strategies beyond Jito?

## 5. Market Conditions

**Questions:**
- Is arbitrage on major WSOL pairs still profitable in current market?
- Are profits concentrated during specific times (volatility spikes)?
- Should we focus on smaller/newer tokens instead of majors?

## 6. Technical Improvements

**Questions:**
- Is local quoting accurate enough, or should we simulate on-chain?
- Are there common pitfalls in CLMM/DLMM quoting?
- How important is CU optimization for landing TXs?

## 7. Alternative Strategies

If simple cross-DEX arb is saturated:

**Questions:**
- What other MEV strategies work on Solana? (liquidations, sandwiching, JIT?)
- Are there less competitive DEXes/pools to target?
- Should we consider multi-chain arb (Solana ↔ Base/ETH)?

---

## Technical Details for Review

### Quote Engine

We implemented local quoting for all pool types:
- **Raydium AMM**: Constant product formula
- **Raydium CPMM**: Curve calculator from SDK
- **Raydium CLMM**: Tick-based with tickArrayCache
- **Orca Whirlpool**: Tick-based with sqrtPrice
- **Meteora DLMM**: Bin-based with dynamic fees

### Execution Flow

```
1. Detect opportunity (profit > threshold)
2. Build TX with on-chain router
3. Add price guards (assert current state matches quote)
4. Submit via Helius staked sender
5. Monitor confirmation
6. Rebroadcast if needed
```

### Guards Implementation

To prevent stale quote execution:
- **DLMM Guard**: Assert activeBinId within ±5 bins
- **Whirlpool Guard**: Assert sqrtPrice within 50 bps
- **Raydium CLMM Guard**: Assert sqrtPriceX64 within 50 bps

---

## Repository Structure

```
/opt/solana-arb-bot/
├── src/
│   ├── scanner/         # Route building, scanning logic
│   ├── execution/       # TX building, submission
│   ├── quote/           # Local quote engines per DEX
│   ├── raydium/         # Raydium adapter
│   ├── orca/            # Orca adapter
│   ├── meteora/         # Meteora adapter
│   └── streams/         # LaserStream, WebSocket handlers
├── programs/
│   └── arb_router/      # On-chain Anchor program
└── data/
    └── *_pools.json     # Cached pool data
```

## Contact

Looking for feedback on:
1. Is our approach fundamentally flawed?
2. What are we missing that successful bots do?
3. Is this market too competitive for new entrants?

Any insights appreciated!
