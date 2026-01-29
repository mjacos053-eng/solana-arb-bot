import fs from 'fs';
import path from 'path';

type MeteoraBlacklistEntry = {
    poolId: string;
    reason?: string;
    ts?: string;
};

const DEFAULT_BLACKLIST_PATH = path.resolve(__dirname, '../../data/meteora_pool_blacklist.json');
const BLACKLIST_PATH = (process.env.METEORA_BLACKLIST_FILE || '').trim() || DEFAULT_BLACKLIST_PATH;

let cachedEntries: MeteoraBlacklistEntry[] | null = null;
let cachedSet: Set<string> | null = null;

function normalizeEntry(entry: any): MeteoraBlacklistEntry | null {
    if (!entry) return null;
    if (typeof entry === 'string') {
        return { poolId: entry };
    }
    if (typeof entry === 'object' && typeof entry.poolId === 'string') {
        return {
            poolId: entry.poolId,
            reason: typeof entry.reason === 'string' ? entry.reason : undefined,
            ts: typeof entry.ts === 'string' ? entry.ts : undefined,
        };
    }
    return null;
}

function loadEntries(): MeteoraBlacklistEntry[] {
    if (cachedEntries) return cachedEntries;
    if (!fs.existsSync(BLACKLIST_PATH)) {
        cachedEntries = [];
        cachedSet = new Set();
        return cachedEntries;
    }
    try {
        const raw = fs.readFileSync(BLACKLIST_PATH, 'utf-8');
        const data = JSON.parse(raw);
        if (Array.isArray(data)) {
            const entries = data
                .map((entry) => normalizeEntry(entry))
                .filter((entry): entry is MeteoraBlacklistEntry => !!entry);
            cachedEntries = entries;
            cachedSet = new Set(entries.map((entry) => entry.poolId));
            return entries;
        }
    } catch {
        // Ignore malformed file; start fresh
    }
    cachedEntries = [];
    cachedSet = new Set();
    return cachedEntries;
}

function persistEntries(entries: MeteoraBlacklistEntry[]): void {
    fs.mkdirSync(path.dirname(BLACKLIST_PATH), { recursive: true });
    fs.writeFileSync(BLACKLIST_PATH, JSON.stringify(entries, null, 2), 'utf-8');
}

export function getMeteoraBlacklist(): Set<string> {
    if (!cachedSet) {
        loadEntries();
    }
    return cachedSet ?? new Set<string>();
}

export function isMeteoraBlacklisted(poolId: string): boolean {
    return getMeteoraBlacklist().has(poolId);
}

export function addMeteoraBlacklist(poolId: string, reason?: string): boolean {
    const entries = loadEntries();
    const set = cachedSet ?? new Set<string>();
    if (set.has(poolId)) {
        return false;
    }
    const entry: MeteoraBlacklistEntry = {
        poolId,
        reason,
        ts: new Date().toISOString(),
    };
    entries.push(entry);
    set.add(poolId);
    cachedEntries = entries;
    cachedSet = set;
    persistEntries(entries);
    return true;
}
