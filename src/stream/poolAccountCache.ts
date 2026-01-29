import { PoolAccountSnapshot } from '../types';
import { clearAccountSnapshotCache, getAccountSnapshot, updateAccountSnapshot } from './accountSnapshotCache';

export function updatePoolAccountSnapshot(args: {
    poolId: string;
    data: Buffer;
    slot?: number;
    updatedAt?: number;
    owner?: string;
    lamports?: number;
    executable?: boolean;
}): void {
    updateAccountSnapshot({
        account: args.poolId,
        data: args.data,
        slot: args.slot,
        updatedAt: args.updatedAt,
        owner: args.owner,
        lamports: args.lamports,
        executable: args.executable,
    });
}

export function getPoolAccountSnapshot(poolId: string, maxAgeMs?: number): PoolAccountSnapshot | null {
    return getAccountSnapshot(poolId, maxAgeMs);
}

export function clearPoolAccountCache(): void {
    clearAccountSnapshotCache();
}
