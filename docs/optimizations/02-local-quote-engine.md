# Optimization 02: Local Quote Engine (No SDK)

## Priority: VERY HIGH
## Complexity: 3-5 days
## Expected Impact: 3-10x faster quote calculation
## Status: Implemented (local quote engine + SDK fallback)

---

## Problem

Current implementation uses SDK methods (`prepareSwapContext`, `simulateWithContext`) which:
1. Parse account data on every call
2. Have overhead from SDK abstractions
3. May make unnecessary RPC calls internally

For MEV, every millisecond counts. The top bots use pure math implementations.

## Goal

Implement native TypeScript/JavaScript swap math for the main DEX variants:
1. Raydium CPMM (constant product)
2. Raydium CLMM (concentrated liquidity)
3. Raydium Standard (AMM v4/v5)
4. Orca Whirlpool (concentrated liquidity)
5. Meteora DLMM (bin-based liquidity)

This eliminates SDK overhead and gives 3-10x speedup per quote.

Current code paths:
- `src/quote/raydiumCpmm.ts`
- `src/quote/raydiumClmm.ts`
- `src/quote/raydiumStandard.ts`
- `src/quote/orcaWhirlpool.ts`
- `src/quote/meteoraDlmm.ts`

---

## Technical Specification

### 1. Raydium CPMM Quote (Constant Product)

Formula: `x * y = k` (with fees)

```typescript
// src/quote/raydiumCpmm.ts

import BN from 'bn.js';

export interface CpmmPoolState {
    baseReserve: BN;
    quoteReserve: BN;
    lpSupply: BN;
    protocolFeeRate: number;  // e.g., 25 = 0.25%
    tradeFeeRate: number;     // e.g., 25 = 0.25%
}

export function quoteCpmmSwap(
    pool: CpmmPoolState,
    amountIn: BN,
    baseToQuote: boolean,  // true = sell base for quote
): { amountOut: BN; fee: BN; priceImpact: number } {
    const [reserveIn, reserveOut] = baseToQuote
        ? [pool.baseReserve, pool.quoteReserve]
        : [pool.quoteReserve, pool.baseReserve];

    // Total fee in basis points
    const totalFeeBps = pool.protocolFeeRate + pool.tradeFeeRate;

    // Amount after fee
    const amountInAfterFee = amountIn
        .mul(new BN(10000 - totalFeeBps))
        .div(new BN(10000));

    // Constant product formula: dy = y * dx / (x + dx)
    const numerator = reserveOut.mul(amountInAfterFee);
    const denominator = reserveIn.add(amountInAfterFee);
    const amountOut = numerator.div(denominator);

    // Fee amount
    const fee = amountIn.sub(amountInAfterFee);

    // Price impact
    const priceImpact = amountInAfterFee.muln(10000).div(reserveIn).toNumber() / 100;

    return { amountOut, fee, priceImpact };
}
```

### 2. Raydium CLMM Quote (Concentrated Liquidity)

More complex - need to traverse tick arrays:

```typescript
// src/quote/raydiumClmm.ts

import BN from 'bn.js';
import Decimal from 'decimal.js';

export interface ClmmPoolState {
    sqrtPriceX64: BN;
    tickCurrent: number;
    liquidity: BN;
    feeRate: number;  // e.g., 2500 = 0.25%
    tickSpacing: number;
}

export interface TickArrayData {
    startTickIndex: number;
    ticks: Array<{
        tick: number;
        liquidityNet: BN;
        liquidityGross: BN;
    }>;
}

const Q64 = new Decimal(2).pow(64);

export function quoteClmmSwap(
    pool: ClmmPoolState,
    tickArrays: TickArrayData[],
    amountIn: BN,
    aToB: boolean,  // true = token A to token B
): { amountOut: BN; fee: BN; crossedTicks: number } {
    let sqrtPrice = new Decimal(pool.sqrtPriceX64.toString()).div(Q64);
    let liquidity = new Decimal(pool.liquidity.toString());
    let amountRemaining = new Decimal(amountIn.toString());
    let amountOut = new Decimal(0);
    let totalFee = new Decimal(0);
    let currentTick = pool.tickCurrent;
    let crossedTicks = 0;

    const feeRate = new Decimal(pool.feeRate).div(1_000_000);

    // Sort tick arrays by start index
    const sortedArrays = [...tickArrays].sort((a, b) =>
        aToB ? b.startTickIndex - a.startTickIndex : a.startTickIndex - b.startTickIndex
    );

    while (amountRemaining.gt(0) && liquidity.gt(0)) {
        // Find next initialized tick
        const nextTick = findNextInitializedTick(sortedArrays, currentTick, aToB, pool.tickSpacing);
        if (!nextTick) break;

        // Calculate sqrt price at next tick
        const sqrtPriceNext = tickToSqrtPrice(nextTick.tick);

        // Calculate max amount that can be swapped in this tick range
        const { amountInStep, amountOutStep } = computeSwapStep(
            sqrtPrice,
            sqrtPriceNext,
            liquidity,
            amountRemaining,
            feeRate,
            aToB,
        );

        // Apply fee
        const feeStep = amountInStep.mul(feeRate);
        totalFee = totalFee.add(feeStep);

        amountRemaining = amountRemaining.sub(amountInStep);
        amountOut = amountOut.add(amountOutStep);

        // If we've reached the tick boundary
        if (amountRemaining.gt(0)) {
            sqrtPrice = sqrtPriceNext;
            liquidity = liquidity.add(new Decimal(nextTick.liquidityNet.toString()).mul(aToB ? -1 : 1));
            currentTick = nextTick.tick;
            crossedTicks++;
        }
    }

    return {
        amountOut: new BN(amountOut.floor().toString()),
        fee: new BN(totalFee.floor().toString()),
        crossedTicks,
    };
}

function tickToSqrtPrice(tick: number): Decimal {
    // sqrtPrice = 1.0001^(tick/2)
    return new Decimal(1.0001).pow(tick / 2);
}

function computeSwapStep(
    sqrtPriceCurrent: Decimal,
    sqrtPriceTarget: Decimal,
    liquidity: Decimal,
    amountRemaining: Decimal,
    feeRate: Decimal,
    aToB: boolean,
): { amountInStep: Decimal; amountOutStep: Decimal } {
    // Simplified - full implementation needs to handle both directions
    // and edge cases (insufficient liquidity, etc.)

    const sqrtPriceDiff = sqrtPriceTarget.sub(sqrtPriceCurrent).abs();
    const maxAmountIn = liquidity.mul(sqrtPriceDiff);
    const amountInStep = Decimal.min(amountRemaining.mul(new Decimal(1).sub(feeRate)), maxAmountIn);

    // Calculate output based on liquidity math
    const amountOutStep = aToB
        ? amountInStep.mul(sqrtPriceCurrent).mul(sqrtPriceTarget).div(liquidity)
        : amountInStep.div(sqrtPriceCurrent.mul(sqrtPriceTarget)).mul(liquidity);

    return { amountInStep, amountOutStep };
}
```

### 3. Orca Whirlpool Quote

Similar to Raydium CLMM but with different tick spacing and data layout:

```typescript
// src/quote/orcaWhirlpool.ts

// Structure is similar to CLMM, but with Orca-specific:
// - Different tick spacing options (1, 8, 64, 128)
// - Different account layout for tick arrays
// - Token extensions support (Token-2022)

export function quoteWhirlpoolSwap(
    pool: WhirlpoolState,
    tickArrays: WhirlpoolTickArray[],
    amountIn: BN,
    aToB: boolean,
): { amountOut: BN; fee: BN } {
    // Implementation similar to CLMM
    // Key differences:
    // 1. Tick array layout (88 ticks per array vs Raydium's different structure)
    // 2. Fee calculation includes protocol fee split
    // 3. May need to handle Token-2022 transfer fees
}
```

---

## Integration with Scanner

### New Interface

```typescript
// src/quote/types.ts

export interface LocalQuoter {
    name: string;
    canQuote(poolType: string): boolean;
    quote(args: {
        poolId: string;
        poolData: Buffer;  // Raw account data
        inputMint: string;
        amountIn: BN;
    }): QuoteResult | null;
}

export interface QuoteResult {
    amountOut: BN;
    fee: BN;
    priceImpact: number;
    executionPrice: Decimal;
}
```

### Modify Scanner to Use Local Quoters

```typescript
// In scanner.ts

import { createLocalQuoter } from './quote';

const localQuoter = createLocalQuoter();

// In route handler, BEFORE getSwapContextCached:
const localQuote = localQuoter.quote({
    poolId: pool.id,
    poolData: getAccountSnapshot(pool.id)?.data,
    inputMint: hop.inputMint,
    amountIn: currentAmount,
});

if (localQuote) {
    // Use local quote - no RPC needed!
    currentAmount = localQuote.amountOut;
    // ... continue with next hop
} else {
    // Fallback to SDK-based quote
    const context = await getSwapContextCached(...);
}
```

---

## Files to Create

```
src/quote/
├── index.ts           # Factory and unified interface
├── types.ts           # Shared types
├── raydiumCpmm.ts     # Raydium AMM/CPMM constant product
├── raydiumClmm.ts     # Raydium CLMM concentrated liquidity
├── orcaWhirlpool.ts   # Orca Whirlpool concentrated liquidity
└── meteoraDlmm.ts     # (Optional) Meteora DLMM
```

## Files to Modify

1. `src/scanner/scanner.ts` - Use local quoters when available
2. `src/stream/poolAccountCache.ts` - Ensure raw account data is accessible

---

## ENV Variables

```bash
# Enable local quote engine
LOCAL_QUOTE_ENABLED=true

# Fallback to SDK if local quote fails
LOCAL_QUOTE_FALLBACK=true

# Which pool types to use local quotes for
LOCAL_QUOTE_POOL_TYPES=Cpmm,Concentrated
```

---

## Acceptance Criteria

1. [ ] Raydium CPMM quotes match SDK quotes (within 0.01% tolerance)
2. [ ] Raydium CLMM quotes match SDK quotes (within 0.1% tolerance)
3. [ ] Orca Whirlpool quotes match SDK quotes (within 0.1% tolerance)
4. [ ] Quote time reduced from ~10ms to ~1ms per hop
5. [ ] Zero RPC calls during local quoting
6. [ ] Fallback to SDK works correctly

---

## Testing Strategy

1. **Unit tests**: Compare local quote vs SDK quote for 100+ pool samples
2. **Benchmark**: Measure quote time with and without local engine
3. **Integration**: Run scanner with local quotes, verify no missed opportunities

---

## Risks

- **Math precision**: CLMM math is complex, easy to have rounding errors
- **Tick array edge cases**: May miss some liquidity at tick boundaries
- **Mitigation**:
  - Use Decimal.js for precision
  - Add tolerance buffer
  - Log discrepancies for debugging
