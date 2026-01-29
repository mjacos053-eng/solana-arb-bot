import { Connection } from '@solana/web3.js';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

const WARMUP_ENABLED = parseBoolEnv(process.env.HELIUS_WARMUP_ENABLED, false);
const WARMUP_INTERVAL_MS = Math.max(250, parseNumberEnv(process.env.HELIUS_WARMUP_INTERVAL_MS, 1000));

export function startRpcWarmup(connection: Connection, label: string): void {
    if (!WARMUP_ENABLED || WARMUP_INTERVAL_MS <= 0) return;

    const interval = setInterval(async () => {
        try {
            const rpc = connection as Connection & { getHealth?: () => Promise<string> };
            if (typeof rpc.getHealth === 'function') {
                await rpc.getHealth();
            } else {
                await connection.getSlot('processed');
            }
        } catch (error: any) {
            const message = error?.message ? String(error.message) : String(error);
            console.warn(`⚠️ [RPC] Warmup ${label} failed: ${message}`);
        }
    }, WARMUP_INTERVAL_MS);

    if (typeof interval.unref === 'function') {
        interval.unref();
    }
}
