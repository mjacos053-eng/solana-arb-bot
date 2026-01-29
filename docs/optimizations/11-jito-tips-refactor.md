# 11. Jito Tips Refactor: Tip-per-CU Model

## Problem

Current tip calculation: `MIN_TIP + (profit * TIP_PERCENTAGE)`

Issues:
- Doesn't consider CU efficiency (Jito prioritizes tip/CU)
- May over-tip for low-CU transactions
- May under-tip for high-CU transactions
- Doesn't adapt to auction congestion

## Solution

New model:
```
tip = max(min_tip, tip_floor, tip_per_cu_target * cu_est)
tip = min(tip, profit * tip_pct_cap)
```

Key improvements:
1. Tip scaled by compute units
2. Dynamic floor from provider metrics
3. Profit cap to preserve edge
4. Lockset awareness for competitive routes

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Tip Calculation Flow                      │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌─────────────┐   ┌─────────────┐   ┌─────────────┐        │
│  │  Base Tip   │   │  CU-based   │   │  Profit Cap │        │
│  │  (floor)    │   │  Tip        │   │             │        │
│  └──────┬──────┘   └──────┬──────┘   └──────┬──────┘        │
│         │                 │                 │                │
│         └────────┬────────┘                 │                │
│                  │                          │                │
│                  ▼                          │                │
│         ┌───────────────┐                   │                │
│         │  max(floor,   │                   │                │
│         │  cu_tip)      │                   │                │
│         └───────┬───────┘                   │                │
│                 │                           │                │
│                 └───────────┬───────────────┘                │
│                             │                                │
│                             ▼                                │
│                    ┌───────────────┐                         │
│                    │  min(tip,     │                         │
│                    │  profit_cap)  │                         │
│                    └───────────────┘                         │
│                                                              │
└─────────────────────────────────────────────────────────────┘
```

## Implementation Details

### File: `src/execution/jitoTips.ts` (new or update)

```typescript
import BN from 'bn.js';

export interface TipCalculationParams {
    profitLamports: number;
    estimatedCU: number;
    isCompetitiveRoute: boolean;  // Many searchers on same accounts
    recentTipFloor?: number;      // From Jito API if available
}

export interface TipConfig {
    minTipLamports: number;       // Absolute minimum (e.g., 200000 for Helius)
    defaultFloorLamports: number; // Default floor if API unavailable
    tipPerCuMicroLamports: number; // Target tip per CU
    profitCapPct: number;         // Max % of profit for tip (e.g., 50)
    competitiveMultiplier: number; // Multiplier for competitive routes
}

const DEFAULT_CONFIG: TipConfig = {
    minTipLamports: 200000,       // 0.0002 SOL - Helius minimum
    defaultFloorLamports: 200000,
    tipPerCuMicroLamports: 150,   // 150 microlamports per CU
    profitCapPct: 50,
    competitiveMultiplier: 1.5,
};

export class JitoTipCalculator {
    private config: TipConfig;
    private recentTips: number[] = [];
    private readonly maxRecentTips = 100;

    constructor(config: Partial<TipConfig> = {}) {
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    /**
     * Calculate optimal tip for a bundle
     */
    calculateTip(params: TipCalculationParams): number {
        const { profitLamports, estimatedCU, isCompetitiveRoute, recentTipFloor } = params;

        // 1. Base floor
        const floor = Math.max(
            this.config.minTipLamports,
            recentTipFloor ?? this.config.defaultFloorLamports
        );

        // 2. CU-based tip
        let tipPerCu = this.config.tipPerCuMicroLamports;

        // Adjust for competitive routes
        if (isCompetitiveRoute) {
            tipPerCu *= this.config.competitiveMultiplier;
        }

        // Adjust based on recent landed tips (adaptive)
        const adaptiveTipPerCu = this.getAdaptiveTipPerCu();
        if (adaptiveTipPerCu > 0) {
            tipPerCu = Math.max(tipPerCu, adaptiveTipPerCu);
        }

        const cuBasedTip = Math.floor((tipPerCu * estimatedCU) / 1_000_000);

        // 3. Take max of floor and CU-based
        let tip = Math.max(floor, cuBasedTip);

        // 4. Apply profit cap
        const profitCap = Math.floor(profitLamports * this.config.profitCapPct / 100);
        tip = Math.min(tip, profitCap);

        // 5. Ensure we don't tip more than profit
        tip = Math.min(tip, profitLamports);

        // 6. Ensure minimum is met
        tip = Math.max(tip, this.config.minTipLamports);

        return tip;
    }

    /**
     * Record a landed tip for adaptive learning
     */
    recordLandedTip(tip: number, cu: number): void {
        if (cu <= 0) return;
        const tipPerCu = (tip * 1_000_000) / cu;
        this.recentTips.push(tipPerCu);

        if (this.recentTips.length > this.maxRecentTips) {
            this.recentTips.shift();
        }
    }

    /**
     * Get adaptive tip per CU based on recent landed transactions
     */
    private getAdaptiveTipPerCu(): number {
        if (this.recentTips.length < 10) return 0;

        // Use p75 of recent landed tips
        const sorted = [...this.recentTips].sort((a, b) => a - b);
        const p75Index = Math.floor(sorted.length * 0.75);
        return sorted[p75Index];
    }

    /**
     * Calculate tip efficiency score
     */
    getTipEfficiency(tip: number, cu: number): number {
        if (cu <= 0) return 0;
        return (tip * 1_000_000) / cu; // microlamports per CU
    }
}

// Singleton instance
let tipCalculator: JitoTipCalculator | null = null;

export function initTipCalculator(config?: Partial<TipConfig>): JitoTipCalculator {
    tipCalculator = new JitoTipCalculator(config);
    return tipCalculator;
}

export function getTipCalculator(): JitoTipCalculator {
    if (!tipCalculator) {
        tipCalculator = new JitoTipCalculator();
    }
    return tipCalculator;
}
```

### File: `src/execution/competitiveRouteDetector.ts` (new file)

```typescript
import { PublicKey } from '@solana/web3.js';

interface RouteActivity {
    poolId: string;
    lastSeenMs: number;
    competitorCount: number;
}

const routeActivity = new Map<string, RouteActivity>();
const ACTIVITY_WINDOW_MS = 5000; // 5 second window
const COMPETITIVE_THRESHOLD = 2; // 2+ competitors = competitive

/**
 * Detect if a route is competitive (many searchers targeting same pools)
 */
export function isCompetitiveRoute(poolIds: string[]): boolean {
    const now = Date.now();

    for (const poolId of poolIds) {
        const activity = routeActivity.get(poolId);
        if (activity) {
            // Check if there's recent activity
            if (now - activity.lastSeenMs < ACTIVITY_WINDOW_MS) {
                if (activity.competitorCount >= COMPETITIVE_THRESHOLD) {
                    return true;
                }
            }
        }
    }

    return false;
}

/**
 * Record that we're attempting a route (for self-tracking)
 */
export function recordRouteAttempt(poolIds: string[]): void {
    const now = Date.now();

    for (const poolId of poolIds) {
        const existing = routeActivity.get(poolId);
        if (existing && now - existing.lastSeenMs < ACTIVITY_WINDOW_MS) {
            existing.lastSeenMs = now;
            existing.competitorCount++;
        } else {
            routeActivity.set(poolId, {
                poolId,
                lastSeenMs: now,
                competitorCount: 1,
            });
        }
    }
}

/**
 * Record failed transaction (competitor may have won)
 */
export function recordCompetitorActivity(poolIds: string[]): void {
    const now = Date.now();

    for (const poolId of poolIds) {
        const existing = routeActivity.get(poolId);
        if (existing) {
            existing.lastSeenMs = now;
            existing.competitorCount++;
        } else {
            routeActivity.set(poolId, {
                poolId,
                lastSeenMs: now,
                competitorCount: 1,
            });
        }
    }
}

/**
 * Cleanup old activity records
 */
export function cleanupActivityRecords(): void {
    const now = Date.now();
    for (const [poolId, activity] of routeActivity) {
        if (now - activity.lastSeenMs > ACTIVITY_WINDOW_MS * 2) {
            routeActivity.delete(poolId);
        }
    }
}
```

### File: `src/execution/executor.ts` (update)

```typescript
import { getTipCalculator, TipCalculationParams } from './jitoTips';
import { isCompetitiveRoute, recordRouteAttempt } from './competitiveRouteDetector';

// In execution logic:
async function executeArb(route: Route, quote: Quote): Promise<ExecutionResult> {
    const profitLamports = quote.expectedProfit;
    const estimatedCU = quote.estimatedCU || estimateCU(route);
    const poolIds = route.hops.map(h => h.poolId);

    // Check if route is competitive
    const competitive = isCompetitiveRoute(poolIds);

    // Calculate optimal tip
    const tipCalculator = getTipCalculator();
    const tip = tipCalculator.calculateTip({
        profitLamports,
        estimatedCU,
        isCompetitiveRoute: competitive,
    });

    // Record our attempt
    recordRouteAttempt(poolIds);

    // Log tip decision
    console.log(
        `[Jito] Tip: ${tip / 1e9} SOL ` +
        `(${tipCalculator.getTipEfficiency(tip, estimatedCU).toFixed(2)} µL/CU) ` +
        `profit: ${profitLamports / 1e9} SOL, ` +
        `CU: ${estimatedCU}, ` +
        `competitive: ${competitive}`
    );

    // Build and send transaction with calculated tip
    const tx = await buildTransaction(route, tip, estimatedCU);

    // ... send transaction ...

    // On success, record for adaptive learning
    if (result.success) {
        const actualCU = result.computeUnitsUsed || estimatedCU;
        tipCalculator.recordLandedTip(tip, actualCU);
    }

    return result;
}
```

## Configuration

Update `.env`:

```bash
# Jito tip configuration
JITO_MIN_TIP_LAMPORTS=200000         # Absolute minimum (Helius requires 200k)
JITO_DEFAULT_FLOOR_LAMPORTS=200000   # Default floor
JITO_TIP_PER_CU_MICROLAMPORTS=150    # Base tip per CU
JITO_PROFIT_CAP_PCT=50               # Max % of profit for tip
JITO_COMPETITIVE_MULTIPLIER=1.5      # Multiplier for competitive routes

# Adaptive tip learning
JITO_ADAPTIVE_ENABLED=true
JITO_ADAPTIVE_SAMPLE_SIZE=100        # Recent tips to consider
JITO_ADAPTIVE_PERCENTILE=75          # Target percentile (p75)
```

## Example Calculations

### Example 1: Small profit, low CU
```
Profit: 0.005 SOL (5,000,000 lamports)
CU: 200,000
Competitive: false

Floor: 200,000 lamports
CU-based: 150 * 200,000 / 1,000,000 = 30,000 lamports
Max of floor/CU: 200,000 lamports
Profit cap (50%): 2,500,000 lamports
Final tip: 200,000 lamports (0.0002 SOL)
```

### Example 2: Medium profit, high CU
```
Profit: 0.05 SOL (50,000,000 lamports)
CU: 800,000
Competitive: false

Floor: 200,000 lamports
CU-based: 150 * 800,000 / 1,000,000 = 120,000 lamports
Max of floor/CU: 200,000 lamports
Profit cap (50%): 25,000,000 lamports
Final tip: 200,000 lamports (0.0002 SOL)
```

### Example 3: High profit, competitive route
```
Profit: 0.5 SOL (500,000,000 lamports)
CU: 600,000
Competitive: true (1.5x multiplier)

Floor: 200,000 lamports
CU-based: 150 * 1.5 * 600,000 / 1,000,000 = 135,000 lamports
Max of floor/CU: 200,000 lamports
Profit cap (50%): 250,000,000 lamports
Final tip: 200,000 lamports (0.0002 SOL)
```

### Example 4: Very high profit, aggressive tip
```
Profit: 2 SOL (2,000,000,000 lamports)
CU: 1,200,000
Competitive: true
Adaptive p75: 300 µL/CU (from recent landed txs)

Floor: 200,000 lamports
CU-based: max(150 * 1.5, 300) * 1,200,000 / 1,000,000 = 360,000 lamports
Max of floor/CU: 360,000 lamports
Profit cap (50%): 1,000,000,000 lamports
Final tip: 360,000 lamports (0.00036 SOL)
```

## Metrics

- `jito_tip_amount_avg` - Average tip in lamports
- `jito_tip_per_cu_avg` - Average tip per CU efficiency
- `jito_tip_profit_ratio_avg` - Average tip as % of profit
- `jito_competitive_route_pct` - % of routes marked competitive
- `jito_adaptive_tip_per_cu` - Current adaptive tip/CU target
- `jito_bundle_landed_rate` - % of bundles that landed

## Testing

1. Test with various profit/CU combinations
2. Verify profit cap is respected
3. Test competitive route detection
4. Verify adaptive learning updates
5. Compare landing rate before/after refactor
