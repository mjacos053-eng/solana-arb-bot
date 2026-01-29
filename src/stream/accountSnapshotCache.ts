import { AccountSnapshot } from '../types';
import { parseNumberEnv } from '../utils/env';

const ACCOUNT_CACHE_MAX = parseNumberEnv(
    process.env.ACCOUNT_CACHE_MAX,
    parseNumberEnv(process.env.POOL_ACCOUNT_CACHE_MAX, 5000),
);

const accountCache = new Map<string, AccountSnapshot>();

export function updateAccountSnapshot(args: {
    account: string;
    data: Buffer;
    slot?: number;
    updatedAt?: number;
    owner?: string;
    lamports?: number;
    executable?: boolean;
}): void {
    const { account, data, slot, owner, lamports, executable } = args;
    const updatedAt = args.updatedAt ?? Date.now();
    accountCache.set(account, { data, slot, updatedAt, owner, lamports, executable });

    if (ACCOUNT_CACHE_MAX > 0 && accountCache.size > ACCOUNT_CACHE_MAX) {
        const entries = Array.from(accountCache.entries()).sort((a, b) => a[1].updatedAt - b[1].updatedAt);
        for (const [key] of entries) {
            accountCache.delete(key);
            if (accountCache.size <= ACCOUNT_CACHE_MAX) break;
        }
    }
}

export function getAccountSnapshot(account: string, maxAgeMs?: number): AccountSnapshot | null {
    const entry = accountCache.get(account);
    if (!entry) return null;
    if (typeof maxAgeMs === 'number' && maxAgeMs >= 0) {
        const age = Date.now() - entry.updatedAt;
        if (age > maxAgeMs) return null;
    }
    return entry;
}

export function getAccountSnapshots(accounts: string[], maxAgeMs?: number): Map<string, AccountSnapshot> {
    const results = new Map<string, AccountSnapshot>();
    for (const account of accounts) {
        const entry = getAccountSnapshot(account, maxAgeMs);
        if (entry) {
            results.set(account, entry);
        }
    }
    return results;
}

export function clearAccountSnapshotCache(): void {
    accountCache.clear();
}
