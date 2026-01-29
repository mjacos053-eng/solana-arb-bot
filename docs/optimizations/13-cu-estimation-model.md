# 13. Compute Unit Estimation Model

## Problem

Current approach: Simulate with 1.4M CU limit, apply 1.15x buffer

Issues:
- DLMM CU varies significantly based on bins traversed
- Overstated CU limit = overpaying priority fee (fee = CU price × CU limit)
- Fixed buffer doesn't account for variance
- No learning from historical data

## Solution

Model CU from swap characteristics:
```
cu_est = base + a * bins_crossed + b * binarrays_touched + c * token2022_overhead
```

Key improvements:
1. Estimate CU during local quote (know bins_crossed)
2. Adaptive buffer based on variance
3. Learn coefficients from simulation history
4. Separate models per DEX type

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    CU Estimation Flow                        │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ During Local Quote:                                  │    │
│  │   - Track bins_crossed                              │    │
│  │   - Track binarrays_touched                         │    │
│  │   - Check Token-2022 extensions                     │    │
│  └─────────────────────────────────────────────────────┘    │
│                          │                                   │
│                          ▼                                   │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Apply Model:                                         │    │
│  │   cu_est = base + a*bins + b*arrays + c*t22         │    │
│  └─────────────────────────────────────────────────────┘    │
│                          │                                   │
│                          ▼                                   │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Apply Adaptive Buffer:                               │    │
│  │   - Low variance: 1.10x                             │    │
│  │   - High variance: 1.25x                            │    │
│  └─────────────────────────────────────────────────────┘    │
│                          │                                   │
│                          ▼                                   │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ After Execution:                                     │    │
│  │   - Record actual CU used                           │    │
│  │   - Update model coefficients                       │    │
│  └─────────────────────────────────────────────────────┘    │
│                                                              │
└─────────────────────────────────────────────────────────────┘
```

## Implementation Details

### File: `src/execution/cuEstimator.ts` (new file)

```typescript
import BN from 'bn.js';

export interface SwapCharacteristics {
    dexType: 'dlmm' | 'whirlpool' | 'raydium_clmm' | 'raydium_cpmm' | 'raydium_amm';
    binsCrossed: number;        // For DLMM/CLMM
    binArraysTouched: number;   // For DLMM
    tickArraysTouched: number;  // For Whirlpool/CLMM
    hasToken2022: boolean;
    hasTransferHook: boolean;
}

export interface CuModelCoefficients {
    base: number;
    perBin: number;
    perBinArray: number;
    perTickArray: number;
    token2022Overhead: number;
    transferHookOverhead: number;
}

// Default coefficients (calibrate from your data)
const DEFAULT_COEFFICIENTS: Record<string, CuModelCoefficients> = {
    dlmm: {
        base: 80000,
        perBin: 3000,
        perBinArray: 15000,
        perTickArray: 0,
        token2022Overhead: 20000,
        transferHookOverhead: 50000,
    },
    whirlpool: {
        base: 70000,
        perBin: 2500,
        perBinArray: 0,
        perTickArray: 12000,
        token2022Overhead: 20000,
        transferHookOverhead: 50000,
    },
    raydium_clmm: {
        base: 75000,
        perBin: 2500,
        perBinArray: 0,
        perTickArray: 12000,
        token2022Overhead: 20000,
        transferHookOverhead: 50000,
    },
    raydium_cpmm: {
        base: 60000,
        perBin: 0,
        perBinArray: 0,
        perTickArray: 0,
        token2022Overhead: 20000,
        transferHookOverhead: 50000,
    },
    raydium_amm: {
        base: 55000,
        perBin: 0,
        perBinArray: 0,
        perTickArray: 0,
        token2022Overhead: 0, // AMM v4 doesn't support Token-2022
        transferHookOverhead: 0,
    },
};

// Buffer multipliers based on variance
const BUFFER_LOW_VARIANCE = 1.10;
const BUFFER_MEDIUM_VARIANCE = 1.15;
const BUFFER_HIGH_VARIANCE = 1.25;

// Variance thresholds (% deviation from estimate)
const LOW_VARIANCE_THRESHOLD = 0.10;  // ≤10%
const HIGH_VARIANCE_THRESHOLD = 0.25; // >25%

export class CuEstimator {
    private coefficients: Map<string, CuModelCoefficients>;
    private history: Map<string, { estimated: number; actual: number }[]>;
    private readonly maxHistorySize = 100;

    constructor() {
        this.coefficients = new Map(Object.entries(DEFAULT_COEFFICIENTS));
        this.history = new Map();
    }

    /**
     * Estimate CU for a single swap
     */
    estimateSwapCU(characteristics: SwapCharacteristics): number {
        const coef = this.coefficients.get(characteristics.dexType);
        if (!coef) {
            console.warn(`[CU] Unknown DEX type: ${characteristics.dexType}, using fallback`);
            return 150000; // Safe fallback
        }

        let cu = coef.base;

        // Bins/ticks crossed
        cu += coef.perBin * characteristics.binsCrossed;

        // Arrays touched
        cu += coef.perBinArray * characteristics.binArraysTouched;
        cu += coef.perTickArray * characteristics.tickArraysTouched;

        // Token-2022 overhead
        if (characteristics.hasToken2022) {
            cu += coef.token2022Overhead;
        }

        // Transfer hook overhead
        if (characteristics.hasTransferHook) {
            cu += coef.transferHookOverhead;
        }

        return Math.ceil(cu);
    }

    /**
     * Estimate CU for multi-hop route
     */
    estimateRouteCU(hops: SwapCharacteristics[]): number {
        // Base overhead for transaction
        let totalCU = 5000; // Signature verification, etc.

        // Sum up hop estimates
        for (const hop of hops) {
            totalCU += this.estimateSwapCU(hop);
        }

        // Add overhead for multi-hop routing
        if (hops.length > 1) {
            totalCU += 5000 * (hops.length - 1); // Inter-hop overhead
        }

        return totalCU;
    }

    /**
     * Get CU estimate with adaptive buffer
     */
    estimateWithBuffer(hops: SwapCharacteristics[]): {
        estimate: number;
        withBuffer: number;
        bufferMultiplier: number;
    } {
        const estimate = this.estimateRouteCU(hops);
        const bufferMultiplier = this.getAdaptiveBuffer(hops);
        const withBuffer = Math.ceil(estimate * bufferMultiplier);

        return { estimate, withBuffer, bufferMultiplier };
    }

    /**
     * Get adaptive buffer based on historical variance
     */
    private getAdaptiveBuffer(hops: SwapCharacteristics[]): number {
        // Calculate variance for each DEX type in the route
        let maxVariance = 0;

        for (const hop of hops) {
            const variance = this.getVarianceForDex(hop.dexType);
            maxVariance = Math.max(maxVariance, variance);
        }

        // Select buffer based on variance
        if (maxVariance <= LOW_VARIANCE_THRESHOLD) {
            return BUFFER_LOW_VARIANCE;
        } else if (maxVariance > HIGH_VARIANCE_THRESHOLD) {
            return BUFFER_HIGH_VARIANCE;
        } else {
            return BUFFER_MEDIUM_VARIANCE;
        }
    }

    /**
     * Get variance for a DEX type from history
     */
    private getVarianceForDex(dexType: string): number {
        const dexHistory = this.history.get(dexType);
        if (!dexHistory || dexHistory.length < 10) {
            return 0.15; // Default medium variance
        }

        // Calculate mean absolute percentage error
        const errors = dexHistory.map(h =>
            Math.abs(h.actual - h.estimated) / h.estimated
        );
        const meanError = errors.reduce((a, b) => a + b, 0) / errors.length;

        return meanError;
    }

    /**
     * Record actual CU usage for learning
     */
    recordActualCU(
        dexType: string,
        characteristics: SwapCharacteristics,
        actualCU: number
    ): void {
        const estimated = this.estimateSwapCU(characteristics);

        // Add to history
        if (!this.history.has(dexType)) {
            this.history.set(dexType, []);
        }
        const dexHistory = this.history.get(dexType)!;
        dexHistory.push({ estimated, actual: actualCU });

        // Trim history
        if (dexHistory.length > this.maxHistorySize) {
            dexHistory.shift();
        }

        // Optionally: update coefficients based on history
        // this.updateCoefficients(dexType);
    }

    /**
     * Update model coefficients based on historical data
     * (Simple linear regression approach)
     */
    updateCoefficients(dexType: string): void {
        // This is a simplified version - in production, use proper regression
        const dexHistory = this.history.get(dexType);
        if (!dexHistory || dexHistory.length < 20) return;

        // Calculate average error
        const avgError = dexHistory.reduce((sum, h) =>
            sum + (h.actual - h.estimated), 0
        ) / dexHistory.length;

        // Adjust base coefficient
        const coef = this.coefficients.get(dexType);
        if (coef) {
            // Simple adjustment: add average error to base
            coef.base = Math.max(10000, coef.base + avgError * 0.1);
            this.coefficients.set(dexType, coef);
        }
    }

    /**
     * Get current coefficients for a DEX
     */
    getCoefficients(dexType: string): CuModelCoefficients | undefined {
        return this.coefficients.get(dexType);
    }

    /**
     * Set custom coefficients
     */
    setCoefficients(dexType: string, coef: CuModelCoefficients): void {
        this.coefficients.set(dexType, coef);
    }

    /**
     * Get statistics for monitoring
     */
    getStats(): Record<string, { variance: number; sampleSize: number }> {
        const stats: Record<string, { variance: number; sampleSize: number }> = {};

        for (const [dexType, history] of this.history) {
            stats[dexType] = {
                variance: this.getVarianceForDex(dexType),
                sampleSize: history.length,
            };
        }

        return stats;
    }
}

// Singleton
let cuEstimator: CuEstimator | null = null;

export function initCuEstimator(): CuEstimator {
    cuEstimator = new CuEstimator();
    return cuEstimator;
}

export function getCuEstimator(): CuEstimator {
    if (!cuEstimator) {
        cuEstimator = new CuEstimator();
    }
    return cuEstimator;
}
```

### File: `src/quote/meteoraDlmm.ts` (update)

Add bin tracking during quote:

```typescript
import { SwapCharacteristics } from '../execution/cuEstimator';

// In quote function, track bins crossed
function quoteWithCuEstimate(request: LocalQuoteRequest): {
    quote: LocalQuoteResult | null;
    characteristics: SwapCharacteristics;
} {
    let binsCrossed = 0;
    let binArraysTouched = 0;
    const touchedArrays = new Set<number>();

    // During swap simulation...
    while (remainingAmount.gt(new BN(0))) {
        const binArrayIndex = getBinArrayIndex(currentBinId);
        touchedArrays.add(binArrayIndex);

        // ... swap logic ...

        if (/* moved to next bin */) {
            binsCrossed++;
            currentBinId += direction;
        }
    }

    binArraysTouched = touchedArrays.size;

    // Build characteristics
    const characteristics: SwapCharacteristics = {
        dexType: 'dlmm',
        binsCrossed,
        binArraysTouched,
        tickArraysTouched: 0,
        hasToken2022: /* check mint extensions */,
        hasTransferHook: /* check transfer hook */,
    };

    return { quote, characteristics };
}
```

### File: `src/execution/executor.ts` (update)

```typescript
import { getCuEstimator, SwapCharacteristics } from './cuEstimator';

async function executeArb(route: Route, quote: Quote): Promise<ExecutionResult> {
    const cuEstimator = getCuEstimator();

    // Build characteristics from quote data
    const characteristics: SwapCharacteristics[] = route.hops.map(hop => ({
        dexType: hop.poolType as any,
        binsCrossed: hop.binsCrossed || 0,
        binArraysTouched: hop.binArraysTouched || 0,
        tickArraysTouched: hop.tickArraysTouched || 0,
        hasToken2022: hop.hasToken2022 || false,
        hasTransferHook: hop.hasTransferHook || false,
    }));

    // Get CU estimate with buffer
    const cuData = cuEstimator.estimateWithBuffer(characteristics);

    console.log(
        `[CU] Estimate: ${cuData.estimate}, ` +
        `with buffer (${cuData.bufferMultiplier}x): ${cuData.withBuffer}`
    );

    // Build transaction with estimated CU
    const tx = await buildTransaction(route, tip, cuData.withBuffer);

    // ... send transaction ...

    // After execution, record actual CU for learning
    if (result.success && result.computeUnitsUsed) {
        for (let i = 0; i < characteristics.length; i++) {
            cuEstimator.recordActualCU(
                characteristics[i].dexType,
                characteristics[i],
                result.computeUnitsUsed / characteristics.length // Approximate split
            );
        }
    }

    return result;
}
```

## Configuration

Add to `.env`:

```bash
# CU estimation configuration
CU_ESTIMATION_ENABLED=true
CU_BUFFER_LOW=1.10                  # Buffer for low variance DEXes
CU_BUFFER_MEDIUM=1.15               # Buffer for medium variance
CU_BUFFER_HIGH=1.25                 # Buffer for high variance DEXes

# Default coefficients (can override per DEX)
CU_DLMM_BASE=80000
CU_DLMM_PER_BIN=3000
CU_DLMM_PER_BINARRAY=15000

CU_WHIRLPOOL_BASE=70000
CU_WHIRLPOOL_PER_BIN=2500
CU_WHIRLPOOL_PER_TICKARRAY=12000

# Token-2022 overhead
CU_TOKEN2022_OVERHEAD=20000
CU_TRANSFER_HOOK_OVERHEAD=50000
```

## Example Calculations

### Example 1: Simple DLMM swap (2 bins, 1 binArray)
```
Base: 80,000
Bins: 2 × 3,000 = 6,000
BinArrays: 1 × 15,000 = 15,000
Token-2022: 0
---
Estimate: 101,000 CU
Buffer (1.15x): 116,150 CU
```

### Example 2: Deep DLMM swap (15 bins, 3 binArrays, Token-2022)
```
Base: 80,000
Bins: 15 × 3,000 = 45,000
BinArrays: 3 × 15,000 = 45,000
Token-2022: 20,000
---
Estimate: 190,000 CU
Buffer (1.25x, high variance): 237,500 CU
```

### Example 3: 2-hop route (Whirlpool + DLMM)
```
Transaction base: 5,000

Hop 1 (Whirlpool, 3 ticks, 2 tickArrays):
  Base: 70,000
  Bins: 3 × 2,500 = 7,500
  TickArrays: 2 × 12,000 = 24,000
  = 101,500 CU

Hop 2 (DLMM, 5 bins, 2 binArrays):
  Base: 80,000
  Bins: 5 × 3,000 = 15,000
  BinArrays: 2 × 15,000 = 30,000
  = 125,000 CU

Inter-hop overhead: 5,000

---
Total estimate: 236,500 CU
Buffer (1.15x): 271,975 CU
```

## Calibration Process

1. **Initial Deployment**: Use default coefficients
2. **Collect Data**: Record (characteristics, actual_cu) pairs
3. **Analyze**: Calculate variance per DEX, compare estimated vs actual
4. **Adjust**: Update coefficients based on regression
5. **Monitor**: Track variance over time

```typescript
// Calibration helper
function calibrateDex(dexType: string) {
    const estimator = getCuEstimator();
    const stats = estimator.getStats();

    console.log(`[CU Calibration] ${dexType}:`);
    console.log(`  Variance: ${(stats[dexType].variance * 100).toFixed(1)}%`);
    console.log(`  Samples: ${stats[dexType].sampleSize}`);

    if (stats[dexType].variance > 0.20) {
        console.warn(`  ⚠️ High variance - consider tuning coefficients`);
    }
}
```

## Metrics

- `cu_estimate_accuracy` - Mean absolute percentage error
- `cu_estimate_vs_actual_ratio` - Ratio of estimated to actual
- `cu_buffer_used_avg` - Average buffer multiplier applied
- `cu_overpay_amount` - Excess priority fee due to overestimate
- `cu_variance_by_dex` - Variance breakdown per DEX type
