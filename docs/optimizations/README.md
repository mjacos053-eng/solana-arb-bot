# Solana Arbitrage Bot Optimizations

This directory contains detailed specifications for implementing performance optimizations.

---

## Priority Order

| # | Optimization | Complexity | Impact | ROI |
|---|--------------|------------|--------|-----|
| 1 | [Pre-filter by Edge](./01-pre-filter-edge.md) | 1 day | High | ⭐⭐⭐⭐⭐ |
| 2 | [Local Quote Engine](./02-local-quote-engine.md) | 3-5 days | Very High | ⭐⭐⭐⭐⭐ |
| 3 | [Prebuilt TX Templates](./03-prebuilt-templates.md) | 2-3 days | Medium | ⭐⭐⭐⭐ |
| 4 | [Aggressive Rebroadcast](./04-aggressive-rebroadcast.md) | 1 day | Medium | ⭐⭐⭐⭐ |
| 5 | [On-chain Program](./05-onchain-program.md) | 1-2 weeks | Very High | ⭐⭐⭐⭐⭐ |
| 6 | [Colocation](./06-colocation-infrastructure.md) | DevOps | High | ⭐⭐⭐⭐ |
| 7 | [Meteora DLMM Local Quoter](./07-meteora-dlmm-quoter.md) | 2-3 days | Medium | ⭐⭐⭐ |
| 8 | [BinArray Coverage Loop](./08-binarray-coverage-loop.md) | 1-2 days | Medium | ⭐⭐⭐ |
| 9 | [Clock Cache by Slot](./09-clock-cache-by-slot.md) | 1 day | Medium | ⭐⭐⭐ |
| 10 | [On-chain Guard (ActiveBin)](./10-onchain-guard-activebin.md) | 1 day | Medium | ⭐⭐⭐ |
| 11 | [Jito Tips Refactor](./11-jito-tips-refactor.md) | 1-2 days | Medium | ⭐⭐⭐ |
| 12 | [Priority Fee Accounts](./12-priority-fee-accounts.md) | 1 day | Medium | ⭐⭐⭐ |
| 13 | [CU Estimation Model](./13-cu-estimation-model.md) | 1-2 days | High | ⭐⭐⭐⭐ |
| 14 | [Whirlpool Guard](./14-whirlpool-guard.md) | 1 day | Medium | ⭐⭐⭐ |
| 15 | [Raydium CLMM Guard](./15-raydium-clmm-guard.md) | 1 day | Medium | ⭐⭐⭐ |

---

## Quick Start

### Phase 1: Quick Wins (Week 1)
1. **01-pre-filter-edge.md** - Skip obviously unprofitable routes
2. **04-aggressive-rebroadcast.md** - Improve landing rate
3. **08-binarray-coverage-loop.md** - Better DLMM quote coverage
4. **09-clock-cache-by-slot.md** - Lower latency with slot-aware cache

### Phase 2: Core Performance (Week 2-3)
5. **02-local-quote-engine.md** - 3-10x faster quotes
6. **03-prebuilt-templates.md** - Faster TX building
7. **07-meteora-dlmm-quoter.md** - Fast Meteora quotes (if DLMM-heavy)
8. **13-cu-estimation-model.md** - Accurate CU pricing
9. **11-jito-tips-refactor.md** - Tip sizing on real CU cost
10. **12-priority-fee-accounts.md** - Better priority fee estimates

### Phase 3: Game Changers (Week 4+)
11. **05-onchain-program.md** - Guaranteed profit or revert
12. **10-onchain-guard-activebin.md** - Guard DLMM state on-chain
13. **14-whirlpool-guard.md** - Guard Whirlpool sqrtPrice
14. **15-raydium-clmm-guard.md** - Guard CLMM sqrtPriceX64
15. **06-colocation-infrastructure.md** - Minimize latency

---

## Implementation Notes

### For each optimization:
1. Read the full spec
2. Understand acceptance criteria
3. Implement in a feature branch
4. Test thoroughly
5. Measure before/after metrics
6. Document any deviations

### Metrics to track:
- Quote time (ms)
- TX build time (ms)
- End-to-end latency (ms)
- Landing rate (%)
- Profit per trade
- Simulations skipped (%)

---

## Architecture Impact

```
Current Flow:
Route → SDK Quote → SDK Build → Send → Hope

Optimized Flow:
Account Update → Pre-filter → Local Quote → Template Patch → Router Program → Rebroadcast
     ↑              ↑              ↑              ↑              ↑              ↑
   Reactive      01-spec        02-spec        03-spec        05-spec        04-spec
```

---

## Dependencies Between Optimizations

```
01-pre-filter-edge ─────────────────────────────┐
                                                │
02-local-quote-engine ──────────────────────────┼──→ Maximum Performance
                                                │
03-prebuilt-templates ──────────────────────────┤
                                                │
04-aggressive-rebroadcast ─────────────────────┘

05-onchain-program ─────────────────────────────→ Profit Guarantee (independent)
10/14/15 on-chain guards ───────────────────────→ Pool state safety (independent)
13-cu-estimation-model ────────→ 11-jito-tips-refactor
13-cu-estimation-model ────────→ 12-priority-fee-accounts

06-colocation ──────────────────────────────────→ Latency (independent)
```

- 01, 02, 03, 04 can be implemented in any order
- 05 (on-chain program) is independent but highest impact
- 06 (colocation) is purely infrastructure, no code changes

---

## Expected Results

After all optimizations:

| Metric | Current | Target |
|--------|---------|--------|
| Quote time | 10-20ms | 1-3ms |
| TX build time | 40-60ms | 5-10ms |
| End-to-end latency | 200-500ms | 50-100ms |
| Landing rate | 60% | 85%+ |
| Wasted simulations | 90% | 30% |
| Loss trades | Possible | Impossible (with router) |

---

## Questions?

Each spec file contains:
- Problem statement
- Technical specification with code examples
- Files to create/modify
- ENV variables
- Acceptance criteria
- Testing strategy
- Risks and mitigations
