# Optimization 07: Meteora DLMM Local Quoter

## Priority: MEDIUM
## Complexity: 2-3 days
## Expected Impact: 5-20x faster quotes for Meteora pools
## Status: Implemented (local DLMM quoter)

---

## Problem

Current Meteora implementation uses `@meteora-ag/dlmm` SDK which:

```typescript
// MeteoraAdapter.ts - current slow path
const dlmm = await DLMM.create(connection, new PublicKey(poolId));  // RPC call
await dlmm.refetchStates();                                         // RPC call
const binArrays = await dlmm.getBinArrayForSwap(swapForY, 8);       // RPC calls
const quote = dlmm.swapQuote(amountIn, swapForY, slippage, binArrays);
```

This makes **3+ RPC calls** per quote (~50-200ms).

With 171 Meteora pools in the system, this creates a bottleneck:
- Local quoters (Raydium, Orca): 2-5ms
- Meteora SDK: 50-200ms (10-100x slower)

---

## Goal

Implement a **pure local** Meteora DLMM quoter that:
1. Reads pool state from cached account snapshots (no RPC)
2. Reads bin arrays from cached account snapshots (no RPC)
3. Computes swap quote using bin math locally
4. Returns result in ~1-5ms (same as other local quoters)

---

## Technical Background

### DLMM Architecture

Meteora DLMM uses a **bin-based** liquidity model similar to Uniswap v3 ticks:

```
Price (bins):  [95] [96] [97] [98] [99] [100] [101] [102] [103]
Liquidity:     [ 0] [ 0] [5K] [10K][20K][ 50K][ 20K][ 10K][ 0 ]
                                    ↑
                               Active bin (current price)
```

Key concepts:
- **Bin**: A price range with liquidity. Bin ID maps to price: `price = (1 + binStep/10000)^binId`
- **BinStep**: Price increment between bins (e.g., 10 = 0.1% per bin)
- **Active Bin**: The bin containing current price
- **Bin Array**: On-chain account storing 70 bins each

### Account Structure

```
LbPair (Pool Account)
├── parameters (static config)
├── vParameters (variable state)
├── activeId: i32              ← current active bin
├── binStep: u16               ← price step (basis points)
├── tokenXMint: Pubkey
├── tokenYMint: Pubkey
├── reserveX: Pubkey           ← token X vault
├── reserveY: Pubkey           ← token Y vault
├── oracle: Pubkey
└── binArrayBitmap: [u64; 16]  ← bitmap of active bin arrays

BinArray (70 bins per account)
├── index: i64                 ← which range this covers
└── bins[70]:
    ├── amountX: u128
    ├── amountY: u128
    ├── liquiditySupply: u128
    ├── rewardPerTokenStored: [u128; 2]
    ├── feeAmountXPerTokenStored: u128
    └── feeAmountYPerTokenStored: u128
```

---

## Implementation Specification

Current implementation:
- `src/quote/meteoraDlmm.ts`
- Uses `@coral-xyz/anchor` IDL decoding (`BorshAccountsCoder`) for `lbPair`, `binArray`, and `binArrayBitmapExtension`.
- Pulls bin arrays + clock + mint/reserve snapshots from the account cache (dependency registry).

### File: `src/quote/meteoraDlmm.ts`

```typescript
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { PublicKey } from '@solana/web3.js';
import { AccountSnapshot } from '../types';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';

// ============================================================================
// Constants
// ============================================================================

const METEORA_DLMM_PROGRAM_ID = new PublicKey('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo');
const MAX_BIN_ARRAY_SIZE = 70;
const SCALE_OFFSET = 64;
const BASIS_POINT_MAX = 10000;

// ============================================================================
// Layouts (decode on-chain data)
// ============================================================================

interface LbPairState {
    activeId: number;           // i32
    binStep: number;            // u16
    tokenXMint: PublicKey;
    tokenYMint: PublicKey;
    reserveX: PublicKey;
    reserveY: PublicKey;
    protocolFee: {
        amountX: BN;
        amountY: BN;
    };
    baseFactor: number;         // u16 - base fee factor
    filterPeriod: number;       // u16
    decayPeriod: number;        // u16
    variableFeeControl: number; // u32
    maxVolatilityAccumulator: number; // u32
    // ... other fields for dynamic fee calculation
}

interface Bin {
    amountX: BN;      // u128 as BN
    amountY: BN;      // u128 as BN
    price: BN;        // Derived: (1 + binStep/10000)^binId
    id: number;       // Bin ID
}

interface BinArrayState {
    index: number;    // i64 - which 70-bin range
    bins: Bin[];      // 70 bins
}

// ============================================================================
// Decoding Functions
// ============================================================================

function decodeLbPair(data: Buffer): LbPairState | null {
    // LbPair layout offsets (from Meteora IDL)
    // Discriminator: 8 bytes
    // Parameters: variable
    // Key offsets to extract:
    // - activeId: offset ~200 (i32)
    // - binStep: offset ~196 (u16)
    // - tokenXMint: offset ~72 (Pubkey)
    // - tokenYMint: offset ~104 (Pubkey)
    // - reserveX: offset ~136 (Pubkey)
    // - reserveY: offset ~168 (Pubkey)

    if (data.length < 300) return null;

    try {
        // NOTE: Exact offsets need verification from Meteora IDL
        // These are approximate and should be validated
        const activeId = data.readInt32LE(200);
        const binStep = data.readUInt16LE(196);
        const tokenXMint = new PublicKey(data.slice(72, 104));
        const tokenYMint = new PublicKey(data.slice(104, 136));
        const reserveX = new PublicKey(data.slice(136, 168));
        const reserveY = new PublicKey(data.slice(168, 200));

        // Fee parameters for dynamic fee calculation
        const baseFactor = data.readUInt16LE(204);

        return {
            activeId,
            binStep,
            tokenXMint,
            tokenYMint,
            reserveX,
            reserveY,
            protocolFee: { amountX: new BN(0), amountY: new BN(0) },
            baseFactor,
            filterPeriod: 0,
            decayPeriod: 0,
            variableFeeControl: 0,
            maxVolatilityAccumulator: 0,
        };
    } catch {
        return null;
    }
}

function decodeBinArray(data: Buffer, binStep: number): BinArrayState | null {
    // BinArray layout:
    // Discriminator: 8 bytes
    // index: i64 (8 bytes)
    // bins: [Bin; 70]
    //   Each bin: amountX(16) + amountY(16) + liquiditySupply(16) + ... ≈ 88 bytes

    if (data.length < 8 + 8 + 70 * 88) return null;

    try {
        const index = Number(data.readBigInt64LE(8));
        const bins: Bin[] = [];

        let offset = 16; // After discriminator + index
        for (let i = 0; i < MAX_BIN_ARRAY_SIZE; i++) {
            const binId = index * MAX_BIN_ARRAY_SIZE + i;
            const amountX = new BN(data.slice(offset, offset + 16), 'le');
            const amountY = new BN(data.slice(offset + 16, offset + 32), 'le');

            bins.push({
                amountX,
                amountY,
                price: calculateBinPrice(binId, binStep),
                id: binId,
            });

            offset += 88; // Move to next bin
        }

        return { index, bins };
    } catch {
        return null;
    }
}

// ============================================================================
// Math Functions
// ============================================================================

/**
 * Calculate price for a given bin ID
 * price = (1 + binStep/10000)^binId
 */
function calculateBinPrice(binId: number, binStep: number): BN {
    const base = new Decimal(1).add(new Decimal(binStep).div(BASIS_POINT_MAX));
    const price = base.pow(binId);
    // Return as fixed-point with 64-bit precision
    return new BN(price.mul(new Decimal(2).pow(SCALE_OFFSET)).toFixed(0));
}

/**
 * Get amount out for a swap within a single bin
 */
function getAmountOutInBin(
    bin: Bin,
    amountIn: BN,
    swapForY: boolean,
): { amountOut: BN; amountInUsed: BN; crossBin: boolean } {
    if (swapForY) {
        // Swap X -> Y
        const amountYInBin = bin.amountY;
        if (amountYInBin.isZero()) {
            return { amountOut: new BN(0), amountInUsed: new BN(0), crossBin: true };
        }

        // Calculate how much X is needed to drain this bin
        // amountX = amountY * price
        const amountXToDrainBin = amountYInBin.mul(bin.price).shrn(SCALE_OFFSET);

        if (amountIn.gte(amountXToDrainBin)) {
            // We'll drain the entire bin
            return {
                amountOut: amountYInBin,
                amountInUsed: amountXToDrainBin,
                crossBin: true,
            };
        } else {
            // Partial fill within this bin
            const amountOut = amountIn.shln(SCALE_OFFSET).div(bin.price);
            return {
                amountOut,
                amountInUsed: amountIn,
                crossBin: false,
            };
        }
    } else {
        // Swap Y -> X
        const amountXInBin = bin.amountX;
        if (amountXInBin.isZero()) {
            return { amountOut: new BN(0), amountInUsed: new BN(0), crossBin: true };
        }

        const amountYToDrainBin = amountXInBin.shln(SCALE_OFFSET).div(bin.price);

        if (amountIn.gte(amountYToDrainBin)) {
            return {
                amountOut: amountXInBin,
                amountInUsed: amountYToDrainBin,
                crossBin: true,
            };
        } else {
            const amountOut = amountIn.mul(bin.price).shrn(SCALE_OFFSET);
            return {
                amountOut,
                amountInUsed: amountIn,
                crossBin: false,
            };
        }
    }
}

/**
 * Calculate fee for a given amount
 * Base fee = baseFactor * binStep (in basis points)
 */
function calculateFee(amount: BN, baseFactor: number, binStep: number): BN {
    const feeBps = baseFactor * binStep;
    return amount.mul(new BN(feeBps)).div(new BN(BASIS_POINT_MAX * 100));
}

/**
 * Main swap quote function
 */
function quoteSwap(args: {
    lbPair: LbPairState;
    binArrays: BinArrayState[];
    amountIn: BN;
    swapForY: boolean;
}): { amountOut: BN; fee: BN; endBinId: number } | null {
    const { lbPair, binArrays, amountIn, swapForY } = args;

    // Collect all bins sorted by ID
    const allBins = binArrays
        .flatMap(arr => arr.bins)
        .filter(bin => swapForY ? !bin.amountY.isZero() : !bin.amountX.isZero())
        .sort((a, b) => swapForY ? a.id - b.id : b.id - a.id);

    if (allBins.length === 0) return null;

    let remainingIn = amountIn;
    let totalOut = new BN(0);
    let totalFee = new BN(0);
    let endBinId = lbPair.activeId;

    // Start from active bin
    const startIndex = allBins.findIndex(bin =>
        swapForY ? bin.id >= lbPair.activeId : bin.id <= lbPair.activeId
    );

    if (startIndex === -1) return null;

    for (let i = startIndex; i < allBins.length && !remainingIn.isZero(); i++) {
        const bin = allBins[i];

        // Calculate fee on input
        const feeAmount = calculateFee(remainingIn, lbPair.baseFactor, lbPair.binStep);
        const amountInAfterFee = remainingIn.sub(feeAmount);

        const result = getAmountOutInBin(bin, amountInAfterFee, swapForY);

        totalOut = totalOut.add(result.amountOut);
        totalFee = totalFee.add(feeAmount);
        remainingIn = remainingIn.sub(result.amountInUsed).sub(feeAmount);
        endBinId = bin.id;

        if (!result.crossBin) break;
    }

    if (totalOut.isZero()) return null;

    return { amountOut: totalOut, fee: totalFee, endBinId };
}

// ============================================================================
// Bin Array Address Derivation
// ============================================================================

function deriveBinArrayAddress(lbPair: PublicKey, index: number): PublicKey {
    const [address] = PublicKey.findProgramAddressSync(
        [
            Buffer.from('bin_array'),
            lbPair.toBuffer(),
            Buffer.from(new BN(index).toArray('le', 8)),
        ],
        METEORA_DLMM_PROGRAM_ID,
    );
    return address;
}

function getBinArrayIndexFromBinId(binId: number): number {
    return Math.floor(binId / MAX_BIN_ARRAY_SIZE);
}

// ============================================================================
// Main Quoter Export
// ============================================================================

export function createMeteoraDlmmQuoter(): LocalQuoter {
    return {
        name: 'MeteoraDlmmLocal',

        supports: (adapterName: string, poolType: string): boolean => {
            if (adapterName !== 'Meteora') return false;
            const normalized = poolType.toLowerCase();
            return normalized === 'dlmm' || normalized === 'concentrated';
        },

        quote: (request: LocalQuoteRequest): LocalQuoteResult | null => {
            const {
                pool,
                poolAccount,
                inputMint,
                outputMint,
                amountIn,
                getAccountSnapshot,
                accountMaxAgeMs,
            } = request;

            if (!poolAccount?.data) return null;

            try {
                // 1. Decode LbPair state
                const lbPair = decodeLbPair(poolAccount.data);
                if (!lbPair) return null;

                // 2. Determine swap direction
                const tokenXMint = lbPair.tokenXMint.toBase58();
                const tokenYMint = lbPair.tokenYMint.toBase58();

                if (inputMint !== tokenXMint && inputMint !== tokenYMint) return null;
                if (outputMint !== tokenXMint && outputMint !== tokenYMint) return null;

                const swapForY = inputMint === tokenXMint;

                // 3. Determine which bin arrays to fetch
                // We need bins around the active bin (±3 arrays typically)
                const activeArrayIndex = getBinArrayIndexFromBinId(lbPair.activeId);
                const arrayIndicesToFetch = swapForY
                    ? [activeArrayIndex, activeArrayIndex + 1, activeArrayIndex + 2]
                    : [activeArrayIndex, activeArrayIndex - 1, activeArrayIndex - 2];

                // 4. Fetch bin arrays from cache
                const poolId = new PublicKey(pool.id);
                const binArrays: BinArrayState[] = [];

                for (const index of arrayIndicesToFetch) {
                    const binArrayAddress = deriveBinArrayAddress(poolId, index);
                    const snapshot = getAccountSnapshot(binArrayAddress.toBase58(), accountMaxAgeMs);
                    if (snapshot?.data) {
                        const decoded = decodeBinArray(snapshot.data, lbPair.binStep);
                        if (decoded) binArrays.push(decoded);
                    }
                }

                if (binArrays.length === 0) return null;

                // 5. Calculate swap quote
                const quoteResult = quoteSwap({
                    lbPair,
                    binArrays,
                    amountIn,
                    swapForY,
                });

                if (!quoteResult || quoteResult.amountOut.isZero()) return null;

                // 6. Calculate execution price
                const inputDecimals = swapForY ? pool.tokenA.decimals : pool.tokenB.decimals;
                const outputDecimals = swapForY ? pool.tokenB.decimals : pool.tokenA.decimals;

                const amountInDecimal = new Decimal(amountIn.toString())
                    .div(new Decimal(10).pow(inputDecimals));
                const amountOutDecimal = new Decimal(quoteResult.amountOut.toString())
                    .div(new Decimal(10).pow(outputDecimals));

                if (amountInDecimal.lte(0) || amountOutDecimal.lte(0)) return null;

                const rawPrice = amountOutDecimal.div(amountInDecimal);
                const executionPriceDecimal = swapForY ? rawPrice : new Decimal(1).div(rawPrice);
                const executionPrice = new BN(executionPriceDecimal.mul(1e9).toFixed(0));

                return {
                    expectedOut: quoteResult.amountOut,
                    executionPrice,
                    feeAmount: quoteResult.fee,
                };
            } catch {
                return null;
            }
        },
    };
}
```

---

## Integration

### 1. Add to quote engine (`src/quote/index.ts`)

```typescript
import { createMeteoraDlmmQuoter } from './meteoraDlmm';

export function createLocalQuoteEngine(): LocalQuoteEngine {
    const quoters: LocalQuoter[] = [
        createRaydiumCpmmQuoter(),
        createRaydiumClmmQuoter(),
        createRaydiumStandardQuoter(),
        createOrcaWhirlpoolQuoter(),
        createMeteoraDlmmQuoter(),  // ← Add this
    ];
    // ...
}
```

### 2. Ensure bin arrays are subscribed in LaserStream

Update `src/stream/accountDependencyRegistry.ts` to include bin array addresses:

```typescript
// When registering Meteora pool dependencies
function getMeteoraBinArrayAddresses(poolId: PublicKey, activeId: number): PublicKey[] {
    const activeIndex = Math.floor(activeId / 70);
    return [-2, -1, 0, 1, 2].map(offset =>
        deriveBinArrayAddress(poolId, activeIndex + offset)
    );
}
```

---

## Verification Checklist

### Data Layout Verification
- [ ] Verify LbPair offsets against Meteora IDL
- [ ] Verify BinArray offsets against Meteora IDL
- [ ] Test decoding with real on-chain data

### Math Verification
- [ ] Compare local quote vs SDK quote for 10+ pools
- [ ] Test edge cases: empty bins, boundary crossings
- [ ] Verify fee calculation matches SDK

### Integration Testing
- [ ] A/B test local vs SDK (`LOCAL_QUOTE_AB_ENABLED=true`)
- [ ] Monitor `abAvgBps` deviation (should be <10 bps)
- [ ] Check `localQuotes` count in cycle summary

---

## Layout Reference

To get exact offsets, decode the Meteora IDL:

```bash
# Fetch IDL from chain
solana account -o meteora_idl.json LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo

# Or from Anchor
anchor idl fetch LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo
```

Key structs to verify:
- `LbPair` - main pool account
- `BinArray` - bins storage (70 bins each)
- `Bin` - individual bin data

---

## Expected Results

| Metric | Before | After |
|--------|--------|-------|
| Quote time | 50-200ms | 1-5ms |
| RPC calls | 3+ | 0 |
| Coverage | SDK fallback | Native |

---

## Risks & Mitigations

1. **Layout changes**: Meteora may update account layouts
   - Mitigation: Version check, fallback to SDK

2. **Complex fee calculation**: DLMM has variable fees
   - Mitigation: Use base fee initially, add dynamic fee later

3. **Bin array caching**: Need all relevant bin arrays subscribed
   - Mitigation: Subscribe to ±3 arrays around active bin

---

## Dependencies

- `@solana/web3.js` - PublicKey, Buffer operations
- `bn.js` - Big number math
- `decimal.js` - Precision decimal math
- Account snapshot cache (already exists)
