type CacheLogger = (message: string) => void;

type CachedFetcherOptions = {
    name?: string;
    debug?: boolean;
    log?: CacheLogger;
};

type CacheSnapshot<T> = {
    value: T | null;
    fetchedAt: number | null;
    ageMs: number | null;
    fresh: boolean;
};

type CachedFetcher<T> = {
    get: () => Promise<T>;
    refresh: () => Promise<T>;
    invalidate: () => void;
    snapshot: () => CacheSnapshot<T>;
};

export function createCachedFetcher<T>(
    ttlMs: number,
    fetcher: () => Promise<T>,
    options: CachedFetcherOptions = {}
): CachedFetcher<T> {
    let cachedValue: T | null = null;
    let fetchedAt = 0;
    let inflight: Promise<T> | null = null;

    const debug = options.debug === true;
    const log = options.log ?? console.log;
    const prefix = options.name ? `[Cache:${options.name}]` : '[Cache]';

    function logDebug(message: string): void {
        if (!debug) return;
        log(`${prefix} ${message}`);
    }

    function snapshot(): CacheSnapshot<T> {
        if (cachedValue === null || fetchedAt === 0) {
            return { value: null, fetchedAt: null, ageMs: null, fresh: false };
        }
        const now = Date.now();
        const ageMs = now - fetchedAt;
        const fresh = ttlMs > 0 && ageMs < ttlMs;
        return { value: cachedValue, fetchedAt, ageMs, fresh };
    }

    async function refresh(): Promise<T> {
        if (inflight) return inflight;
        inflight = (async () => {
            const next = await fetcher();
            cachedValue = next;
            fetchedAt = Date.now();
            logDebug('refresh success');
            return next;
        })().catch((error: any) => {
            logDebug(`refresh failed: ${error?.message || error}`);
            if (cachedValue !== null) {
                return cachedValue;
            }
            throw error;
        }).finally(() => {
            inflight = null;
        });
        return inflight;
    }

    async function get(): Promise<T> {
        const now = Date.now();
        if (cachedValue !== null && ttlMs > 0) {
            const ageMs = now - fetchedAt;
            if (ageMs < ttlMs) {
                logDebug('hit fresh');
                return cachedValue;
            }
            logDebug('hit stale (refreshing)');
            void refresh();
            return cachedValue;
        }

        logDebug('miss (fetching)');
        return refresh();
    }

    function invalidate(): void {
        cachedValue = null;
        fetchedAt = 0;
        inflight = null;
        logDebug('invalidated');
    }

    return { get, refresh, invalidate, snapshot };
}
