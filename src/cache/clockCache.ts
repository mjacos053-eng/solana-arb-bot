import { SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { ClockLayout } from '@meteora-ag/dlmm';
import { parseNumberEnv } from '../utils/env';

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
const CLOCK_CACHE_MODE = (process.env.CLOCK_CACHE_MODE || 'slot').trim().toLowerCase();
const MAX_CLOCK_AGE_MS = Math.max(0, parseNumberEnv(process.env.CLOCK_CACHE_TTL_MS, 400));
const SLOT_DURATION_MS = Math.max(0, parseNumberEnv(process.env.CLOCK_SLOT_DURATION_MS, 400));

class ClockCache {
    private cache: ClockCacheEntry | null = null;
    private lastKnownSlot = 0;
    private readonly getAccountSnapshot: (key: string, maxAge: number | undefined) => any;
    private readonly useSlotMode: boolean;
    private readonly maxClockAgeMs: number;

    constructor(getAccountSnapshot: (key: string, maxAge: number | undefined) => any) {
        this.getAccountSnapshot = getAccountSnapshot;
        this.useSlotMode = CLOCK_CACHE_MODE !== 'ttl';
        this.maxClockAgeMs = MAX_CLOCK_AGE_MS;
    }

    onSlotUpdate(newSlot: number): void {
        if (!Number.isFinite(newSlot)) return;
        if (newSlot > this.lastKnownSlot) {
            this.lastKnownSlot = newSlot;
            if (this.useSlotMode && this.cache && this.cache.slot < newSlot) {
                this.cache = null;
            }
        }
    }

    getClock(): ClockState | null {
        const now = Date.now();
        const cached = this.cache;
        if (cached) {
            const age = now - cached.fetchedAt;
            const slotStale = this.useSlotMode && this.lastKnownSlot > cached.slot;
            const ttlExpired = this.maxClockAgeMs > 0 && age > this.maxClockAgeMs;
            if (!slotStale && !ttlExpired) {
                return cached.clock;
            }
        }

        const maxAge = this.maxClockAgeMs > 0 ? this.maxClockAgeMs : undefined;
        const snapshot = this.getAccountSnapshot(CLOCK_PUBKEY, maxAge);
        if (!snapshot?.data) {
            return cached ? cached.clock : null;
        }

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
            if (this.cache.slot > this.lastKnownSlot) {
                this.lastKnownSlot = this.cache.slot;
            }
            return clock;
        } catch {
            return cached ? cached.clock : null;
        }
    }

    getCurrentSlot(): number {
        return this.lastKnownSlot || (this.cache?.slot ?? 0);
    }

    getClockAgeMs(): number | null {
        if (!this.cache) return null;
        return Date.now() - this.cache.fetchedAt;
    }

    isFreshForMev(): boolean {
        if (!this.cache) return false;
        const age = Date.now() - this.cache.fetchedAt;
        if (this.useSlotMode && this.cache.slot < this.lastKnownSlot) {
            return false;
        }
        if (SLOT_DURATION_MS <= 0) return true;
        return age < SLOT_DURATION_MS;
    }
}

let clockCacheInstance: ClockCache | null = null;

export function initClockCache(getAccountSnapshot: (key: string, maxAge: number | undefined) => any): ClockCache {
    clockCacheInstance = new ClockCache(getAccountSnapshot);
    return clockCacheInstance;
}

export function getClockCache(): ClockCache | null {
    return clockCacheInstance;
}
