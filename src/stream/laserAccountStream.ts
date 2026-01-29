import bs58 from 'bs58';
import { AccountUpdateStream } from './accountStreamTypes';
import { updateAccountSnapshot } from './accountSnapshotCache';
import { recordSlotUpdate } from './slotTracker';
import { parseNumberEnv } from '../utils/env';

type LaserstreamModule = {
    subscribe: (
        config: { apiKey: string; endpoint: string },
        request: Record<string, unknown>,
        onData: (data: any) => void | Promise<void>,
        onError: (error: any) => void | Promise<void>
    ) => Promise<any>;
    CommitmentLevel?: Record<string, unknown>;
};

type Commitment = 'processed' | 'confirmed' | 'finalized';

const DEFAULT_MAX_DATA_BYTES = 512 * 1024;
const LASERSTREAM_MAX_DATA_BYTES = Math.max(0, parseNumberEnv(process.env.LASERSTREAM_MAX_DATA_BYTES, DEFAULT_MAX_DATA_BYTES));
const MAX_BASE58_LENGTH = LASERSTREAM_MAX_DATA_BYTES > 0
    ? Math.ceil(LASERSTREAM_MAX_DATA_BYTES * 1.5)
    : 0;

async function loadLaserstreamModule(): Promise<LaserstreamModule | null> {
    try {
        const mod = await import('helius-laserstream');
        return (mod as any).default || (mod as any);
    } catch (error: any) {
        const message = error?.message ? String(error.message) : String(error);
        console.warn(`⚠️ [LaserStream] SDK import failed: ${message}`);
        return null;
    }
}

function withinDataLimit(size: number): boolean {
    return LASERSTREAM_MAX_DATA_BYTES <= 0 || size <= LASERSTREAM_MAX_DATA_BYTES;
}

function safeBufferFromBase64(value: string): Buffer | null {
    if (!value) return null;
    const estimated = Math.floor((value.length * 3) / 4);
    if (!withinDataLimit(estimated)) return null;
    const buffer = Buffer.from(value, 'base64');
    return withinDataLimit(buffer.length) ? buffer : null;
}

function safeBufferFromBase58(value: string): Buffer | null {
    if (!value) return null;
    if (MAX_BASE58_LENGTH > 0 && value.length > MAX_BASE58_LENGTH) return null;
    try {
        const decoded = bs58.decode(value);
        if (!withinDataLimit(decoded.length)) return null;
        return Buffer.from(decoded);
    } catch {
        return null;
    }
}

function toBase58(value: unknown): string | null {
    if (!value) return null;
    if (typeof value === 'string') return value;
    const asAny = value as { toBase58?: () => string };
    if (asAny && typeof asAny.toBase58 === 'function') return asAny.toBase58();
    if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
        return bs58.encode(Buffer.from(value as Uint8Array));
    }
    return null;
}

function extractPubkey(data: any): string | null {
    const candidates = [
        data?.account?.account?.pubkey,
        data?.account?.pubkey,
        data?.account?.key,
        data?.account?.address,
        data?.pubkey,
    ];
    for (const candidate of candidates) {
        const value = toBase58(candidate);
        if (value) return value;
    }
    return null;
}

function decodeAccountData(value: any): Buffer | null {
    if (!value) return null;
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value);
    if (Array.isArray(value)) {
        if (value.length === 2 && typeof value[0] === 'string') {
            const encoding = (value[1] || 'base64').toString().toLowerCase();
            if (encoding === 'base64') return safeBufferFromBase64(value[0]);
            if (encoding === 'base58') return safeBufferFromBase58(value[0]);
        }
        if (value.every((entry) => typeof entry === 'number')) {
            if (!withinDataLimit(value.length)) return null;
            return Buffer.from(value);
        }
    }
    if (typeof value === 'string') {
        return safeBufferFromBase64(value);
    }
    if (typeof value === 'object') {
        const dataField = (value as any).data;
        const encodingField = (value as any).encoding;
        if (Array.isArray(dataField)) {
            return decodeAccountData(dataField);
        }
        if (typeof dataField === 'string') {
            const encoding = (encodingField || 'base64').toString().toLowerCase();
            if (encoding === 'base64') return safeBufferFromBase64(dataField);
            if (encoding === 'base58') return safeBufferFromBase58(dataField);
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
    const candidate = data?.account?.slot ?? data?.slot ?? data?.context?.slot;
    if (typeof candidate === 'number') return candidate;
    if (typeof candidate === 'string' && /^\d+$/.test(candidate)) {
        return Number(candidate);
    }
    return undefined;
}

function extractOwner(data: any): string | undefined {
    const candidate = data?.account?.account?.owner ?? data?.account?.owner ?? data?.owner;
    const value = toBase58(candidate);
    return value || undefined;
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

function resolveCommitment(module: LaserstreamModule, commitment: Commitment): unknown {
    const levels = module.CommitmentLevel ?? {};
    switch (commitment) {
        case 'confirmed':
            return (levels as any).CONFIRMED ?? (levels as any).Confirmed ?? 'confirmed';
        case 'finalized':
            return (levels as any).FINALIZED ?? (levels as any).Finalized ?? 'finalized';
        default:
            return (levels as any).PROCESSED ?? (levels as any).Processed ?? 'processed';
    }
}

class LaserAccountUpdateStream implements AccountUpdateStream {
    private modulePromise: Promise<LaserstreamModule | null> | null;
    private readonly endpoint: string;
    private readonly apiKey: string;
    private readonly commitment: Commitment;
    private readonly maxAccounts: number;
    private readonly logEveryMs: number;
    private accounts: string[] = [];
    private accountSet = new Set<string>();
    private updatedAt = new Map<string, number>();
    private active = false;
    private updateCount = 0;
    private lastLogAt = 0;
    private unsubscribes: Array<() => void> = [];
    private listeners = new Set<(account: string) => void>();

    constructor(args: {
        endpoint: string;
        apiKey: string;
        commitment: Commitment;
        maxAccounts: number;
        logEveryMs: number;
        modulePromise: Promise<LaserstreamModule | null>;
    }) {
        this.modulePromise = args.modulePromise;
        this.endpoint = args.endpoint;
        this.apiKey = args.apiKey;
        this.commitment = args.commitment;
        this.maxAccounts = Math.max(1, args.maxAccounts);
        this.logEveryMs = Math.max(0, args.logEveryMs);
    }

    updateAccounts(accounts: string[]): void {
        const unique = Array.from(new Set(accounts));
        this.accounts = unique;
        this.accountSet = new Set(unique);
        if (!this.active) return;
        this.restart();
    }

    consumeUpdatedAccounts(ttlMs: number): Set<string> {
        const now = Date.now();
        const maxAge = Math.max(0, ttlMs);
        const updated = new Set<string>();

        for (const [account, timestamp] of this.updatedAt) {
            if (maxAge === 0 || now - timestamp <= maxAge) {
                updated.add(account);
            } else {
                this.updatedAt.delete(account);
            }
        }

        return updated;
    }

    onUpdate(listener: (account: string) => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    start(): void {
        if (this.active) return;
        if (this.accounts.length === 0) {
            console.warn('[LaserStream] No accounts to subscribe to.');
            return;
        }
        this.active = true;
        void this.openStream();
    }

    stop(): void {
        this.active = false;
        this.closeStreams();
    }

    isActive(): boolean {
        return this.active;
    }

    private restart(): void {
        this.closeStreams();
        if (!this.active) return;
        void this.openStream();
    }

    private closeStreams(): void {
        for (const unsubscribe of this.unsubscribes) {
            try {
                unsubscribe();
            } catch {
                // Ignore close errors
            }
        }
        this.unsubscribes = [];
    }

    private async openStream(): Promise<void> {
        const module = await this.modulePromise;
        if (!module) {
            console.warn('[LaserStream] SDK not available, skipping stream');
            return;
        }

        const chunks = chunkArray(this.accounts, this.maxAccounts);
        if (chunks.length > 1) {
            console.log(`[LaserStream] Subscribing to ${this.accounts.length} accounts across ${chunks.length} streams`);
        }

        for (const chunk of chunks) {
            if (chunk.length === 0) continue;
            const request = {
                accounts: {
                    client: {
                        accountInclude: chunk,
                        accountExclude: [],
                        accountRequired: [],
                    },
                },
                commitment: resolveCommitment(module, this.commitment),
                slots: {},
                transactions: {},
                transactionsStatus: {},
                blocks: {},
                blocksMeta: {},
                entry: {},
                accountsDataSlice: [],
            };

            try {
                const result = await module.subscribe(
                    {
                        apiKey: this.apiKey,
                        endpoint: this.endpoint,
                    },
                    request,
                    (data: any) => this.handleUpdate(data),
                    (error: any) => this.handleError(error),
                );

                if (typeof result === 'function') {
                    this.unsubscribes.push(result);
                } else if (result && typeof result.close === 'function') {
                    this.unsubscribes.push(() => result.close());
                }
            } catch (error: any) {
                const message = error?.message ? String(error.message) : String(error);
                console.warn(`[LaserStream] Subscribe failed: ${message}`);
            }
        }

        console.log(`[LaserStream] Subscribed to ${this.accounts.length} accounts`);
    }

    private handleUpdate(data: any): void {
        const account = extractPubkey(data);
        if (!account || !this.accountSet.has(account)) return;

        this.updatedAt.set(account, Date.now());
        this.updateCount += 1;
        const accountData = extractAccountData(data);
        const slot = extractSlot(data);
        if (accountData) {
            updateAccountSnapshot({
                account,
                data: accountData,
                slot,
                owner: extractOwner(data),
                lamports: extractLamports(data),
                executable: extractExecutable(data),
            });
        }
        recordSlotUpdate(slot);

        if (this.listeners.size > 0) {
            for (const listener of this.listeners) {
                Promise.resolve().then(() => {
                    try {
                        listener(account);
                    } catch (error: any) {
                        const message = error?.message ? String(error.message) : String(error);
                        console.warn(`[LaserStream] Update listener failed: ${message}`);
                    }
                });
            }
        }

        if (this.logEveryMs > 0) {
            const now = Date.now();
            if (now - this.lastLogAt >= this.logEveryMs) {
                console.log(`[LaserStream] Account updates in last window: ${this.updateCount}`);
                this.updateCount = 0;
                this.lastLogAt = now;
            }
        }
    }

    private handleError(error: any): void {
        const message = error?.message ? String(error.message) : String(error);
        console.warn(`[LaserStream] Stream error: ${message}`);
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

export function createLaserAccountUpdateStream(args: {
    endpoint: string | undefined;
    apiKey: string | undefined;
    commitment: Commitment;
    maxAccounts: number;
    logEveryMs: number;
}): AccountUpdateStream | null {
    if (!args.endpoint) {
        console.warn('[LaserStream] Missing endpoint (HELIUS_LASERSTREAM_URL)');
        return null;
    }
    if (!args.apiKey) {
        console.warn('[LaserStream] Missing API key (HELIUS_LASERSTREAM_X_TOKEN)');
        return null;
    }

    let modulePromise: Promise<LaserstreamModule | null>;
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require('helius-laserstream') as LaserstreamModule;
        modulePromise = Promise.resolve(mod);
    } catch (error: any) {
        const message = error?.message ? String(error.message) : String(error);
        if (message.includes('ERR_REQUIRE_ESM')) {
            modulePromise = loadLaserstreamModule();
        } else {
            console.warn(`⚠️ [LaserStream] SDK not available: ${message}`);
            return null;
        }
    }

    return new LaserAccountUpdateStream({
        endpoint: args.endpoint,
        apiKey: args.apiKey,
        commitment: args.commitment,
        maxAccounts: args.maxAccounts,
        logEveryMs: args.logEveryMs,
        modulePromise,
    });
}
