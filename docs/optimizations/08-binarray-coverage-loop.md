# 08. BinArray Coverage Loop for Meteora DLMM

## Problem

Current DLMM quoter uses whatever binArrays are in `dependencyAccounts`, but:
- May not have all required binArrays for the swap path
- Quote will be inaccurate (underestimate price impact, overestimate outAmount)
- No detection of incomplete coverage

## Solution

Implement iterative coverage loop that:
1. Starts with initial binArray set around activeBin
2. Detects missing binArrays during quote simulation
3. Fetches missing binArrays on-demand
4. Marks quote as incomplete if coverage cannot be satisfied

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Quote Request                            │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  1. Get initial binArrays (N around activeBin)              │
│     - Use dependencyAccounts if available                   │
│     - Or fetch via getBinArraysForSwap(direction, N)        │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│  2. Attempt local quote simulation                          │
│     - Track currentBinId at each step                       │
│     - Detect when binArrayIndex not in cache                │
└─────────────────────────────────────────────────────────────┘
                              │
                    ┌─────────┴─────────┐
                    │                   │
              Success              Missing binArray
                    │                   │
                    ▼                   ▼
┌──────────────────────┐    ┌─────────────────────────────────┐
│  Return quote        │    │  3. Fetch missing binArray      │
│  coverage: complete  │    │     - Derive PDA from binIndex  │
│                      │    │     - Add to cache              │
└──────────────────────┘    │     - Retry (max 3 iterations)  │
                            └─────────────────────────────────┘
                                          │
                                          ▼
                            ┌─────────────────────────────────┐
                            │  4. If max iterations reached   │
                            │     Return quote with           │
                            │     coverage: incomplete        │
                            └─────────────────────────────────┘
```

## Implementation Details

### File: `src/quote/meteoraDlmm.ts`

#### 1. Add constants and types

```typescript
const BINS_PER_ARRAY = 70; // Meteora uses 70 bins per binArray
const MAX_COVERAGE_ITERATIONS = 3;
const DEFAULT_INITIAL_BIN_ARRAYS = 5; // Start with 5 binArrays around active

interface BinArrayCache {
    binArrays: Map<number, BinArrayAccount>; // binArrayIndex -> account
    bitmapExtension: BinArrayBitmapExtensionAccount | null;
}

interface CoverageResult {
    complete: boolean;
    missingBinArrayIndex?: number;
    binArraysUsed: number;
}

// Extend LocalQuoteResult
interface LocalQuoteResultWithCoverage extends LocalQuoteResult {
    coverageComplete: boolean;
    binArraysUsed: number;
}
```

#### 2. Add binArrayIndex calculation

```typescript
function getBinArrayIndex(binId: number): number {
    // Meteora binArrayIndex calculation
    // binId can be negative, so use floor division
    return Math.floor(binId / BINS_PER_ARRAY);
}

function deriveBinArrayPda(
    lbPairKey: PublicKey,
    binArrayIndex: number,
    programId: PublicKey
): PublicKey {
    const [pda] = PublicKey.findProgramAddressSync(
        [
            Buffer.from('bin_array'),
            lbPairKey.toBuffer(),
            new BN(binArrayIndex).toArrayLike(Buffer, 'le', 8),
        ],
        programId
    );
    return pda;
}
```

#### 3. Add coverage-aware quote function

```typescript
async function quoteWithCoverage(
    request: LocalQuoteRequest,
    binArrayCache: BinArrayCache,
    iteration: number = 0
): Promise<LocalQuoteResultWithCoverage | null> {
    const { pool, amountIn, inputMint, outputMint } = request;

    // ... existing lbPair decoding ...

    const activeBinId = lbPair.activeId;
    const swapForY = inputMint === tokenXMintKey;

    // Determine which binArrays we might need based on swap direction
    const direction = swapForY ? 1 : -1; // +1 = increasing binId, -1 = decreasing

    // Simulate swap and detect missing binArrays
    const coverageResult = simulateSwapCoverage(
        amountIn,
        activeBinId,
        direction,
        binArrayCache,
        lbPair
    );

    if (!coverageResult.complete && coverageResult.missingBinArrayIndex !== undefined) {
        if (iteration >= MAX_COVERAGE_ITERATIONS) {
            // Return incomplete quote
            const partialQuote = await computePartialQuote(request, binArrayCache);
            if (!partialQuote) return null;
            return {
                ...partialQuote,
                coverageComplete: false,
                binArraysUsed: binArrayCache.binArrays.size,
            };
        }

        // Fetch missing binArray
        const missingPda = deriveBinArrayPda(
            new PublicKey(pool.id),
            coverageResult.missingBinArrayIndex,
            new PublicKey(pool.programId)
        );

        const snapshot = await fetchAccountSnapshot(missingPda.toBase58());
        if (snapshot?.data) {
            const binArray = decodeAccount<any>('binArray', snapshot);
            if (binArray) {
                binArrayCache.binArrays.set(coverageResult.missingBinArrayIndex, {
                    publicKey: missingPda,
                    account: binArray,
                } as BinArrayAccount);
            }
        }

        // Retry with expanded coverage
        return quoteWithCoverage(request, binArrayCache, iteration + 1);
    }

    // Coverage complete - compute final quote
    const quote = await computeFinalQuote(request, binArrayCache);
    if (!quote) return null;

    return {
        ...quote,
        coverageComplete: true,
        binArraysUsed: coverageResult.binArraysUsed,
    };
}
```

#### 4. Add swap coverage simulation

```typescript
function simulateSwapCoverage(
    amountIn: BN,
    activeBinId: number,
    direction: number, // +1 or -1
    cache: BinArrayCache,
    lbPair: any
): CoverageResult {
    let currentBinId = activeBinId;
    let remainingAmount = amountIn.clone();
    let binArraysUsed = 0;
    const touchedArrays = new Set<number>();

    // Simulate bin traversal
    while (remainingAmount.gt(new BN(0))) {
        const binArrayIndex = getBinArrayIndex(currentBinId);

        if (!cache.binArrays.has(binArrayIndex)) {
            return {
                complete: false,
                missingBinArrayIndex: binArrayIndex,
                binArraysUsed: touchedArrays.size,
            };
        }

        touchedArrays.add(binArrayIndex);
        const binArray = cache.binArrays.get(binArrayIndex)!;

        // Get liquidity in current bin
        const binLiquidity = getBinLiquidity(binArray, currentBinId, direction > 0);

        if (binLiquidity.isZero()) {
            // Move to next bin
            currentBinId += direction;

            // Check bounds
            if (currentBinId < lbPair.parameters.minBinId ||
                currentBinId > lbPair.parameters.maxBinId) {
                // Reached pool bounds - quote with available liquidity
                break;
            }
            continue;
        }

        // Consume liquidity from this bin
        const consumed = BN.min(remainingAmount, binLiquidity);
        remainingAmount = remainingAmount.sub(consumed);

        if (remainingAmount.gt(new BN(0))) {
            currentBinId += direction;
        }
    }

    return {
        complete: true,
        binArraysUsed: touchedArrays.size,
    };
}

function getBinLiquidity(
    binArray: BinArrayAccount,
    binId: number,
    isTokenX: boolean
): BN {
    const localBinIndex = binId % BINS_PER_ARRAY;
    if (localBinIndex < 0 || localBinIndex >= binArray.account.bins.length) {
        return new BN(0);
    }

    const bin = binArray.account.bins[localBinIndex];
    return isTokenX ? new BN(bin.amountX) : new BN(bin.amountY);
}
```

#### 5. Update main quote function

```typescript
export function createMeteoraDlmmQuoter(): LocalQuoter {
    return {
        name: 'MeteoraDlmmLocal',
        supports: (adapterName: string, poolType: string): boolean => {
            return adapterName === 'Meteora' && isDlmmPoolType(poolType);
        },
        quote: async (request: LocalQuoteRequest): Promise<LocalQuoteResult | null> => {
            // Build initial binArray cache from dependencyAccounts
            const binArrayCache = buildInitialCache(request);

            // Check if we have minimum coverage
            if (binArrayCache.binArrays.size === 0) {
                // No binArrays available - cannot quote locally
                return null;
            }

            // Quote with coverage detection
            const result = await quoteWithCoverage(request, binArrayCache);

            if (!result) return null;

            // Log coverage status for monitoring
            if (!result.coverageComplete) {
                console.warn(
                    `[MeteoraDlmmLocal] Incomplete coverage for ${request.pool.id}: ` +
                    `${result.binArraysUsed} binArrays, quote may be inaccurate`
                );
            }

            return result;
        },
    };
}

function buildInitialCache(request: LocalQuoteRequest): BinArrayCache {
    const cache: BinArrayCache = {
        binArrays: new Map(),
        bitmapExtension: null,
    };

    const poolKey = new PublicKey(request.pool.id);

    if (request.dependencyAccounts?.length) {
        for (const accountKey of request.dependencyAccounts) {
            const snapshot = request.getAccountSnapshot(accountKey, request.accountMaxAgeMs);
            if (!snapshot?.data) continue;

            const binArray = decodeAccount<any>('binArray', snapshot);
            if (binArray && binArray.lbPair?.equals(poolKey)) {
                const binArrayIndex = binArray.index; // Meteora stores index in account
                cache.binArrays.set(binArrayIndex, {
                    publicKey: new PublicKey(accountKey),
                    account: binArray,
                } as BinArrayAccount);
                continue;
            }

            const bitmap = decodeAccount<any>('binArrayBitmapExtension', snapshot);
            if (bitmap && bitmap.lbPair?.equals(poolKey)) {
                cache.bitmapExtension = {
                    publicKey: new PublicKey(accountKey),
                    account: bitmap,
                } as BinArrayBitmapExtensionAccount;
            }
        }
    }

    return cache;
}
```

### File: `src/quote/types.ts`

Add coverage flag to result type:

```typescript
export interface LocalQuoteResult {
    expectedOut: BN;
    executionPrice: BN;
    feeAmount: BN;
    coverageComplete?: boolean; // New field
    binArraysUsed?: number;     // New field
}
```

### File: `src/scanner/scanner.ts` (or wherever quotes are evaluated)

Update to handle incomplete coverage:

```typescript
// When evaluating quotes
if (localQuote && !localQuote.coverageComplete) {
    // Option 1: Fall back to SDK
    // Option 2: Add safety margin to profit calculation
    // Option 3: Skip this route

    // Recommended: Add warning margin
    const safetyMarginBps = 50; // 0.5% additional margin for incomplete coverage
    adjustedProfit = profit - (profit * safetyMarginBps / 10000);
}
```

## Configuration

Add to `.env`:

```bash
# BinArray coverage settings
DLMM_INITIAL_BIN_ARRAYS=5           # Starting binArrays around activeBin
DLMM_MAX_COVERAGE_ITERATIONS=3      # Max fetch attempts for missing binArrays
DLMM_INCOMPLETE_QUOTE_MARGIN_BPS=50 # Safety margin for incomplete quotes
```

## Testing

1. Test with small swaps (should need 1-2 binArrays)
2. Test with large swaps relative to liquidity (should need more binArrays)
3. Test with sparse liquidity pools (gaps between active bins)
4. Verify quote accuracy vs SDK quote
5. Monitor `coverageComplete` rate in production

## Metrics to Track

- `dlmm_quote_coverage_complete_rate` - % of quotes with complete coverage
- `dlmm_quote_iterations_avg` - Average iterations needed
- `dlmm_quote_binarrays_used_avg` - Average binArrays per quote
- `dlmm_quote_incomplete_count` - Quotes marked incomplete
