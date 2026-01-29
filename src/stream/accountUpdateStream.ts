import { AccountUpdateStream } from './accountStreamTypes';
import { createLaserAccountUpdateStream } from './laserAccountStream';
import { createWebsocketAccountUpdateStream } from './wsAccountStream';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

type WsCommitment = 'processed' | 'confirmed' | 'finalized';

function parseCommitmentString(value: string | undefined): WsCommitment {
    const normalized = (value || '').trim().toLowerCase();
    switch (normalized) {
        case 'confirmed':
            return 'confirmed';
        case 'finalized':
            return 'finalized';
        default:
            return 'processed';
    }
}

export function createAccountUpdateStream(accounts: string[]): AccountUpdateStream | null {
    const enabled = parseBoolEnv(process.env.ACCOUNT_STREAM_ENABLED, false);
    if (!enabled) return null;

    const mode = (process.env.ACCOUNT_STREAM_MODE || 'laser').trim().toLowerCase();
    if (mode === 'laser' || mode === 'laserstream') {
        const stream = createLaserAccountUpdateStream({
            endpoint: process.env.HELIUS_LASERSTREAM_URL?.trim()
                || process.env.LASERSTREAM_GRPC_URL?.trim()
                || process.env.YELLOWSTONE_GRPC_URL?.trim(),
            apiKey: process.env.HELIUS_LASERSTREAM_X_TOKEN?.trim()
                || process.env.LASERSTREAM_X_TOKEN?.trim()
                || process.env.YELLOWSTONE_GRPC_X_TOKEN?.trim()
                || process.env.HELIUS_API_KEY?.trim(),
            commitment: parseCommitmentString(process.env.ACCOUNT_STREAM_COMMITMENT),
            maxAccounts: parseNumberEnv(process.env.ACCOUNT_STREAM_MAX_ACCOUNTS_PER_STREAM, 2000),
            logEveryMs: parseNumberEnv(process.env.ACCOUNT_STREAM_LOG_EVERY_MS, 60000),
        });
        if (stream) {
            stream.updateAccounts(accounts);
            stream.start();
            return stream;
        }
        console.warn('[LaserStream] Falling back to WebSocket account stream');
    }

    const wsUrl = process.env.ACCOUNT_STREAM_WS_URL?.trim()
        || process.env.POOL_STREAM_WS_URL?.trim();
    if (!wsUrl) {
        console.warn('[WebSocket] ACCOUNT_STREAM_ENABLED=true but ACCOUNT_STREAM_WS_URL is missing');
        return null;
    }
    const httpUrl =
        process.env.ACCOUNT_STREAM_HTTP_URL?.trim()
        || process.env.POOL_STREAM_HTTP_URL?.trim()
        || process.env.HELIUS_RPC_URL?.trim()
        || process.env.SOLANA_RPC_URL?.trim()
        || 'https://api.mainnet-beta.solana.com';

    const stream = createWebsocketAccountUpdateStream({
        httpUrl,
        wsUrl,
        commitment: parseCommitmentString(process.env.ACCOUNT_STREAM_COMMITMENT),
        maxAccounts: parseNumberEnv(process.env.ACCOUNT_STREAM_MAX_ACCOUNTS_PER_STREAM, 2000),
        maxPerConnection: parseNumberEnv(process.env.ACCOUNT_STREAM_WS_PER_CONNECTION, 100),
        logEveryMs: parseNumberEnv(process.env.ACCOUNT_STREAM_LOG_EVERY_MS, 60000),
    });
    stream.updateAccounts(accounts);
    stream.start();
    return stream;
}
