# Optimization 01: Pre-filter by Theoretical Edge

## Priority: HIGH
## Complexity: 1 day
## Expected Impact: -50-70% unnecessary simulations
## Status: Implemented (scanner pre-filter)

---

## Problem

Currently, the scanner simulates ALL routes regardless of whether they have any chance of being profitable. Simulation is expensive (5-20ms per route), and most routes have no price discrepancy.

## Goal

Skip routes where the theoretical price edge is smaller than the minimum required profit (fees + slippage + tip). This avoids wasting CPU and RPC on obviously unprofitable routes.

---

## Technical Specification

### 1. Calculate Implied Price from Pool State

For each pool in a route, calculate the implied price from reserves:

```typescript
// For AMM/CPMM pools (constant product)
function getImpliedPrice(reserveA: BN, reserveB: BN): Decimal {
    return new Decimal(reserveB.toString()).div(reserveA.toString());
}

// For CLMM pools - use sqrt_price
function getImpliedPriceFromSqrtPrice(sqrtPriceX64: BN): Decimal {
    const sqrtPrice = new Decimal(sqrtPriceX64.toString()).div(new Decimal(2).pow(64));
    return sqrtPrice.mul(sqrtPrice);
}
```

### 2. Calculate Theoretical Edge

For a 2-hop route A → B → A:

```typescript
function calculateTheoreticalEdge(
    priceAtoB_pool1: Decimal,  // Price of B in terms of A on pool 1
    priceBtoA_pool2: Decimal,  // Price of A in terms of B on pool 2
): Decimal {
    // If we buy B with A on pool1, then sell B for A on pool2
    // Edge = (1 / priceAtoB_pool1) * priceBtoA_pool2 - 1
    const impliedReturn = priceBtoA_pool2.div(priceAtoB_pool1);
    return impliedReturn.sub(1); // Positive = potential profit
}
```

### 3. Calculate Minimum Required Edge

```typescript
function getMinRequiredEdge(config: ExecutionConfig): Decimal {
    const feeBps = 25 * 2; // ~0.25% per swap * 2 hops (conservative estimate)
    const slippageBps = PRE_FILTER_SLIPPAGE_BPS >= 0
        ? PRE_FILTER_SLIPPAGE_BPS
        : config.maxSlippageBps;
    const tipBps = Math.ceil((config.minProfitLamports / LAMPORTS_PER_SOL) * 10000 / BASE_AMOUNT_SOL);

    const totalBps = feeBps + slippageBps + tipBps;
    return new Decimal(totalBps).div(10000);
}
```

### 4. Pre-filter in Scanner

Add this check BEFORE calling `getSwapContextCached()`:

```typescript
// In scanner.ts, inside the route handler
const theoreticalEdge = calculateTheoreticalEdge(
    getPoolPrice(hopPools[0], route.hops[0].inputMint),
    getPoolPrice(hopPools[1], route.hops[1].inputMint),
);

const minEdge = getMinRequiredEdge(executionConfig);

if (theoreticalEdge.lt(minEdge)) {
    // Skip this route - no chance of profit
    cycleStats.skippedByEdge += 1;
    return false;
}

// Continue with full simulation...
```

---

## Where to Implement

### Current implementation:
- `src/scanner/scanner.ts` includes pre-filter calculation and fail-open logic.
- No separate utility file; price/edge helpers are defined in the scanner.

### New ENV variables:
```bash
# Minimum theoretical edge to consider (in basis points)
# Default: auto-calculated from fees + slippage + min profit
PRE_FILTER_ENABLED=true
PRE_FILTER_MIN_EDGE_BPS=0  # 0 = auto-calculate
PRE_FILTER_SLIPPAGE_BPS=5  # 0-10 recommended; -1 uses MAX_SLIPPAGE_BPS
PRE_FILTER_FAIL_OPEN_ENABLED=true
PRE_FILTER_FAIL_OPEN_ROUTES=10  # simulate top-N edges if all routes skipped
```

---

## Data Required

To calculate implied price, you need pool reserves. These are already available from:

1. **Raydium AMM/CPMM**: `poolKeys.baseReserve`, `poolKeys.quoteReserve`
2. **Raydium CLMM**: `poolInfo.sqrtPriceX64`
3. **Orca Whirlpool**: `whirlpoolData.sqrtPrice`
4. **Meteora DLMM**: `activeBin.price` or calculate from bin arrays

The account cache (`poolAccountCache`) should already have this data from LaserStream.

---

## Acceptance Criteria

1. [ ] Routes with edge < min_edge are skipped without simulation
2. [ ] New metric `skippedByEdge` in cycle summary logs
3. [ ] No false negatives (don't skip actually profitable routes)
4. [ ] Log format: `📈 Cycle summary: ... | skippedByEdge=450`
5. [ ] Performance improvement measurable (fewer simulations per cycle)

---

## Testing

1. Run scanner with `PRE_FILTER_ENABLED=false` - count simulations
2. Run scanner with `PRE_FILTER_ENABLED=true` - count simulations
3. Expected: 50-70% reduction in simulations
4. Verify: No profitable routes were incorrectly skipped (check logs)

---

## Risks

- **False negatives**: If price calculation is wrong, might skip profitable routes
- **Mitigation**: Use conservative fee estimates, add 10% buffer to minEdge
