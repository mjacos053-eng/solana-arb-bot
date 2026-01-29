import { Connection } from '@solana/web3.js';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import { getBroadcastConnections } from './txBroadcast';

export type RebroadcastConfig = {
    enabled: boolean;
    intervalMs: number;
    maxAttempts: number;
    useMultipleEndpoints: boolean;
    stopOnConfirm: boolean;
};

const DEFAULT_INTERVAL_MS = 400;
const DEFAULT_MAX_ATTEMPTS = 0;

const config: RebroadcastConfig = {
    enabled: parseBoolEnv(process.env.REBROADCAST_ENABLED, false),
    intervalMs: Math.max(50, Math.floor(parseNumberEnv(process.env.REBROADCAST_INTERVAL_MS, DEFAULT_INTERVAL_MS))),
    maxAttempts: Math.max(0, Math.floor(parseNumberEnv(process.env.REBROADCAST_MAX_ATTEMPTS, DEFAULT_MAX_ATTEMPTS))),
    useMultipleEndpoints: parseBoolEnv(process.env.REBROADCAST_USE_MULTIPLE_ENDPOINTS, true),
    stopOnConfirm: parseBoolEnv(process.env.REBROADCAST_STOP_ON_CONFIRM, true),
};

export function getRebroadcastConfig(): RebroadcastConfig {
    return config;
}

export function getRebroadcastConnections(primary: Connection, cfg: RebroadcastConfig): Connection[] {
    if (!cfg.useMultipleEndpoints) return [primary];
    return [primary, ...getBroadcastConnections(primary)];
}
