import { AccountInfo, Commitment, Connection, PublicKey, SystemProgram } from '@solana/web3.js';
import { getAccountSnapshot, updateAccountSnapshot } from '../stream/accountSnapshotCache';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

type CachedConnectionOptions = {
    maxAgeMs?: number;
    fallbackToRpc?: boolean;
    staleMaxMs?: number;
};

const DEFAULT_MAX_AGE_MS = parseNumberEnv(process.env.ACCOUNT_CACHE_TTL_MS, 0);
const DEFAULT_STRICT = parseBoolEnv(process.env.ACCOUNT_CACHE_STRICT, true);
const DEFAULT_STALE_MAX_MS = parseNumberEnv(
    process.env.ACCOUNT_CACHE_STALE_MAX_MS,
    DEFAULT_MAX_AGE_MS > 0 ? Math.max(DEFAULT_MAX_AGE_MS, 30000) : 0,
);

function snapshotToAccountInfo(pubkey: PublicKey, snapshot: ReturnType<typeof getAccountSnapshot>): AccountInfo<Buffer> | null {
    if (!snapshot) return null;
    const owner = snapshot.owner ? new PublicKey(snapshot.owner) : SystemProgram.programId;
    return {
        data: snapshot.data,
        executable: snapshot.executable ?? false,
        lamports: snapshot.lamports ?? 0,
        owner,
        rentEpoch: 0,
    };
}

function storeAccountInfo(pubkey: PublicKey, info: AccountInfo<Buffer> | null): void {
    if (!info) return;
    updateAccountSnapshot({
        account: pubkey.toBase58(),
        data: info.data,
        owner: info.owner?.toBase58(),
        lamports: info.lamports,
        executable: info.executable,
    });
}

export function createCachedConnection(connection: Connection, options?: CachedConnectionOptions): Connection {
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const staleMaxMs = options?.staleMaxMs ?? DEFAULT_STALE_MAX_MS;
    const fallbackToRpc = options?.fallbackToRpc ?? !DEFAULT_STRICT;

    const cached = Object.create(connection) as Connection;

    cached.getAccountInfo = async (pubkey: PublicKey, commitment?: Commitment) => {
        const snapshot = getAccountSnapshot(pubkey.toBase58(), maxAgeMs);
        if (snapshot) {
            return snapshotToAccountInfo(pubkey, snapshot);
        }
        if (staleMaxMs > maxAgeMs) {
            const staleSnapshot = getAccountSnapshot(pubkey.toBase58(), staleMaxMs);
            if (staleSnapshot) {
                return snapshotToAccountInfo(pubkey, staleSnapshot);
            }
        }
        if (!fallbackToRpc) return null;
        const info = await connection.getAccountInfo(pubkey, commitment);
        storeAccountInfo(pubkey, info);
        return info;
    };

    cached.getMultipleAccountsInfo = async (pubkeys: PublicKey[], commitmentOrConfig?: Commitment | any) => {
        const results: Array<AccountInfo<Buffer> | null> = new Array(pubkeys.length).fill(null);
        const missing: { index: number; pubkey: PublicKey }[] = [];
        for (let i = 0; i < pubkeys.length; i += 1) {
            const snapshot = getAccountSnapshot(pubkeys[i].toBase58(), maxAgeMs);
            const info = snapshotToAccountInfo(pubkeys[i], snapshot);
            if (info) {
                results[i] = info;
                continue;
            }
            if (staleMaxMs > maxAgeMs) {
                const staleSnapshot = getAccountSnapshot(pubkeys[i].toBase58(), staleMaxMs);
                const staleInfo = snapshotToAccountInfo(pubkeys[i], staleSnapshot);
                if (staleInfo) {
                    results[i] = staleInfo;
                    continue;
                }
            }
            missing.push({ index: i, pubkey: pubkeys[i] });
        }
        if (missing.length === 0 || !fallbackToRpc) {
            return results;
        }
        const missingKeys = missing.map((item) => item.pubkey);
        const fetched = await connection.getMultipleAccountsInfo(missingKeys, commitmentOrConfig);
        fetched.forEach((info, idx) => {
            const entry = missing[idx];
            if (!entry) return;
            results[entry.index] = info;
            storeAccountInfo(entry.pubkey, info);
        });
        return results;
    };

    return cached;
}
