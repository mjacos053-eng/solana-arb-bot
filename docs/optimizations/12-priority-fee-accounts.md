# 12. Priority Fee with Accounts Array

## Problem

Current approach: `getRecentPrioritizationFees()` without accounts, then multiply

Issues:
- Returns network-wide average, not specific to your pools
- "Hot" pools (high activity) have different fee markets
- Multiplier approach is unstable on fee spikes
- May under-bid on competitive pools or over-bid on quiet ones

## Solution

Use `getRecentPrioritizationFees({ accounts: [...] })` with pool accounts:
- Get fee data specific to your transaction's write-locked accounts
- Use percentile (p75/p90) instead of multiplier
- Cap outliers to avoid overpaying on spikes

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│               Priority Fee Calculation Flow                  │
├─────────────────────────────────────────────────────────────┤
│                                                              │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ 1. Collect writable accounts from transaction       │    │
│  │    - Pool accounts (lbPair, whirlpool, etc.)       │    │
│  │    - Reserve accounts                               │    │
│  │    - User token accounts                            │    │
│  └─────────────────────────────────────────────────────┘    │
│                          │                                   │
│                          ▼                                   │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ 2. Call getRecentPrioritizationFees({ accounts })   │    │
│  │    - Returns fees for transactions touching these   │    │
│  │    - Up to 150 recent slots                         │    │
│  └─────────────────────────────────────────────────────┘    │
│                          │                                   │
│                          ▼                                   │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ 3. Calculate percentile (p75 or p90)                │    │
│  │    - Filter out zero values                         │    │
│  │    - Cap at p99 to avoid outliers                   │    │
│  └─────────────────────────────────────────────────────┘    │
│                          │                                   │
│                          ▼                                   │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ 4. Apply min/max bounds                             │    │
│  │    - Minimum: 1000 microlamports                    │    │
│  │    - Maximum: 100000 microlamports (configurable)   │    │
│  └─────────────────────────────────────────────────────┘    │
│                                                              │
└─────────────────────────────────────────────────────────────┘
```

## Implementation Details

### File: `src/execution/priorityFee.ts` (new or update)

```typescript
import { Connection, PublicKey } from '@solana/web3.js';

export interface PriorityFeeConfig {
    targetPercentile: number;     // 75 or 90
    minMicroLamports: number;     // Minimum fee
    maxMicroLamports: number;     // Maximum fee (cap)
    cacheTtlMs: number;           // Cache TTL per account set
    maxAccountsPerQuery: number;  // RPC limit is 128
}

const DEFAULT_CONFIG: PriorityFeeConfig = {
    targetPercentile: 75,
    minMicroLamports: 1000,
    maxMicroLamports: 100000,
    cacheTtlMs: 2000,
    maxAccountsPerQuery: 128,
};

interface FeeCache {
    fee: number;
    fetchedAt: number;
    accountsHash: string;
}

export class PriorityFeeCalculator {
    private config: PriorityFeeConfig;
    private connection: Connection;
    private cache: Map<string, FeeCache> = new Map();

    constructor(connection: Connection, config: Partial<PriorityFeeConfig> = {}) {
        this.connection = connection;
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    /**
     * Get priority fee for a specific set of accounts
     */
    async getPriorityFee(writableAccounts: PublicKey[]): Promise<number> {
        // Create cache key from sorted account addresses
        const accountsHash = this.hashAccounts(writableAccounts);

        // Check cache
        const cached = this.cache.get(accountsHash);
        if (cached && Date.now() - cached.fetchedAt < this.config.cacheTtlMs) {
            return cached.fee;
        }

        // Limit accounts to RPC max
        const accounts = writableAccounts.slice(0, this.config.maxAccountsPerQuery);

        try {
            // Fetch recent fees for these specific accounts
            const response = await this.connection.getRecentPrioritizationFees({
                lockedWritableAccounts: accounts,
            });

            // Extract fee values, filter zeros
            const fees = response
                .map(entry => entry.prioritizationFee)
                .filter(fee => fee > 0);

            if (fees.length === 0) {
                // No data - use minimum
                return this.config.minMicroLamports;
            }

            // Calculate target percentile
            const fee = this.calculatePercentile(fees, this.config.targetPercentile);

            // Apply bounds
            const boundedFee = Math.max(
                this.config.minMicroLamports,
                Math.min(fee, this.config.maxMicroLamports)
            );

            // Cache result
            this.cache.set(accountsHash, {
                fee: boundedFee,
                fetchedAt: Date.now(),
                accountsHash,
            });

            return boundedFee;
        } catch (error) {
            console.warn('[PriorityFee] Failed to fetch, using default:', error);
            return this.config.minMicroLamports;
        }
    }

    /**
     * Get priority fee with p99 cap for outlier protection
     */
    async getPriorityFeeWithCap(writableAccounts: PublicKey[]): Promise<{
        fee: number;
        p50: number;
        p75: number;
        p90: number;
        p99: number;
    }> {
        const accounts = writableAccounts.slice(0, this.config.maxAccountsPerQuery);

        const response = await this.connection.getRecentPrioritizationFees({
            lockedWritableAccounts: accounts,
        });

        const fees = response
            .map(entry => entry.prioritizationFee)
            .filter(fee => fee > 0);

        if (fees.length === 0) {
            const defaultFee = this.config.minMicroLamports;
            return { fee: defaultFee, p50: defaultFee, p75: defaultFee, p90: defaultFee, p99: defaultFee };
        }

        const p50 = this.calculatePercentile(fees, 50);
        const p75 = this.calculatePercentile(fees, 75);
        const p90 = this.calculatePercentile(fees, 90);
        const p99 = this.calculatePercentile(fees, 99);

        // Use target percentile but cap at p99 to avoid extreme outliers
        let targetFee = this.calculatePercentile(fees, this.config.targetPercentile);
        targetFee = Math.min(targetFee, p99);

        // Apply bounds
        const fee = Math.max(
            this.config.minMicroLamports,
            Math.min(targetFee, this.config.maxMicroLamports)
        );

        return { fee, p50, p75, p90, p99 };
    }

    private calculatePercentile(values: number[], percentile: number): number {
        if (values.length === 0) return 0;

        const sorted = [...values].sort((a, b) => a - b);
        const index = Math.floor((percentile / 100) * sorted.length);
        return sorted[Math.min(index, sorted.length - 1)];
    }

    private hashAccounts(accounts: PublicKey[]): string {
        return accounts
            .map(a => a.toBase58())
            .sort()
            .join(',')
            .slice(0, 100); // Truncate for reasonable cache key
    }

    /**
     * Clear cache
     */
    clearCache(): void {
        this.cache.clear();
    }

    /**
     * Get cache stats
     */
    getCacheStats(): { size: number; hitRate: number } {
        return {
            size: this.cache.size,
            hitRate: 0, // Implement hit tracking if needed
        };
    }
}

// Singleton
let priorityFeeCalculator: PriorityFeeCalculator | null = null;

export function initPriorityFeeCalculator(
    connection: Connection,
    config?: Partial<PriorityFeeConfig>
): PriorityFeeCalculator {
    priorityFeeCalculator = new PriorityFeeCalculator(connection, config);
    return priorityFeeCalculator;
}

export function getPriorityFeeCalculator(): PriorityFeeCalculator | null {
    return priorityFeeCalculator;
}
```

### File: `src/execution/accountCollector.ts` (new file)

```typescript
import { PublicKey } from '@solana/web3.js';

export interface RouteHop {
    poolId: string;
    poolType: string;
    reserves?: string[];
    userTokenIn?: string;
    userTokenOut?: string;
}

/**
 * Collect writable accounts from route for priority fee calculation
 */
export function collectWritableAccounts(hops: RouteHop[]): PublicKey[] {
    const accounts: Set<string> = new Set();

    for (const hop of hops) {
        // Pool account (usually writable for state updates)
        accounts.add(hop.poolId);

        // Reserve accounts
        if (hop.reserves) {
            hop.reserves.forEach(r => accounts.add(r));
        }

        // User token accounts
        if (hop.userTokenIn) accounts.add(hop.userTokenIn);
        if (hop.userTokenOut) accounts.add(hop.userTokenOut);
    }

    return Array.from(accounts).map(a => new PublicKey(a));
}

/**
 * Get key accounts that typically determine fee market
 * (just pools + reserves, not user accounts)
 */
export function collectPoolAccounts(hops: RouteHop[]): PublicKey[] {
    const accounts: Set<string> = new Set();

    for (const hop of hops) {
        accounts.add(hop.poolId);
        if (hop.reserves) {
            hop.reserves.forEach(r => accounts.add(r));
        }
    }

    return Array.from(accounts).map(a => new PublicKey(a));
}
```

### File: `src/execution/transactionBuilder.ts` (update)

```typescript
import { getPriorityFeeCalculator } from './priorityFee';
import { collectPoolAccounts } from './accountCollector';

async function buildTransaction(route: Route, tip: number, cuLimit: number): Promise<Transaction> {
    const instructions: TransactionInstruction[] = [];

    // 1. Get priority fee based on route's pool accounts
    const priorityFeeCalc = getPriorityFeeCalculator();
    let priorityFee = PRIORITY_FEE_MIN_MICROLAMPORTS;

    if (priorityFeeCalc) {
        const poolAccounts = collectPoolAccounts(route.hops);
        const feeData = await priorityFeeCalc.getPriorityFeeWithCap(poolAccounts);

        priorityFee = feeData.fee;

        // Log fee percentiles for monitoring
        console.log(
            `[PriorityFee] p50=${feeData.p50} p75=${feeData.p75} ` +
            `p90=${feeData.p90} p99=${feeData.p99} → using ${priorityFee}`
        );
    }

    // 2. Compute budget instructions
    instructions.push(
        ComputeBudgetProgram.setComputeUnitLimit({ units: cuLimit })
    );
    instructions.push(
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFee })
    );

    // 3. Rest of transaction...
    // ...

    return new Transaction().add(...instructions);
}
```

## Configuration

Update `.env`:

```bash
# Priority fee configuration
PRIORITY_FEE_TARGET_PERCENTILE=75      # p75 for normal, p90 for MEV-sensitive
PRIORITY_FEE_MIN_MICROLAMPORTS=1000    # Minimum fee
PRIORITY_FEE_MAX_MICROLAMPORTS=100000  # Maximum fee (cap)
PRIORITY_FEE_CACHE_TTL_MS=2000         # Cache per account set

# Alternative: if you want different configs for different route types
PRIORITY_FEE_PERCENTILE_NORMAL=75
PRIORITY_FEE_PERCENTILE_MEV=90
```

## Comparison: Old vs New

### Old Approach
```typescript
// Network-wide average, then multiply
const fees = await connection.getRecentPrioritizationFees();
const avgFee = fees.reduce((a, b) => a + b.prioritizationFee, 0) / fees.length;
const priorityFee = avgFee * PRIORITY_FEE_MULTIPLIER; // e.g., 1.2x
```

Problems:
- `fees` includes all transactions, not just those touching your pools
- Average is unstable (affected by outliers)
- Multiplier doesn't adapt to pool-specific fee markets

### New Approach
```typescript
// Pool-specific fees, percentile-based
const poolAccounts = collectPoolAccounts(route.hops);
const priorityFee = await priorityFeeCalc.getPriorityFee(poolAccounts);
```

Benefits:
- Fees specific to your pools' activity
- Percentile is stable (not affected by outliers)
- Adapts to each pool's fee market

## Edge Cases

### 1. No recent fee data
```typescript
// If no transactions touched these accounts recently
if (fees.length === 0) {
    return this.config.minMicroLamports;
}
```

### 2. Spike protection
```typescript
// Cap at p99 to avoid extreme outliers
targetFee = Math.min(targetFee, p99);
```

### 3. Very hot pools
```typescript
// If p90 is very high, consider if arb is still profitable
if (feeData.p90 > profitLamports * 0.1) {
    console.warn('[PriorityFee] High fee market, may impact profitability');
}
```

## Metrics

- `priority_fee_p50_avg` - Average p50 across routes
- `priority_fee_p75_avg` - Average p75
- `priority_fee_p90_avg` - Average p90
- `priority_fee_used_avg` - Average fee actually used
- `priority_fee_cache_hit_rate` - Cache effectiveness
- `priority_fee_vs_network_ratio` - Your fee vs network average

## Testing

1. Compare fees with and without accounts parameter
2. Test on hot pools (high activity) vs cold pools
3. Verify cache behavior
4. Test percentile calculation correctness
5. Monitor landing rate with new approach

## Notes on RPC Limits

- Maximum 128 accounts per query
- Response includes up to 150 slots of history
- Consider batching if route has many accounts
- Cache aggressively to reduce RPC calls
