# Future Improvements

This document tracks potential improvements and optimizations for the arbitrage bot.

## Current Status

### Implemented DEXes
| DEX | Pool Types | Status |
|-----|------------|--------|
| **Raydium** | CLMM, Standard AMM, CPMM | Active |
| **Orca** | Whirlpools (Concentrated) | Active |
| **Meteora** | DLMM | Active |
| **Phoenix** | Orderbook | Optional (disabled by default) |
| **Openbook** | Orderbook | Optional (disabled by default) |
| **Lifinity** | Price feed (optional) | Read-only |

### Implemented Infra
- **Helius LaserStream** for pool account updates (hot-pool scanning)
- **Account stream + cache** for pool dependencies (RPC-free quoting)
- **Reactive scanner** (event-driven scans + batch fallback)
- **Pre-filter by theoretical edge** to skip unprofitable routes
- **Local quote engine** (Raydium/Orca/Meteora) with SDK fallback
- **Prebuilt TX templates** to reduce build latency
- **Aggressive rebroadcast** for better landing rate
- **On-chain pool state guards** (DLMM activeBin, Whirlpool/CLMM sqrtPrice)
- **Helius Sender** for low-latency submission (dual routing)
- **Dynamic priority fees** via Helius Priority Fee API
- **ALT pre-population + caching** to keep v0 tx sizes small
- **Async tx monitor** with pending queue and backoff

### Not Implemented (and why)
| DEX | Reason |
|-----|--------|
| **Jupiter** | Aggregator; routes through DEXes we already scan |
| **PumpSwap** | Meme-focused, high risk, paid API |

---

## Potential Improvements

### High Impact

#### 1. Route Pruning / Auto-Disable
- Track routes that never yield profit
- Auto-disable cold routes to keep scan cycles <1s
- **Complexity:** Medium

#### 2. Multi-Base Tokens
- Add USDC base alongside WSOL
- Expand non-WSOL base route set (same-DEX + 3-hop already supported for WSOL)
- **Complexity:** Low–Medium

#### 3. Dynamic Amount Bucketing
- Try multiple input sizes for the same route (N, N/2, N/4)
- Increase hit rate during thin liquidity windows
- **Complexity:** Medium

### Medium Impact

#### 4. Multi-Region Sender Broadcast
- Send via multiple Sender regions or RPCs in parallel
- Reduce tail latency
- **Complexity:** Medium

#### 5. Route-Level Fee Models
- Track real execution fees per DEX and adjust MIN_PROFIT dynamically
- **Complexity:** Medium

### Low Impact / Nice to Have

#### 6. Historical Analytics
- Route hit rate, latency distribution, profit histogram
- Daily/weekly summaries

#### 7. Multi-Wallet Execution
- Split risk and allow parallel submission

---

## Quick Wins (Recommended Next Steps)

1. Add route pruning based on historical hit-rate
2. Evaluate USDC base token for additional spreads
3. Add multi-region Sender broadcast for tail latency
4. Add bucketed amount scanning (N, N/2, N/4) per route

---

## Notes

- Always test changes in scan-only mode first (`EXECUTE_ARBS=false`).
- `MIN_PROFIT_LAMPORTS` is desired profit; runtime threshold adds fees automatically.
