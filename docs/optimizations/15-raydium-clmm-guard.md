# 15. On-chain Guard for Raydium CLMM sqrtPriceX64

## Problem

Same race condition - Raydium CLMM price moves between quote and execution.
Uses `sqrtPriceX64` (u128) similar to Whirlpool but different account layout.

## Solution

Add `assert_raydium_clmm_state` instruction that:
1. Reads Raydium CLMM PoolState account
2. Checks current `sqrtPriceX64` is within expected bounds
3. Reverts if price moved too much

## Raydium CLMM PoolState Layout

From Raydium CLMM IDL, the `PoolState` account structure:

```
Offset  Size  Field
0       8     discriminator
8       1     bump[0]
9       32    ammConfig
41      32    owner
73      32    tokenMint0
105     32    tokenMint1
137     32    tokenVault0
169     32    tokenVault1
201     32    observationKey
233     1     mintDecimals0
234     1     mintDecimals1
235     2     tickSpacing
237     16    liquidity (u128)
253     16    sqrtPriceX64 (u128)  <-- TARGET FIELD
269     4     tickCurrent (i32)
273     ...   (more fields)
```

**Key offset: sqrtPriceX64 at byte 253** (8 discriminator + 245 bytes)

Note: Verify this offset against actual Raydium CLMM IDL version you're using.

## Implementation Details

### File: `programs/arb_router/src/lib.rs`

#### 1. Add constant

```rust
// Raydium CLMM PoolState layout: sqrtPriceX64 offset
// 8 discriminator + 1 bump + 32*6 pubkeys + 2 decimals + 2 tickSpacing + 16 liquidity = 253
const RAYDIUM_CLMM_SQRT_PRICE_OFFSET: usize = 253;
```

#### 2. Add instruction

```rust
pub fn assert_raydium_clmm_state(
    ctx: Context<AssertRaydiumClmmState>,
    expected_sqrt_price: u128,
    max_deviation_bps: u16,
) -> Result<()> {
    let data = ctx
        .accounts
        .pool_state
        .try_borrow_data()
        .map_err(|_| RouterError::PoolStateChanged)?;

    require!(
        data.len() >= RAYDIUM_CLMM_SQRT_PRICE_OFFSET + 16,
        RouterError::PoolStateChanged
    );

    let price_bytes: [u8; 16] = data[RAYDIUM_CLMM_SQRT_PRICE_OFFSET..RAYDIUM_CLMM_SQRT_PRICE_OFFSET + 16]
        .try_into()
        .map_err(|_| RouterError::PoolStateChanged)?;
    let current_sqrt_price = u128::from_le_bytes(price_bytes);

    // Calculate deviation in BPS
    let diff = if current_sqrt_price > expected_sqrt_price {
        current_sqrt_price - expected_sqrt_price
    } else {
        expected_sqrt_price - current_sqrt_price
    };

    require!(expected_sqrt_price > 0, RouterError::InvalidAmount);

    let deviation_bps = diff
        .checked_mul(10000)
        .and_then(|v| v.checked_div(expected_sqrt_price))
        .unwrap_or(u128::MAX);

    require!(
        deviation_bps <= max_deviation_bps as u128,
        RouterError::PriceMovedTooMuch
    );

    Ok(())
}

#[derive(Accounts)]
pub struct AssertRaydiumClmmState<'info> {
    /// CHECK: Read-only access to Raydium CLMM PoolState account
    pub pool_state: AccountInfo<'info>,
}
```

### File: `src/execution/arbRouter.ts`

#### Add builder function

```typescript
const ASSERT_RAYDIUM_CLMM_STATE_DISCRIMINATOR = discriminator('assert_raydium_clmm_state');

export function buildRouterAssertRaydiumClmmStateInstruction(args: {
    poolState: PublicKey;
    expectedSqrtPrice: BN;
    maxDeviationBps: number;
}): TransactionInstruction {
    const data = Buffer.alloc(8 + 16 + 2);
    ASSERT_RAYDIUM_CLMM_STATE_DISCRIMINATOR.copy(data, 0);

    // Write u128 sqrtPriceX64 as little-endian
    const priceBuf = args.expectedSqrtPrice.toArrayLike(Buffer, 'le', 16);
    priceBuf.copy(data, 8);

    // Write u16 max deviation
    data.writeUInt16LE(args.maxDeviationBps, 24);

    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.poolState, isSigner: false, isWritable: false },
        ],
        data,
    });
}
```

### File: `src/execution/executor.ts`

#### Update guard logic

```typescript
import {
    buildRouterAssertDlmmStateInstruction,
    buildRouterAssertWhirlpoolStateInstruction,
    buildRouterAssertRaydiumClmmStateInstruction,
} from './arbRouter';

const RAYDIUM_CLMM_GUARD_ENABLED = parseBoolEnv(process.env.RAYDIUM_CLMM_GUARD_ENABLED, true);
const RAYDIUM_CLMM_MAX_DEVIATION_BPS = parseNumberEnv(process.env.RAYDIUM_CLMM_MAX_DEVIATION_BPS, 50);

// In guard building section:
if (GUARD_ENABLED && args.swapResults?.length === args.hopPools.length) {
    args.hopPools.forEach((pool, index) => {
        const poolType = (pool.type || '').toString().toLowerCase();
        const swap = args.swapResults?.[index];

        // DLMM Guard
        if (DLMM_GUARD_ENABLED && poolType === 'dlmm') {
            const expectedActiveBin = swap?.activeBinId;
            if (Number.isFinite(expectedActiveBin)) {
                guardInstructions.push(buildRouterAssertDlmmStateInstruction({
                    lbPair: new PublicKey(pool.id),
                    expectedActiveBin: Math.trunc(expectedActiveBin as number),
                    maxBinDeviation: DLMM_MAX_BIN_DEVIATION,
                }));
            }
        }

        // Whirlpool Guard
        if (WHIRLPOOL_GUARD_ENABLED && poolType === 'whirlpool') {
            const expectedSqrtPrice = swap?.sqrtPrice;
            if (expectedSqrtPrice && BN.isBN(expectedSqrtPrice)) {
                guardInstructions.push(buildRouterAssertWhirlpoolStateInstruction({
                    whirlpool: new PublicKey(pool.id),
                    expectedSqrtPrice,
                    maxDeviationBps: WHIRLPOOL_MAX_DEVIATION_BPS,
                }));
            }
        }

        // Raydium CLMM Guard
        if (RAYDIUM_CLMM_GUARD_ENABLED && poolType === 'concentrated') {
            const expectedSqrtPrice = swap?.sqrtPriceX64;
            if (expectedSqrtPrice && BN.isBN(expectedSqrtPrice)) {
                guardInstructions.push(buildRouterAssertRaydiumClmmStateInstruction({
                    poolState: new PublicKey(pool.id),
                    expectedSqrtPrice,
                    maxDeviationBps: RAYDIUM_CLMM_MAX_DEVIATION_BPS,
                }));
            }
        }
    });
}
```

### File: `src/quote/raydiumClmm.ts`

#### Export sqrtPriceX64 from quote

```typescript
// In quote result, include sqrtPriceX64:
return {
    expectedOut: ...,
    executionPrice: ...,
    feeAmount: ...,
    sqrtPriceX64: poolState.sqrtPriceX64, // Add this
    ticksCrossed: ...,
    tickArraysTouched: ...,
};
```

### File: `src/types.ts`

#### Update SimulateSwapResult

```typescript
export interface SimulateSwapResult {
    // ... existing fields ...
    activeBinId?: number;      // For DLMM guard
    sqrtPrice?: BN;            // For Whirlpool guard
    sqrtPriceX64?: BN;         // For Raydium CLMM guard
}
```

## Configuration

Add to `.env`:

```bash
# Raydium CLMM guard settings
RAYDIUM_CLMM_GUARD_ENABLED=true
RAYDIUM_CLMM_MAX_DEVIATION_BPS=50    # 0.5% max price movement
```

## Offset Verification

**IMPORTANT**: The offset 253 is based on IDL analysis. To verify:

```typescript
import { AmmV3 } from '@raydium-io/raydium-sdk-v2';

// Check actual offset in your SDK version
console.log('PoolState layout:', AmmV3.POOL_STATE_LAYOUT);
```

Or decode a real PoolState account and check field positions.

## CU Cost

- Read 1 account (no writes)
- u128 math operations
- Estimated: 800-1200 CU per guard

## Combined Guard Example

With all 3 guards enabled, a 2-hop route (Whirlpool → DLMM) would have:

```
Instruction 0: SetComputeUnitLimit
Instruction 1: SetComputeUnitPrice
Instruction 2: AssertWhirlpoolState (guard hop 1)
Instruction 3: AssertDlmmState (guard hop 2)
Instruction 4: ExecuteRoute (swaps)
```

Total guard overhead: ~1500-2400 CU for 2 guards.

## Testing

1. Deploy updated router
2. Test each guard type separately
3. Test combined guards on multi-hop routes
4. Verify correct pool type detection
5. Test with intentionally stale prices
