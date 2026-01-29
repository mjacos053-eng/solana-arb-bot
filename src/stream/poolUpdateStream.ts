import bs58 from 'bs58';
import Client, { CommitmentLevel } from '@triton-one/yellowstone-grpc';
import dns from 'dns';
import { PoolUpdateStream } from './poolStreamTypes';
import { createWebsocketPoolUpdateStream } from './wsPoolStream';
import { createLaserPoolUpdateStream } from './laserPoolStream';
import { updatePoolAccountSnapshot } from './poolAccountCache';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

export type { PoolUpdateStream } from './poolStreamTypes';

type PoolUpdateStreamOptions = {
    grpcUrl: string;
    xToken?: string;
    commitment: CommitmentLevel;
    maxAccountsPerStream: number;
    reconnectMs: number;
    logEveryMs: number;
};

let dnsOrderConfigured = false;
type WsCommitment = 'processed' | 'confirmed' | 'finalized';

function parseCommitmentEnv(value: string | undefined): CommitmentLevel {
    const normalized = (value || '').trim().toLowerCase();
    switch (normalized) {
        case 'processed':
            return CommitmentLevel.PROCESSED;
        case 'confirmed':
            return CommitmentLevel.CONFIRMED;
        case 'finalized':
            return CommitmentLevel.FINALIZED;
        default:
            return CommitmentLevel.PROCESSED;
    }
}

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

function normalizeGrpcUrl(value: string | undefined): string | undefined {
    if (!value) return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith('grpc+tls://')) {
        return `https://${trimmed.slice('grpc+tls://'.length)}`;
    }
    if (trimmed.startsWith('grpcs://')) {
        return `https://${trimmed.slice('grpcs://'.length)}`;
    }
    return trimmed;
}

function resolveGrpcUrl(): string | undefined {
    return normalizeGrpcUrl(
        process.env.HELIUS_LASERSTREAM_URL?.trim()
        || process.env.LASERSTREAM_GRPC_URL?.trim()
        || process.env.YELLOWSTONE_GRPC_URL?.trim()
    );
}

function resolveGrpcToken(): string | undefined {
    const token = process.env.HELIUS_LASERSTREAM_X_TOKEN?.trim()
        || process.env.LASERSTREAM_X_TOKEN?.trim()
        || process.env.YELLOWSTONE_GRPC_X_TOKEN?.trim()
        || process.env.HELIUS_API_KEY?.trim();
    return token && token.length > 0 ? token : undefined;
}

function maybeForceIpv4(): void {
    if (dnsOrderConfigured) return;
    dnsOrderConfigured = true;
    const forceIpv4 = parseBoolEnv(process.env.POOL_STREAM_FORCE_IPV4, true);
    if (!forceIpv4) return;
    if (typeof dns.setDefaultResultOrder === 'function') {
        dns.setDefaultResultOrder('ipv4first');
    }
}

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
    if (chunkSize <= 0) return [items];
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
}

function toBase58(pubkey: Uint8Array | Buffer | string): string {
    if (typeof pubkey === 'string') return pubkey;
    return bs58.encode(Buffer.from(pubkey));
}

function decodeAccountData(value: any): Buffer | null {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (Array.isArray(value)) {
        if (value.length === 2 && typeof value[0] === 'string') {
            const encoding = (value[1] || 'base64').toString().toLowerCase();
            if (encoding === 'base64') return Buffer.from(value[0], 'base64');
            if (encoding === 'base58') return Buffer.from(bs58.decode(value[0]));
        }
        if (value.every((entry) => typeof entry === 'number')) {
            return Buffer.from(value);
        }
    }
    if (typeof value === 'string') {
        return Buffer.from(value, 'base64');
    }
    if (typeof value === 'object') {
        const dataField = (value as any).data;
        const encodingField = (value as any).encoding;
        if (Array.isArray(dataField)) {
            return decodeAccountData(dataField);
        }
        if (typeof dataField === 'string') {
            const encoding = (encodingField || 'base64').toString().toLowerCase();
            if (encoding === 'base64') return Buffer.from(dataField, 'base64');
            if (encoding === 'base58') return Buffer.from(bs58.decode(dataField));
        }
    }
    return null;
}

function extractAccountData(data: any): Buffer | null {
    const candidates = [
        data?.account?.account?.data,
        data?.account?.data,
        data?.data,
    ];
    for (const candidate of candidates) {
        const buffer = decodeAccountData(candidate);
        if (buffer) return buffer;
    }
    return null;
}

function extractSlot(data: any): number | undefined {
    const candidate = data?.account?.slot ?? data?.account?.account?.slot ?? data?.slot;
    if (typeof candidate === 'number') return candidate;
    if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
        return Number(candidate);
    }
    return undefined;
}

function extractOwner(data: any): string | undefined {
    const candidate = data?.account?.account?.owner ?? data?.account?.owner ?? data?.owner;
    if (typeof candidate === 'string') return candidate;
    if (candidate && typeof candidate === 'object' && typeof (candidate as any).toBase58 === 'function') {
        return (candidate as any).toBase58();
    }
    return undefined;
}

function extractLamports(data: any): number | undefined {
    const candidate = data?.account?.account?.lamports ?? data?.account?.lamports ?? data?.lamports;
    if (typeof candidate === 'number') return candidate;
    if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
        return Number(candidate);
    }
    return undefined;
}

function extractExecutable(data: any): boolean | undefined {
    const candidate = data?.account?.account?.executable ?? data?.account?.executable ?? data?.executable;
    return typeof candidate === 'boolean' ? candidate : undefined;
}

class YellowstonePoolUpdateStream implements PoolUpdateStream {
    private readonly client: Client;
    private readonly commitment: CommitmentLevel;
    private readonly maxAccountsPerStream: number;
    private readonly reconnectMs: number;
    private readonly logEveryMs: number;
    private streams: any[] = [];
    private poolIds: string[] = [];
    private poolIdSet = new Set<string>();
    private updatedAt = new Map<string, number>();
    private active = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private updateCount = 0;
    private lastLogAt = 0;

    constructor(options: PoolUpdateStreamOptions) {
        this.client = new Client(options.grpcUrl, options.xToken, undefined);
        this.commitment = options.commitment;
        this.maxAccountsPerStream = Math.max(1, options.maxAccountsPerStream);
        this.reconnectMs = Math.max(1000, options.reconnectMs);
        this.logEveryMs = Math.max(0, options.logEveryMs);
    }

    updatePools(poolIds: string[]): void {
        const unique = Array.from(new Set(poolIds));
        this.poolIds = unique;
        this.poolIdSet = new Set(unique);
        if (!this.active) return;
        this.restart();
    }

    consumeUpdatedPools(ttlMs: number): Set<string> {
        const now = Date.now();
        const maxAge = Math.max(0, ttlMs);
        const updated = new Set<string>();

        for (const [poolId, timestamp] of this.updatedAt) {
            if (maxAge === 0 || now - timestamp <= maxAge) {
                updated.add(poolId);
            } else {
                this.updatedAt.delete(poolId);
            }
        }

        return updated;
    }

    start(): void {
        if (this.active) return;
        if (this.poolIds.length === 0) {
            console.warn('[Geyser] No pool accounts to subscribe to.');
            return;
        }
        this.active = true;
        void this.openStreams();
    }

    stop(): void {
        this.active = false;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        this.closeStreams();
    }

    isActive(): boolean {
        return this.active;
    }

    private restart(): void {
        this.closeStreams();
        if (!this.active) return;
        void this.openStreams();
    }

    private scheduleReconnect(): void {
        if (!this.active || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (!this.active) return;
            this.restart();
        }, this.reconnectMs);
    }

    private closeStreams(): void {
        for (const stream of this.streams) {
            stream.removeAllListeners?.();
            stream.cancel?.();
            stream.end?.();
        }
        this.streams = [];
    }

    private async openStreams(): Promise<void> {
        const chunks = chunkArray(this.poolIds, this.maxAccountsPerStream);
        console.log(`[Geyser] Subscribing to ${this.poolIds.length} pools across ${chunks.length} stream(s)`);

        for (const chunk of chunks) {
            let stream: any;
            try {
                stream = await this.client.subscribe();
            } catch (error: any) {
                console.warn(`[Geyser] Subscribe failed: ${error?.message || error}`);
                this.scheduleReconnect();
                continue;
            }
            stream.on('data', (data: any) => this.handleUpdate(data));
            stream.on('error', (error: any) => {
                console.warn(`[Geyser] Stream error: ${error?.message || error}`);
                this.scheduleReconnect();
            });
            stream.on('end', () => {
                console.warn('[Geyser] Stream ended');
                this.scheduleReconnect();
            });

            stream.write({
                accounts: {
                    pools: {
                        account: chunk,
                        owner: [],
                        filters: [],
                    },
                },
                slots: {},
                transactions: {},
                transactionsStatus: {},
                blocks: {},
                blocksMeta: {},
                entry: {},
                accountsDataSlice: [],
                commitment: this.commitment,
            });

            this.streams.push(stream);
        }
    }

    private handleUpdate(data: any): void {
        const accountUpdate = data?.account;
        const pubkey = accountUpdate?.account?.pubkey ?? accountUpdate?.pubkey;
        if (!pubkey) return;
        const poolId = toBase58(pubkey);
        if (!this.poolIdSet.has(poolId)) return;

        this.updatedAt.set(poolId, Date.now());
        this.updateCount += 1;
        const accountData = extractAccountData(data);
        if (accountData) {
            updatePoolAccountSnapshot({
                poolId,
                data: accountData,
                slot: extractSlot(data),
                owner: extractOwner(data),
                lamports: extractLamports(data),
                executable: extractExecutable(data),
            });
        }

        if (this.logEveryMs > 0) {
            const now = Date.now();
            if (now - this.lastLogAt >= this.logEveryMs) {
                console.log(`[Geyser] Updates in last window: ${this.updateCount}`);
                this.updateCount = 0;
                this.lastLogAt = now;
            }
        }
    }
}

export function createPoolUpdateStream(poolIds: string[]): PoolUpdateStream | null {
    const enabled = parseBoolEnv(process.env.POOL_STREAM_ENABLED, false);
    if (!enabled) return null;

    const mode = (process.env.POOL_STREAM_MODE || 'grpc').trim().toLowerCase();
    if (mode === 'laser' || mode === 'laserstream') {
        const laserStream = createLaserPoolUpdateStream({
            endpoint: process.env.HELIUS_LASERSTREAM_URL?.trim()
                || process.env.LASERSTREAM_GRPC_URL?.trim()
                || process.env.YELLOWSTONE_GRPC_URL?.trim(),
            apiKey: process.env.HELIUS_LASERSTREAM_X_TOKEN?.trim()
                || process.env.LASERSTREAM_X_TOKEN?.trim()
                || process.env.YELLOWSTONE_GRPC_X_TOKEN?.trim()
                || process.env.HELIUS_API_KEY?.trim(),
            commitment: parseCommitmentString(process.env.POOL_STREAM_COMMITMENT),
            maxAccounts: parseNumberEnv(process.env.POOL_STREAM_MAX_ACCOUNTS_PER_STREAM, 1000),
            logEveryMs: parseNumberEnv(process.env.POOL_STREAM_LOG_EVERY_MS, 60000),
        });
        if (laserStream) {
            laserStream.updatePools(poolIds);
            laserStream.start();
            return laserStream;
        }
        console.warn('[LaserStream] Falling back to gRPC stream');
    }
    if (mode === 'ws' || mode === 'websocket') {
        const wsUrl = process.env.POOL_STREAM_WS_URL?.trim();
        if (!wsUrl) {
            console.warn('[WebSocket] POOL_STREAM_ENABLED=true but POOL_STREAM_WS_URL is missing');
            return null;
        }
        const httpUrl =
            process.env.POOL_STREAM_HTTP_URL?.trim() ||
            process.env.HELIUS_RPC_URL?.trim() ||
            process.env.SOLANA_RPC_URL?.trim() ||
            'https://api.mainnet-beta.solana.com';

        const stream = createWebsocketPoolUpdateStream({
            httpUrl,
            wsUrl,
            commitment: parseCommitmentString(process.env.POOL_STREAM_COMMITMENT),
            maxAccounts: parseNumberEnv(process.env.POOL_STREAM_MAX_ACCOUNTS_PER_STREAM, 1000),
            maxPerConnection: parseNumberEnv(process.env.POOL_STREAM_WS_PER_CONNECTION, 100),
            logEveryMs: parseNumberEnv(process.env.POOL_STREAM_LOG_EVERY_MS, 60000),
        });
        stream.updatePools(poolIds);
        stream.start();
        return stream;
    }

    const grpcUrl = resolveGrpcUrl();
    if (!grpcUrl) {
        console.warn('[Geyser] POOL_STREAM_ENABLED=true but gRPC URL is missing (HELIUS_LASERSTREAM_URL/YELLOWSTONE_GRPC_URL)');
        return null;
    }
    const grpcToken = resolveGrpcToken();
    if (!grpcToken) {
        console.warn('[Geyser] gRPC x-token missing (HELIUS_LASERSTREAM_X_TOKEN/YELLOWSTONE_GRPC_X_TOKEN/HELIUS_API_KEY)');
    }

    maybeForceIpv4();

    const options: PoolUpdateStreamOptions = {
        grpcUrl,
        xToken: grpcToken,
        commitment: parseCommitmentEnv(process.env.POOL_STREAM_COMMITMENT),
        maxAccountsPerStream: parseNumberEnv(process.env.POOL_STREAM_MAX_ACCOUNTS_PER_STREAM, 1000),
        reconnectMs: parseNumberEnv(process.env.POOL_STREAM_RECONNECT_MS, 5000),
        logEveryMs: parseNumberEnv(process.env.POOL_STREAM_LOG_EVERY_MS, 60000),
    };

    const stream = new YellowstonePoolUpdateStream(options);
    stream.updatePools(poolIds);
    stream.start();
    return stream;
}
