interface RouteActivity {
    poolId: string;
    lastSeenMs: number;
    competitorCount: number;
}

const routeActivity = new Map<string, RouteActivity>();
const ACTIVITY_WINDOW_MS = 5000;
const COMPETITIVE_THRESHOLD = 2;

export function isCompetitiveRoute(poolIds: string[]): boolean {
    const now = Date.now();
    for (const poolId of poolIds) {
        const activity = routeActivity.get(poolId);
        if (!activity) continue;
        if (now - activity.lastSeenMs < ACTIVITY_WINDOW_MS && activity.competitorCount >= COMPETITIVE_THRESHOLD) {
            return true;
        }
    }
    return false;
}

export function recordRouteAttempt(poolIds: string[]): void {
    const now = Date.now();
    for (const poolId of poolIds) {
        const existing = routeActivity.get(poolId);
        if (existing && now - existing.lastSeenMs < ACTIVITY_WINDOW_MS) {
            existing.lastSeenMs = now;
            existing.competitorCount += 1;
        } else {
            routeActivity.set(poolId, {
                poolId,
                lastSeenMs: now,
                competitorCount: 1,
            });
        }
    }
}

export function recordCompetitorActivity(poolIds: string[]): void {
    const now = Date.now();
    for (const poolId of poolIds) {
        const existing = routeActivity.get(poolId);
        if (existing) {
            existing.lastSeenMs = now;
            existing.competitorCount += 1;
        } else {
            routeActivity.set(poolId, {
                poolId,
                lastSeenMs: now,
                competitorCount: 1,
            });
        }
    }
}

export function cleanupActivityRecords(): void {
    const now = Date.now();
    for (const [poolId, activity] of routeActivity) {
        if (now - activity.lastSeenMs > ACTIVITY_WINDOW_MS * 2) {
            routeActivity.delete(poolId);
        }
    }
}
