# 10. On-chain Guard for ActiveBin/Price Bounds

## Problem

Race condition between quote (t=0) and transaction landing (t=200-400ms):
- Pool state changes between quote and execution
- Slippage tolerance alone is often insufficient for arb
- Transaction burns compute and fees on bad price

## Solution

Add on-chain validation instruction before swap that:
1. Reads current lbPair state
2. Checks activeBinId is within expected range
3. Reverts with custom error if bounds violated
4. Fail-fast: saves fees on stale trades

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Transaction Structure                     │
├─────────────────────────────────────────────────────────────┤
│  Instruction 0: SetComputeUnitLimit                         │
│  Instruction 1: SetComputeUnitPrice                         │
│  Instruction 2: AssertPoolState (NEW - guard)               │
│  Instruction 3: Swap Hop 1                                   │
│  Instruction 4: Swap Hop 2                                   │
│  Instruction 5: (optional) AssertProfit                      │
└─────────────────────────────────────────────────────────────┘
```

## Implementation Details

### File: `programs/arb_router/src/lib.rs` (update)

Add new instruction to existing router:

```rust
// Add to RouterError enum
#[error_code]
pub enum RouterError {
    // ... existing errors ...

    #[msg("Active bin out of bounds")]
    ActiveBinOutOfBounds,
    #[msg("Price moved too much")]
    PriceMovedTooMuch,
    #[msg("Pool state changed")]
    PoolStateChanged,
}

// Add new instruction
pub fn assert_dlmm_state(
    ctx: Context<AssertDlmmState>,
    expected_active_bin: i32,
    max_bin_deviation: u16,
) -> Result<()> {
    let lb_pair_data = ctx.accounts.lb_pair.try_borrow_data()?;

    // Skip 8-byte discriminator
    if lb_pair_data.len() < 8 + 200 {
        return Err(RouterError::PoolStateChanged.into());
    }

    // Read activeId from lbPair (offset depends on Meteora struct layout)
    // activeId is typically at offset 8 + 64 + 64 + ... (check Meteora IDL)
    let active_bin_offset = 8 + 64 + 64 + 8; // Adjust based on actual layout
    let active_bin_bytes: [u8; 4] = lb_pair_data[active_bin_offset..active_bin_offset + 4]
        .try_into()
        .map_err(|_| RouterError::PoolStateChanged)?;
    let current_active_bin = i32::from_le_bytes(active_bin_bytes);

    // Check deviation
    let deviation = (current_active_bin - expected_active_bin).abs() as u16;
    require!(
        deviation <= max_bin_deviation,
        RouterError::ActiveBinOutOfBounds
    );

    Ok(())
}

#[derive(Accounts)]
pub struct AssertDlmmState<'info> {
    /// CHECK: Read-only access to lbPair account
    pub lb_pair: AccountInfo<'info>,
}
```

### Alternative: Standalone Assert Program

If you prefer a separate program (smaller, reusable):

```rust
// programs/pool_guard/src/lib.rs
use anchor_lang::prelude::*;

declare_id!("GuardXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX");

#[program]
pub mod pool_guard {
    use super::*;

    /// Assert DLMM activeBin is within bounds
    pub fn assert_dlmm_bin(
        ctx: Context<AssertDlmm>,
        expected_bin: i32,
        max_deviation: u16,
    ) -> Result<()> {
        let data = ctx.accounts.lb_pair.try_borrow_data()?;

        // Meteora lbPair layout: discriminator(8) + ... + activeId(4)
        // Actual offset: check Meteora IDL for exact position
        const ACTIVE_ID_OFFSET: usize = 8 + 200; // Placeholder - verify!

        require!(data.len() > ACTIVE_ID_OFFSET + 4, GuardError::InvalidAccount);

        let current_bin = i32::from_le_bytes(
            data[ACTIVE_ID_OFFSET..ACTIVE_ID_OFFSET + 4]
                .try_into()
                .unwrap()
        );

        let deviation = (current_bin - expected_bin).unsigned_abs() as u16;
        require!(deviation <= max_deviation, GuardError::BinOutOfBounds);

        Ok(())
    }

    /// Assert Orca Whirlpool sqrtPrice is within bounds
    pub fn assert_whirlpool_price(
        ctx: Context<AssertWhirlpool>,
        expected_sqrt_price: u128,
        max_deviation_bps: u16,
    ) -> Result<()> {
        let data = ctx.accounts.whirlpool.try_borrow_data()?;

        // Whirlpool layout: discriminator(8) + ... + sqrtPrice(16)
        const SQRT_PRICE_OFFSET: usize = 8 + 65; // Placeholder - verify!

        require!(data.len() > SQRT_PRICE_OFFSET + 16, GuardError::InvalidAccount);

        let current_sqrt_price = u128::from_le_bytes(
            data[SQRT_PRICE_OFFSET..SQRT_PRICE_OFFSET + 16]
                .try_into()
                .unwrap()
        );

        // Calculate deviation in BPS
        let diff = if current_sqrt_price > expected_sqrt_price {
            current_sqrt_price - expected_sqrt_price
        } else {
            expected_sqrt_price - current_sqrt_price
        };

        let deviation_bps = (diff * 10000 / expected_sqrt_price) as u16;
        require!(deviation_bps <= max_deviation_bps, GuardError::PriceOutOfBounds);

        Ok(())
    }
}

#[derive(Accounts)]
pub struct AssertDlmm<'info> {
    /// CHECK: Read-only
    pub lb_pair: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct AssertWhirlpool<'info> {
    /// CHECK: Read-only
    pub whirlpool: AccountInfo<'info>,
}

#[error_code]
pub enum GuardError {
    #[msg("Active bin out of bounds")]
    BinOutOfBounds,
    #[msg("Price out of bounds")]
    PriceOutOfBounds,
    #[msg("Invalid account data")]
    InvalidAccount,
}
```

### File: `src/execution/guardBuilder.ts` (new file)

```typescript
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import BN from 'bn.js';

const GUARD_PROGRAM_ID = new PublicKey('GuardXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX');

// Discriminators (calculate from anchor: sha256("global:assert_dlmm_bin")[0:8])
const ASSERT_DLMM_BIN_DISCRIMINATOR = Buffer.from([/* calculate */]);
const ASSERT_WHIRLPOOL_PRICE_DISCRIMINATOR = Buffer.from([/* calculate */]);

export interface DlmmGuardParams {
    lbPairKey: PublicKey;
    expectedActiveBin: number;
    maxBinDeviation: number; // e.g., 5 bins
}

export interface WhirlpoolGuardParams {
    whirlpoolKey: PublicKey;
    expectedSqrtPrice: BN;
    maxDeviationBps: number; // e.g., 50 = 0.5%
}

export function buildDlmmGuardInstruction(params: DlmmGuardParams): TransactionInstruction {
    const { lbPairKey, expectedActiveBin, maxBinDeviation } = params;

    const data = Buffer.alloc(8 + 4 + 2);
    ASSERT_DLMM_BIN_DISCRIMINATOR.copy(data, 0);
    data.writeInt32LE(expectedActiveBin, 8);
    data.writeUInt16LE(maxBinDeviation, 12);

    return new TransactionInstruction({
        programId: GUARD_PROGRAM_ID,
        keys: [
            { pubkey: lbPairKey, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildWhirlpoolGuardInstruction(params: WhirlpoolGuardParams): TransactionInstruction {
    const { whirlpoolKey, expectedSqrtPrice, maxDeviationBps } = params;

    const data = Buffer.alloc(8 + 16 + 2);
    ASSERT_WHIRLPOOL_PRICE_DISCRIMINATOR.copy(data, 0);
    expectedSqrtPrice.toArrayLike(Buffer, 'le', 16).copy(data, 8);
    data.writeUInt16LE(maxDeviationBps, 24);

    return new TransactionInstruction({
        programId: GUARD_PROGRAM_ID,
        keys: [
            { pubkey: whirlpoolKey, isSigner: false, isWritable: false },
        ],
        data,
    });
}
```

### File: `src/execution/transactionBuilder.ts` (update)

```typescript
import { buildDlmmGuardInstruction, buildWhirlpoolGuardInstruction } from './guardBuilder';

// In transaction building:
function buildArbTransaction(route: Route, quote: Quote): Transaction {
    const instructions: TransactionInstruction[] = [];

    // 1. Compute budget
    instructions.push(ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit }));
    instructions.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee }));

    // 2. Guard instructions (NEW)
    if (GUARD_ENABLED) {
        for (const hop of route.hops) {
            if (hop.poolType === 'dlmm') {
                instructions.push(buildDlmmGuardInstruction({
                    lbPairKey: new PublicKey(hop.poolId),
                    expectedActiveBin: hop.quotedActiveBin,
                    maxBinDeviation: DLMM_MAX_BIN_DEVIATION,
                }));
            } else if (hop.poolType === 'whirlpool') {
                instructions.push(buildWhirlpoolGuardInstruction({
                    whirlpoolKey: new PublicKey(hop.poolId),
                    expectedSqrtPrice: hop.quotedSqrtPrice,
                    maxDeviationBps: WHIRLPOOL_MAX_DEVIATION_BPS,
                }));
            }
        }
    }

    // 3. Swap instructions
    for (const hop of route.hops) {
        instructions.push(buildSwapInstruction(hop));
    }

    // 4. (optional) Profit assertion - already in router

    return new Transaction().add(...instructions);
}
```

## Configuration

Add to `.env`:

```bash
# On-chain guard settings
GUARD_ENABLED=true
GUARD_PROGRAM_ID=GuardXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX

# DLMM guard params
DLMM_MAX_BIN_DEVIATION=5           # Max bins activeBin can move
DLMM_GUARD_ENABLED=true

# Whirlpool guard params
WHIRLPOOL_MAX_DEVIATION_BPS=50     # 0.5% max price move
WHIRLPOOL_GUARD_ENABLED=true
```

## CU Cost Analysis

Guard instruction is very cheap:
- Read 1 account (no writes)
- Simple arithmetic comparison
- Estimated: 500-1000 CU per guard

For 2-hop route: +1000-2000 CU total overhead

## Error Handling

When guard fails, transaction reverts early:

```typescript
// In execution result handler
if (error.includes('BinOutOfBounds') || error.includes('PriceOutOfBounds')) {
    // Pool state changed - quote is stale
    // Don't retry, refresh quote first
    metrics.increment('guard_failed_stale_quote');
    return { success: false, reason: 'stale_quote' };
}
```

## Testing

1. Deploy guard program to devnet/localnet
2. Test with intentionally stale quotes
3. Verify guard catches bin movement
4. Measure CU overhead
5. Test edge cases (exact boundary, negative bins)

## Metrics

- `guard_passed_count` - Guards that passed
- `guard_failed_bin_count` - Failed due to bin movement
- `guard_failed_price_count` - Failed due to price movement
- `guard_cu_used` - Actual CU used by guard
- `guard_savings_estimate` - Fees saved by early revert
