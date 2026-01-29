import { BlockhashWithExpiryBlockHeight, Commitment, Connection } from '@solana/web3.js';

type CachedBlockhashEntry = {
    value?: BlockhashWithExpiryBlockHeight;
    timestamp: number;
    promise?: Promise<BlockhashWithExpiryBlockHeight>;
};

const blockhashCache = new WeakMap<Connection, CachedBlockhashEntry>();

export async function getLatestBlockhashCached(
    connection: Connection,
    commitment: Commitment = 'confirmed',
    ttlMs = 300
): Promise<BlockhashWithExpiryBlockHeight> {
    if (ttlMs <= 0) {
        return connection.getLatestBlockhash(commitment);
    }

    const now = Date.now();
    const cached = blockhashCache.get(connection);
    if (cached?.value && now - cached.timestamp <= ttlMs) {
        return cached.value;
    }

    if (cached?.promise) {
        return cached.promise;
    }

    const promise = connection.getLatestBlockhash(commitment)
        .then((value) => {
            blockhashCache.set(connection, { value, timestamp: Date.now() });
            return value;
        })
        .catch((error) => {
            const existing = blockhashCache.get(connection);
            if (existing?.value) {
                blockhashCache.set(connection, { value: existing.value, timestamp: existing.timestamp });
            } else {
                blockhashCache.delete(connection);
            }
            throw error;
        });

    blockhashCache.set(connection, {
        value: cached?.value,
        timestamp: cached?.timestamp ?? 0,
        promise,
    });

    return promise;
}
