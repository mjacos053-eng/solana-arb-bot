import { getClockCache } from '../cache/clockCache';

export function recordSlotUpdate(slot?: number): void {
    if (typeof slot !== 'number' || !Number.isFinite(slot)) return;
    const clockCache = getClockCache();
    if (clockCache) {
        clockCache.onSlotUpdate(slot);
    }
}
