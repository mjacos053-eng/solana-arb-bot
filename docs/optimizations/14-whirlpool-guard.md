# 14. On-chain Guard for Orca Whirlpool sqrtPrice

## Problem

Same race condition as DLMM - price moves between quote and execution.
Whirlpool uses `sqrtPrice` (u128) instead of `activeBin` (i32).

## Solution

Add `assert_whirlpool_state` instruction that:
1. Reads Whirlpool account
2. Checks current `sqrtPrice` is within expected bounds (BPS deviation)
3. Reverts if price moved too much

## Whirlpool Account Layout

From Orca Whirlpool IDL, the `Whirlpool` account structure:

```
Offset  Size  Field
0       8     discriminator
8       1     whirlpoolBump[0]
9       1     tickSpacing
10      2     tickSpacingSeed[0..2]
12      2     feeRate
14      2     protocolFeeRate
16      16    liquidity (u128)
32      16    sqrtPrice (u128)  <-- TARGET FIELD
48      4     tickCurrentIndex (i32)
52      8     protocolFeeOwedA
60      8     protocolFeeOwedB
68      32    tokenMintA
100     32    tokenMintB
132     32    tokenVaultA
164     32    tokenVaultB
196     32    feeGrowthGlobalA
228     32    feeGrowthGlobalB
260     8     rewardLastUpdatedTimestamp
268     3×128 rewardInfos
...
```

**Key offset: sqrtPrice at byte 32** (after 8-byte discriminator + 24 bytes)

## Implementation Details

### File: `programs/arb_router/src/lib.rs`

#### 1. Add constant

```rust
// Whirlpool layout: sqrtPrice offset = 8 discriminator + 24 bytes = 32
const WHIRLPOOL_SQRT_PRICE_OFFSET: usize = 32;
```

#### 2. Add instruction

```rust
pub fn assert_whirlpool_state(
    ctx: Context<AssertWhirlpoolState>,
    expected_sqrt_price: u128,
    max_deviation_bps: u16,
) -> Result<()> {
    let data = ctx
        .accounts
        .whirlpool
        .try_borrow_data()
        .map_err(|_| RouterError::PoolStateChanged)?;

    require!(
        data.len() >= WHIRLPOOL_SQRT_PRICE_OFFSET + 16,
        RouterError::PoolStateChanged
    );

    let price_bytes: [u8; 16] = data[WHIRLPOOL_SQRT_PRICE_OFFSET..WHIRLPOOL_SQRT_PRICE_OFFSET + 16]
        .try_into()
        .map_err(|_| RouterError::PoolStateChanged)?;
    let current_sqrt_price = u128::from_le_bytes(price_bytes);

    // Calculate deviation in BPS
    // deviation_bps = |current - expected| * 10000 / expected
    let diff = if current_sqrt_price > expected_sqrt_price {
        current_sqrt_price - expected_sqrt_price
    } else {
        expected_sqrt_price - current_sqrt_price
    };

    // Avoid division by zero
    require!(expected_sqrt_price > 0, RouterError::InvalidAmount);

    // Use u128 math to avoid overflow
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
pub struct AssertWhirlpoolState<'info> {
    /// CHECK: Read-only access to Whirlpool account
    pub whirlpool: AccountInfo<'info>,
}
```

#### 3. Add error code (if not exists)

```rust
#[error_code]
pub enum RouterError {
    // ... existing errors ...

    #[msg("Price moved too much")]
    PriceMovedTooMuch,
}
```

### File: `src/execution/arbRouter.ts`

#### Add builder function

```typescript
const ASSERT_WHIRLPOOL_STATE_DISCRIMINATOR = discriminator('assert_whirlpool_state');

export function buildRouterAssertWhirlpoolStateInstruction(args: {
    whirlpool: PublicKey;
    expectedSqrtPrice: BN;
    maxDeviationBps: number;
}): TransactionInstruction {
    const data = Buffer.alloc(8 + 16 + 2);
    ASSERT_WHIRLPOOL_STATE_DISCRIMINATOR.copy(data, 0);

    // Write u128 sqrtPrice as little-endian
    const priceBuf = args.expectedSqrtPrice.toArrayLike(Buffer, 'le', 16);
    priceBuf.copy(data, 8);

    // Write u16 max deviation
    data.writeUInt16LE(args.maxDeviationBps, 24);

    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.whirlpool, isSigner: false, isWritable: false },
        ],
        data,
    });
}
```

### File: `src/execution/executor.ts`

#### Update guard logic

```typescript
import { buildRouterAssertWhirlpoolStateInstruction } from './arbRouter';

const WHIRLPOOL_GUARD_ENABLED = parseBoolEnv(process.env.WHIRLPOOL_GUARD_ENABLED, true);
const WHIRLPOOL_MAX_DEVIATION_BPS = parseNumberEnv(process.env.WHIRLPOOL_MAX_DEVIATION_BPS, 50);

// In guard building section:
if (GUARD_ENABLED && WHIRLPOOL_GUARD_ENABLED && args.swapResults?.length === args.hopPools.length) {
    args.hopPools.forEach((pool, index) => {
        const poolType = (pool.type || '').toString().toLowerCase();
        if (poolType !== 'whirlpool') return;

        const swap = args.swapResults?.[index];
        const expectedSqrtPrice = swap?.sqrtPrice;
        if (!expectedSqrtPrice || !BN.isBN(expectedSqrtPrice)) return;

        guardInstructions.push(buildRouterAssertWhirlpoolStateInstruction({
            whirlpool: new PublicKey(pool.id),
            expectedSqrtPrice,
            maxDeviationBps: WHIRLPOOL_MAX_DEVIATION_BPS,
        }));
    });
}
```

### File: `src/quote/orcaWhirlpool.ts`

#### Export sqrtPrice from quote

```typescript
// In quote result, include sqrtPrice:
return {
    expectedOut: ...,
    executionPrice: ...,
    feeAmount: ...,
    sqrtPrice: whirlpoolData.sqrtPrice, // Add this
    ticksCrossed: ...,
    tickArraysTouched: ...,
};
```

### File: `src/types.ts`

#### Update SimulateSwapResult

```typescript
export interface SimulateSwapResult {
    // ... existing fields ...
    sqrtPrice?: BN;  // For Whirlpool guard
}
```

## Configuration

Add to `.env`:

```bash
# Whirlpool guard settings
WHIRLPOOL_GUARD_ENABLED=true
WHIRLPOOL_MAX_DEVIATION_BPS=50    # 0.5% max price movement
```

## CU Cost

- Read 1 account (no writes)
- u128 math operations
- Estimated: 800-1200 CU per guard

## Testing

1. Deploy updated router to devnet
2. Test with intentionally stale sqrtPrice
3. Verify guard catches price movement
4. Test edge cases (very small/large prices)
