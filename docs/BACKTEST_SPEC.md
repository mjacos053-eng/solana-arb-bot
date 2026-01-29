# Backtest System for Solana Arbitrage Bot

## Overview

System for logging detailed arbitrage opportunity data and analyzing it to optimize bot parameters.

---

## Part 1: Extended Logging System

### 1.1 Log Types

#### A. Route Scan Log (per route)
```typescript
interface RouteScanLog {
  // Metadata
  id: string;                    // UUID for this scan
  timestamp: string;             // ISO 8601
  slot: number;                  // Solana slot at scan time
  scanType: 'reactive' | 'fallback' | 'loop';

  // Route info
  route: {
    hops: Array<{
      dex: 'Raydium' | 'Orca' | 'Meteora';
      poolType: 'Standard' | 'Concentrated' | 'CLMM' | 'DLMM' | 'Whirlpool' | 'Cpmm';
      poolId: string;
      inputMint: string;
      outputMint: string;
      inputSymbol: string;
      outputSymbol: string;

      // Pool state at scan time
      poolTvl: number;           // USD
      poolVolume24h: number;     // USD
      feeRate: number;           // e.g., 0.0025 for 0.25%

      // Quote details
      amountIn: number;          // lamports/smallest unit
      amountOut: number;         // lamports/smallest unit
      priceImpactBps: number;    // basis points

      // For CLMM/DLMM
      activeBinId?: number;
      ticksCrossed?: number;
      binArraysUsed?: number;
    }>;

    totalHops: number;
    uniqueDexes: number;
    hasToken2022: boolean;
  };

  // Financial calculations
  calculation: {
    amountIn: number;            // Input amount (lamports)
    amountOut: number;           // Final output (lamports)
    grossProfit: number;         // amountOut - amountIn

    // Fees breakdown
    fees: {
      swapFeesTotal: number;     // Sum of DEX fees
      priorityFee: number;       // Jito/priority fee estimate
      networkFee: number;        // Base transaction fee
      totalFees: number;
    };

    netProfit: number;           // grossProfit - totalFees
    netProfitBps: number;        // Net profit in basis points
    theoreticalEdgeBps: number;  // Pre-filter edge estimate

    // Slippage
    expectedSlippageBps: number;
    worstCaseProfit: number;     // With max slippage applied
  };

  // Decision
  decision: {
    action: 'skipped_prefilter' | 'skipped_profit' | 'skipped_slippage' |
            'skipped_cache' | 'attempted' | 'executed';
    reason?: string;

    // Thresholds at decision time
    thresholds: {
      minProfitLamports: number;
      minEdgeBps: number;
      maxSlippageBps: number;
    };

    // How close to threshold
    profitVsThreshold: number;   // netProfit / minProfitLamports
    edgeVsThreshold: number;     // theoreticalEdgeBps / minEdgeBps
  };

  // Context quality
  context: {
    cacheHit: boolean;
    cacheAge: number;            // ms since last update
    accountsStale: number;       // Number of stale accounts
    quoteSource: 'local' | 'sdk' | 'rpc';
  };
}
```

#### B. Execution Log (when attempted)
```typescript
interface ExecutionLog {
  routeScanId: string;           // Links to RouteScanLog
  timestamp: string;

  // Pre-execution state
  preExecution: {
    walletBalance: number;
    expectedProfit: number;
    priorityFeeUsed: number;
    computeUnitsRequested: number;
  };

  // Execution result
  result: {
    status: 'success' | 'failed' | 'timeout' | 'slippage_exceeded';
    signature?: string;
    slot?: number;

    // Actual values
    actualAmountOut?: number;
    actualProfit?: number;
    actualSlippageBps?: number;

    // Timing
    buildTimeMs: number;
    sendTimeMs: number;
    confirmTimeMs: number;
    totalTimeMs: number;

    // Failure details
    errorCode?: string;
    errorMessage?: string;
    failedAtHop?: number;
  };

  // Post-execution
  postExecution?: {
    walletBalance: number;
    balanceChange: number;
  };
}
```

#### C. Market Snapshot Log (periodic)
```typescript
interface MarketSnapshotLog {
  timestamp: string;
  slot: number;

  // Overall stats
  stats: {
    totalPools: number;
    activePools: number;         // With recent activity
    totalRoutes: number;

    // By DEX
    poolsByDex: Record<string, number>;
    routesByHops: Record<number, number>;
  };

  // Top opportunities seen (even if not executed)
  topOpportunities: Array<{
    routeId: string;
    profitBps: number;
    pools: string[];
  }>;

  // Network conditions
  network: {
    avgSlot: number;
    blockTime: number;
    priorityFeePercentiles: {
      p25: number;
      p50: number;
      p75: number;
      p90: number;
    };
  };
}
```

### 1.2 Log Storage

```
/opt/solana-arb-bot/data/backtest/
├── routes/
│   ├── 2026-01-28.jsonl        # One line per RouteScanLog
│   ├── 2026-01-29.jsonl
│   └── ...
├── executions/
│   ├── 2026-01-28.jsonl        # One line per ExecutionLog
│   └── ...
├── snapshots/
│   ├── 2026-01-28.jsonl        # Market snapshots every 5 min
│   └── ...
└── index.json                   # Metadata about available data
```

### 1.3 Log Configuration

```env
# Backtest logging
BACKTEST_LOG_ENABLED=true
BACKTEST_LOG_DIR=./data/backtest
BACKTEST_LOG_ROUTES=true         # Log every scanned route
BACKTEST_LOG_ROUTES_MIN_EDGE=0   # Only log routes with edge > X bps (0 = all)
BACKTEST_LOG_EXECUTIONS=true
BACKTEST_LOG_SNAPSHOTS=true
BACKTEST_SNAPSHOT_INTERVAL_MS=300000  # 5 minutes
BACKTEST_LOG_COMPRESSION=false   # Compress old logs
BACKTEST_LOG_RETENTION_DAYS=30   # Auto-delete after X days
```

---

## Part 2: Backtest Script

### 2.1 Core Functionality

```typescript
interface BacktestConfig {
  // Data source
  dataDir: string;
  startDate: string;             // ISO date
  endDate: string;

  // Parameter overrides to test
  params: {
    minProfitLamports?: number;
    minEdgeBps?: number;
    maxSlippageBps?: number;
    minPoolTvl?: number;
    maxHops?: number;
    allowedDexes?: string[];
    allowedPoolTypes?: string[];
  };

  // Simulation settings
  simulation: {
    assumeExecutionSuccess: boolean;  // Or use historical success rate
    executionSuccessRate?: number;    // e.g., 0.85 for 85%
    slippageModel: 'none' | 'fixed' | 'variable';
    fixedSlippageBps?: number;

    // Fee adjustments
    priorityFeeMultiplier?: number;
    includeJitoTip?: boolean;
  };

  // Filters
  filters?: {
    scanTypes?: Array<'reactive' | 'fallback' | 'loop'>;
    dexes?: string[];
    minTvl?: number;
    timeOfDay?: { start: number; end: number };  // Hours UTC
  };
}

interface BacktestResult {
  // Summary
  summary: {
    totalRoutesAnalyzed: number;
    routesPassingNewThreshold: number;

    // Profit analysis
    totalTheoreticalProfit: number;
    totalExpectedProfit: number;      // After fees & slippage
    avgProfitPerTrade: number;

    // Trade frequency
    tradesPerHour: number;
    tradesPerDay: number;

    // Win rate (based on simulation)
    simulatedTrades: number;
    simulatedWins: number;
    simulatedLosses: number;
    winRate: number;

    // Risk metrics
    maxDrawdown: number;
    sharpeRatio?: number;
    profitFactor: number;            // Gross wins / Gross losses
  };

  // Breakdown
  breakdown: {
    byDex: Record<string, DexStats>;
    byPoolType: Record<string, PoolTypeStats>;
    byHopCount: Record<number, HopStats>;
    byTimeOfDay: Record<number, TimeStats>;  // Hour -> Stats
    byProfitBucket: Record<string, BucketStats>;  // "0-10bps", "10-50bps", etc.
  };

  // Individual trades
  trades: Array<{
    timestamp: string;
    route: string;                   // Human readable
    profitBps: number;
    profitLamports: number;
    wouldExecute: boolean;
    simulatedResult?: 'win' | 'loss';
  }>;

  // Recommendations
  recommendations: {
    optimalMinProfit: number;
    optimalMinEdge: number;
    optimalSlippage: number;
    reasoning: string[];
  };
}
```

### 2.2 Analysis Modes

#### A. Parameter Sweep
Test multiple parameter combinations to find optimal settings.

```typescript
interface ParameterSweep {
  minProfitRange: { min: number; max: number; step: number };
  minEdgeRange: { min: number; max: number; step: number };
  slippageRange: { min: number; max: number; step: number };
}

// Output: heatmap of profitability for each combination
```

#### B. Time Analysis
Understand when opportunities occur.

```typescript
interface TimeAnalysis {
  byHour: Array<{
    hour: number;
    opportunities: number;
    avgProfit: number;
    bestDexes: string[];
  }>;

  byDayOfWeek: Array<{
    day: number;
    opportunities: number;
    avgProfit: number;
  }>;

  volatilityCorrelation: number;  // Correlation with market volatility
}
```

#### C. Route Analysis
Identify best performing routes.

```typescript
interface RouteAnalysis {
  topRoutes: Array<{
    pattern: string;              // e.g., "SOL -> USDC -> SOL via Raydium+Orca"
    frequency: number;
    avgProfit: number;
    successRate: number;
    avgTvl: number;
  }>;

  poolPerformance: Array<{
    poolId: string;
    dex: string;
    inProfitableRoutes: number;
    avgContribution: number;      // How much profit this pool adds
  }>;
}
```

#### D. Execution Analysis
Analyze actual executions vs expectations.

```typescript
interface ExecutionAnalysis {
  // Slippage analysis
  slippage: {
    avgExpected: number;
    avgActual: number;
    slippageAccuracy: number;     // How accurate our estimates are
    worstSlippage: number;
  };

  // Timing analysis
  timing: {
    avgTotalTime: number;
    avgBuildTime: number;
    avgConfirmTime: number;
    timeoutRate: number;
  };

  // Failure analysis
  failures: {
    totalFailed: number;
    byReason: Record<string, number>;
    byHop: Record<number, number>;
    byDex: Record<string, number>;
  };

  // Profit accuracy
  profitAccuracy: {
    avgExpected: number;
    avgActual: number;
    correlation: number;
    overestimateRate: number;
  };
}
```

### 2.3 CLI Interface

```bash
# Basic backtest with parameter overrides
npx ts-node scripts/backtest.ts \
  --start 2026-01-20 \
  --end 2026-01-28 \
  --min-profit 100000 \
  --min-edge 3

# Parameter sweep
npx ts-node scripts/backtest.ts sweep \
  --start 2026-01-20 \
  --end 2026-01-28 \
  --min-profit-range 50000,500000,50000 \
  --min-edge-range 1,10,1

# Time analysis
npx ts-node scripts/backtest.ts time-analysis \
  --start 2026-01-20 \
  --end 2026-01-28

# Route analysis
npx ts-node scripts/backtest.ts routes \
  --start 2026-01-20 \
  --end 2026-01-28 \
  --top 20

# Export for external analysis
npx ts-node scripts/backtest.ts export \
  --start 2026-01-20 \
  --end 2026-01-28 \
  --format csv \
  --output ./analysis/
```

---

## Part 3: Use Cases & Scenarios

### 3.1 Finding Optimal MIN_PROFIT_LAMPORTS

**Problem**: Current threshold (655,000 lamports = 0.000655 SOL) might be too high.

**Analysis**:
1. Load all route scans where `decision.action = 'skipped_profit'`
2. Group by profit buckets (0-100k, 100k-200k, 200k-500k, 500k+)
3. For each bucket, calculate:
   - Number of opportunities
   - Average net profit after fees
   - Estimated success rate (based on slippage model)
   - Expected value = avgProfit * successRate - avgLoss * (1-successRate)
4. Find threshold where expected value is maximized

**Output**:
```
Profit Threshold Analysis (2026-01-20 to 2026-01-28)
─────────────────────────────────────────────────────
Threshold    | Opportunities | Avg Profit | Success Rate | EV/Trade
100,000      | 1,247         | 0.00012    | 72%          | 0.000065
200,000      | 583           | 0.00028    | 78%          | 0.000189
300,000      | 312           | 0.00041    | 82%          | 0.000301
500,000      | 98            | 0.00072    | 85%          | 0.000578
655,000      | 24            | 0.00094    | 88%          | 0.000803 <- current
1,000,000    | 3             | 0.00142    | 91%          | 0.001262

Recommendation: Lower threshold to 300,000 lamports
Reasoning: 10x more opportunities with positive EV
```

### 3.2 DEX Performance Comparison

**Problem**: Should we prioritize certain DEXes?

**Analysis**:
1. Group profitable routes by DEX combinations
2. Calculate success rate, average profit, execution time for each
3. Identify which DEX pairs work best together

**Output**:
```
DEX Performance Analysis
────────────────────────
DEX Combo          | Routes | Success | Avg Profit | Avg Time
Raydium only       | 45%    | 82%     | 0.00034    | 450ms
Orca only          | 23%    | 79%     | 0.00029    | 380ms
Meteora only       | 12%    | 75%     | 0.00041    | 520ms
Raydium + Orca     | 15%    | 71%     | 0.00052    | 890ms
Raydium + Meteora  | 5%     | 68%     | 0.00048    | 950ms

Recommendation: Prioritize single-DEX routes (Raydium)
```

### 3.3 Slippage Model Calibration

**Problem**: Are our slippage estimates accurate?

**Analysis**:
1. Compare expected vs actual slippage for all executions
2. Build regression model: actual_slippage = f(expected, tvl, volume, hop_count)
3. Identify systematic biases

**Output**:
```
Slippage Calibration
────────────────────
Pool TVL        | Expected | Actual  | Bias
< $50k          | 25 bps   | 42 bps  | +68% underestimate
$50k - $200k    | 15 bps   | 19 bps  | +27% underestimate
$200k - $1M     | 8 bps    | 9 bps   | +12% underestimate
> $1M           | 3 bps    | 3 bps   | accurate

Recommendation: Apply TVL-based slippage multiplier
- TVL < $50k: multiply expected slippage by 1.7
- TVL $50k-$200k: multiply by 1.3
- TVL > $200k: use as-is
```

### 3.4 Time-of-Day Optimization

**Problem**: When are opportunities most frequent?

**Analysis**:
1. Bucket opportunities by hour (UTC)
2. Calculate opportunity density, avg profit, competition level
3. Identify optimal operating hours

**Output**:
```
Hourly Analysis (UTC)
─────────────────────
Hour | Opportunities | Avg Profit | Competition*
00   | 12            | 0.00028    | Low
04   | 8             | 0.00035    | Low
08   | 45            | 0.00022    | High
12   | 67            | 0.00019    | Very High
16   | 52            | 0.00024    | High
20   | 31            | 0.00031    | Medium

*Competition estimated from execution failure rate

Recommendation: Focus on 00:00-06:00 UTC (low competition, decent profit)
```

### 3.5 "What If" Analysis

**Scenario**: What if we had used different parameters last week?

```
What-If Analysis: Last 7 days
─────────────────────────────
                    | Actual  | Scenario A | Scenario B
Min Profit          | 655k    | 300k       | 200k
Min Edge BPS        | 5       | 3          | 2
────────────────────|─────────|────────────|───────────
Trades Attempted    | 24      | 312        | 847
Trades Won          | 21      | 243        | 593
Win Rate            | 87.5%   | 77.9%      | 70.0%
Total Profit        | 0.0197  | 0.0891     | 0.1124
Fees Paid           | 0.0034  | 0.0445     | 0.1208
Net Profit          | 0.0163  | 0.0446     | -0.0084

Best Scenario: A (300k min profit, 3 bps min edge)
```

---

## Part 4: Implementation Plan

### Phase 1: Logging Infrastructure (1-2 days)
1. Create `BacktestLogger` class
2. Implement JSON-lines file writing with rotation
3. Add logging hooks to scanner loop
4. Add configuration options to .env
5. Test with sample data

### Phase 2: Basic Backtest Script (2-3 days)
1. Create log parser
2. Implement parameter override simulation
3. Basic statistics calculation
4. CLI interface
5. CSV/JSON export

### Phase 3: Advanced Analysis (2-3 days)
1. Parameter sweep with heatmap
2. Time analysis
3. Route analysis
4. Execution analysis (requires execution logs)

### Phase 4: Visualization & Reporting (1-2 days)
1. HTML report generation
2. Charts (profit over time, parameter heatmaps)
3. Automated recommendations

---

## Part 5: Data Retention & Privacy

### Storage Estimates
- Route logs: ~500 bytes per route, 652 routes every 30s = ~37 MB/hour = ~900 MB/day
- With compression: ~150 MB/day
- 30 days retention: ~4.5 GB

### Compression Strategy
```typescript
// After 24 hours, compress to gzip
// Keep index of min/max profit per hour for quick filtering
interface DailyIndex {
  date: string;
  totalRoutes: number;
  profitableRoutes: number;
  maxProfitSeen: number;
  hourlyStats: Array<{
    hour: number;
    routes: number;
    maxProfit: number;
  }>;
}
```

### Privacy Considerations
- No wallet private keys in logs
- Pool IDs and public addresses are fine
- Consider anonymizing if sharing analysis externally

---

## Part 6: Success Metrics

The backtest system is successful if it helps us:

1. **Increase trade frequency** by 5x+ through optimized thresholds
2. **Maintain or improve win rate** (>75%)
3. **Identify best-performing routes** to prioritize
4. **Calibrate slippage models** for better profit estimates
5. **Understand market patterns** for strategic decisions

---

## Appendix: Sample Queries

### Find missed opportunities
```typescript
// Routes that would have been profitable with lower threshold
logs.filter(r =>
  r.decision.action === 'skipped_profit' &&
  r.calculation.netProfit > 200000 &&  // New threshold
  r.calculation.worstCaseProfit > 100000
)
```

### Calculate optimal threshold
```typescript
// Find threshold that maximizes: opportunities * avgProfit * successRate
const thresholds = [100000, 200000, 300000, 400000, 500000, 600000, 700000];
const results = thresholds.map(t => ({
  threshold: t,
  opportunities: logs.filter(r => r.calculation.netProfit >= t).length,
  avgProfit: avg(logs.filter(r => r.calculation.netProfit >= t).map(r => r.calculation.netProfit)),
  ev: calculateExpectedValue(logs, t, successRateModel)
}));
```

### Identify problematic pools
```typescript
// Pools that frequently cause execution failures
executionLogs
  .filter(e => e.result.status === 'failed')
  .flatMap(e => e.route.hops.map(h => h.poolId))
  .reduce((acc, poolId) => {
    acc[poolId] = (acc[poolId] || 0) + 1;
    return acc;
  }, {})
```
