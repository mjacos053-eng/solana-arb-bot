import { Connection, PublicKey } from '@solana/web3.js';
import { updateAccountSnapshot, getAccountSnapshot } from './accountSnapshotCache';
import { parseNumberEnv } from '../utils/env';

const PREFETCH_BATCH_SIZE = Math.max(1, parseNumberEnv(process.env.ACCOUNT_PREFETCH_BATCH_SIZE, 100));
const PREFETCH_CONCURRENCY = Math.max(1, parseNumberEnv(process.env.ACCOUNT_PREFETCH_CONCURRENCY, 4));

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
    if (chunkSize <= 0) return [items];
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
}

export async function prefetchAccounts(args: {
    connection: Connection;
    accounts: string[];
    skipCached?: boolean;
    maxAgeMs?: number;
}): Promise<void> {
    const { connection, maxAgeMs } = args;
    const unique = Array.from(new Set(args.accounts));
    if (unique.length === 0) return;

    const targets = args.skipCached
        ? unique.filter((account) => !getAccountSnapshot(account, maxAgeMs))
        : unique;
    if (targets.length === 0) return;

    const batches = chunkArray(targets, PREFETCH_BATCH_SIZE);
    for (let i = 0; i < batches.length; i += PREFETCH_CONCURRENCY) {
        const slice = batches.slice(i, i + PREFETCH_CONCURRENCY);
        await Promise.allSettled(slice.map(async (batch) => {
            const keys = batch.map((account) => new PublicKey(account));
            const infos = await connection.getMultipleAccountsInfo(keys, 'processed');
            infos.forEach((info, index) => {
                if (!info) return;
                updateAccountSnapshot({
                    account: keys[index].toBase58(),
                    data: info.data,
                    owner: info.owner?.toBase58(),
                    lamports: info.lamports,
                    executable: info.executable,
                });
            });
        }));
    }
}
