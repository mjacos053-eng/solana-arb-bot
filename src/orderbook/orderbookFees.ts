import fs from 'fs';
import path from 'path';
import BN from 'bn.js';
import { Connection, PublicKey } from '@solana/web3.js';
import { MarketState } from '@ellipsis-labs/phoenix-sdk';
import { Market as SerumMarket } from '@project-serum/serum';
import { PoolInfo } from '../types';

type FeeCache = {
    updatedAt: number;
    fees: Record<string, number>;
};

const DEFAULT_FEE_CACHE_TTL_HOURS = 24 * 7;
const CACHE_TTL_MS = (Number(process.env.DEX_FEE_CACHE_TTL_HOURS) || DEFAULT_FEE_CACHE_TTL_HOURS) * 60 * 60 * 1000;

function readCache(cacheFile: string): FeeCache | null {
    if (!fs.existsSync(cacheFile)) return null;
    try {
        return JSON.parse(fs.readFileSync(cacheFile, 'utf-8')) as FeeCache;
    } catch (error) {
        return null;
    }
}

function isCacheValid(cache: FeeCache): boolean {
    return Date.now() - cache.updatedAt < CACHE_TTL_MS;
}

function writeCache(cacheFile: string, fees: Record<string, number>): void {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const payload: FeeCache = {
        updatedAt: Date.now(),
        fees,
    };
    fs.writeFileSync(cacheFile, JSON.stringify(payload, null, 2), 'utf-8');
}

function toNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    if (typeof value === 'object' && value !== null) {
        const maybeBn = value as BN;
        if (typeof maybeBn.toNumber === 'function') {
            try {
                return maybeBn.toNumber();
            } catch (error) {
                return null;
            }
        }
    }
    return null;
}

async function applyFeeCache(
    pools: PoolInfo[],
    cacheFile: string,
    fetcher: (pool: PoolInfo) => Promise<number | null>
): Promise<void> {
    const cache = readCache(cacheFile);
    if (cache && isCacheValid(cache)) {
        for (const pool of pools) {
            const feeBps = cache.fees[pool.id];
            if (feeBps !== undefined) {
                pool.feeRate = feeBps / 10000;
            }
        }
        return;
    }

    const fees: Record<string, number> = {};
    const batchSize = 8;

    for (let i = 0; i < pools.length; i += batchSize) {
        const batch = pools.slice(i, i + batchSize);
        const results = await Promise.all(
            batch.map(async (pool) => {
                try {
                    const feeBps = await fetcher(pool);
                    if (feeBps !== null && Number.isFinite(feeBps)) {
                        return { id: pool.id, feeBps };
                    }
                } catch (error) {
                    return null;
                }
                return null;
            })
        );

        for (const result of results) {
            if (!result) continue;
            fees[result.id] = result.feeBps;
            const pool = pools.find((p) => p.id === result.id);
            if (pool) {
                pool.feeRate = result.feeBps / 10000;
            }
        }
    }

    if (Object.keys(fees).length > 0) {
        writeCache(cacheFile, fees);
    } else if (cache) {
        for (const pool of pools) {
            const feeBps = cache.fees[pool.id];
            if (feeBps !== undefined) {
                pool.feeRate = feeBps / 10000;
            }
        }
    }
}

export async function applyPhoenixFees(
    connection: Connection,
    pools: PoolInfo[],
    cacheFile: string
): Promise<void> {
    await applyFeeCache(pools, cacheFile, async (pool) => {
        const address = new PublicKey(pool.id);
        const state = await MarketState.loadFromAddress({ connection, address });
        return toNumber(state.data.takerFeeBps);
    });
}

export async function applyOpenbookFees(
    connection: Connection,
    pools: PoolInfo[],
    cacheFile: string,
    programIdFallback?: string
): Promise<void> {
    await applyFeeCache(pools, cacheFile, async (pool) => {
        const programId = pool.programId || programIdFallback;
        if (!programId) return null;

        const accountInfo = await connection.getAccountInfo(new PublicKey(pool.id));
        if (!accountInfo) return null;

        const layout = SerumMarket.getLayout(new PublicKey(programId));
        const decoded = layout.decode(accountInfo.data);
        return toNumber(decoded.feeRateBps);
    });
}
