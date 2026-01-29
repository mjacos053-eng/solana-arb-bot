# 09. Clock Cache by Slot for DLMM Dynamic Fee

## Problem

Current Clock sysvar cache uses fixed 500ms TTL, but:
- DLMM dynamic fee depends on time between swaps (filter period `t_f`, decay period `t_d`)
- 500ms cache can cross threshold boundaries causing different fee calculation
- Stale Clock = wrong volatility accumulator = wrong fee estimate

## Solution

Cache Clock by slot instead of fixed TTL:
- Update Clock when slot changes
- For MEV/arb: TTL ≤ ~300-400ms or slot-triggered refresh
- Add fee margin for tight-margin arbs

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                  Current (TTL-based)                        │
│  Clock cached → 500ms TTL → may cross fee threshold         │
└─────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                  New (Slot-based)                           │
│  Clock cached → update on slot change → accurate fee       │
│  + LaserStream slot subscription for instant updates        │
└─────────────────────────────────────────────────────────────┘
```

## Implementation Details

### File: `src/cache/clockCache.ts` (new file)

```typescript
import { PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { ClockLayout } from '@meteora-ag/dlmm';

export interface ClockState {
    slot: bigint;
    epochStartTimestamp: bigint;
    epoch: bigint;
    leaderScheduleEpoch: bigint;
    unixTimestamp: bigint;
}

interface ClockCacheEntry {
    clock: ClockState;
    slot: number;
    fetchedAt: number;
}

const CLOCK_PUBKEY = SYSVAR_CLOCK_PUBKEY.toBase58();
const MAX_CLOCK_AGE_MS = 400; // Fallback TTL if slot tracking fails
const SLOT_DURATION_MS = 400; // ~400ms per slot

class ClockCache {
    private cache: ClockCacheEntry | null = null;
    private lastKnownSlot: number = 0;
    private getAccountSnapshot: (key: string, maxAge: number) => any;

    constructor(getAccountSnapshot: (key: string, maxAge: number) => any) {
        this.getAccountSnapshot = getAccountSnapshot;
    }

    /**
     * Called when we receive a slot update from LaserStream/WebSocket
     */
    onSlotUpdate(newSlot: number): void {
        if (newSlot > this.lastKnownSlot) {
            this.lastKnownSlot = newSlot;
            // Invalidate cache if slot changed
            if (this.cache && this.cache.slot < newSlot) {
                this.cache = null;
            }
        }
    }

    /**
     * Get Clock state, refreshing if slot changed or TTL expired
     */
    getClock(): ClockState | null {
        const now = Date.now();

        // Check if cache is valid
        if (this.cache) {
            const age = now - this.cache.fetchedAt;
            const slotStale = this.lastKnownSlot > this.cache.slot;
            const ttlExpired = age > MAX_CLOCK_AGE_MS;

            if (!slotStale && !ttlExpired) {
                return this.cache.clock;
            }
        }

        // Fetch fresh Clock
        const snapshot = this.getAccountSnapshot(CLOCK_PUBKEY, 0); // Always fresh
        if (!snapshot?.data) return null;

        try {
            const decoded = ClockLayout.decode(snapshot.data);
            const clock: ClockState = {
                slot: decoded.slot,
                epochStartTimestamp: decoded.epochStartTimestamp,
                epoch: decoded.epoch,
                leaderScheduleEpoch: decoded.leaderScheduleEpoch,
                unixTimestamp: decoded.unixTimestamp,
            };

            this.cache = {
                clock,
                slot: Number(decoded.slot),
                fetchedAt: now,
            };

            return clock;
        } catch {
            return null;
        }
    }

    /**
     * Get current slot (for fee margin calculations)
     */
    getCurrentSlot(): number {
        return this.lastKnownSlot || (this.cache?.slot ?? 0);
    }

    /**
     * Check if Clock data is fresh enough for MEV-sensitive operations
     */
    isFreshForMev(): boolean {
        if (!this.cache) return false;
        const age = Date.now() - this.cache.fetchedAt;
        return age < SLOT_DURATION_MS && this.cache.slot >= this.lastKnownSlot;
    }
}

// Singleton instance
let clockCacheInstance: ClockCache | null = null;

export function initClockCache(
    getAccountSnapshot: (key: string, maxAge: number) => any
): ClockCache {
    clockCacheInstance = new ClockCache(getAccountSnapshot);
    return clockCacheInstance;
}

export function getClockCache(): ClockCache | null {
    return clockCacheInstance;
}
```

### File: `src/stream/slotTracker.ts` (new or update existing)

```typescript
import { getClockCache } from '../cache/clockCache';

/**
 * Hook into LaserStream/WebSocket to track slot updates
 */
export function setupSlotTracking(stream: any): void {
    // Option 1: Subscribe to slot updates
    stream.onSlotUpdate?.((slot: number) => {
        const clockCache = getClockCache();
        if (clockCache) {
            clockCache.onSlotUpdate(slot);
        }
    });

    // Option 2: Extract slot from account updates
    stream.onAccountUpdate?.((update: { slot: number }) => {
        const clockCache = getClockCache();
        if (clockCache && update.slot) {
            clockCache.onSlotUpdate(update.slot);
        }
    });
}
```

### File: `src/quote/meteoraDlmm.ts` (update)

```typescript
import { getClockCache, ClockState } from '../cache/clockCache';

// In quote function:
export function createMeteoraDlmmQuoter(): LocalQuoter {
    return {
        // ...
        quote: async (request: LocalQuoteRequest): Promise<LocalQuoteResult | null> => {
            // ... existing code ...

            // Get Clock with slot-aware caching
            let clock: ClockState | null = null;
            const clockCache = getClockCache();

            if (clockCache) {
                clock = clockCache.getClock();

                // For MEV-sensitive arb, check freshness
                if (clock && !clockCache.isFreshForMev()) {
                    // Add fee margin for potentially stale Clock
                    // This will be applied to the final quote
                }
            } else {
                // Fallback: direct fetch
                const clockSnapshot = request.getAccountSnapshot(
                    SYSVAR_CLOCK_PUBKEY.toBase58(),
                    MAX_CLOCK_AGE_MS
                );
                if (clockSnapshot?.data) {
                    try {
                        clock = ClockLayout.decode(clockSnapshot.data);
                    } catch {
                        return null;
                    }
                }
            }

            if (!clock) return null;

            // ... rest of quote logic ...
        },
    };
}
```

### File: `src/quote/feeMargin.ts` (new file)

```typescript
import BN from 'bn.js';

/**
 * DLMM dynamic fee depends on volatility which depends on time.
 * When Clock is potentially stale, add safety margin to fee estimate.
 */

interface FeeMarginParams {
    baseFee: BN;
    variableFee: BN;
    clockAgeSec: number;
    isVolatilePool: boolean; // High recent activity
}

const CLOCK_STALE_THRESHOLD_SEC = 0.5; // 500ms
const VOLATILE_FEE_MARGIN_BPS = 10; // 0.1% extra for volatile pools
const STALE_CLOCK_FEE_MARGIN_BPS = 5; // 0.05% extra for stale clock

export function calculateFeeWithMargin(params: FeeMarginParams): BN {
    const { baseFee, variableFee, clockAgeSec, isVolatilePool } = params;

    let totalFee = baseFee.add(variableFee);

    // Add margin for stale Clock
    if (clockAgeSec > CLOCK_STALE_THRESHOLD_SEC) {
        const margin = totalFee.muln(STALE_CLOCK_FEE_MARGIN_BPS).divn(10000);
        totalFee = totalFee.add(margin);
    }

    // Add extra margin for volatile pools
    if (isVolatilePool) {
        const margin = totalFee.muln(VOLATILE_FEE_MARGIN_BPS).divn(10000);
        totalFee = totalFee.add(margin);
    }

    return totalFee;
}

/**
 * Check if pool is in volatile state based on recent activity
 */
export function isPoolVolatile(
    lastSwapSlot: number,
    currentSlot: number,
    filterPeriodSlots: number = 3 // ~1.2 seconds
): boolean {
    return (currentSlot - lastSwapSlot) < filterPeriodSlots;
}
```

## Configuration

Update `.env`:

```bash
# Clock cache settings
CLOCK_CACHE_MODE=slot              # 'slot' or 'ttl'
CLOCK_CACHE_TTL_MS=400             # Fallback TTL (reduced from 500)
CLOCK_STALE_FEE_MARGIN_BPS=5       # Extra fee margin for stale clock
CLOCK_VOLATILE_FEE_MARGIN_BPS=10   # Extra margin for volatile pools
```

## Integration with LaserStream

If using Helius LaserStream, slot updates come with each account update:

```typescript
// In laserstream handler
laserStream.on('accountUpdate', (update) => {
    const { account, slot } = update;

    // Update slot tracker
    clockCache.onSlotUpdate(slot);

    // Process account update...
});
```

## Testing

1. Log Clock fetch frequency - should see slot-triggered refreshes
2. Compare fee estimates with fresh vs 500ms stale Clock
3. Test on volatile pool during high activity
4. Verify fee margins are applied correctly

## Metrics

- `clock_cache_hit_rate` - Cache hit rate
- `clock_cache_slot_invalidations` - Invalidations due to slot change
- `clock_age_at_quote_ms` - Age of Clock data when quote is made
- `fee_margin_applied_count` - How often stale clock margin is added
