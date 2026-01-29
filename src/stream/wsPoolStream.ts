import { Connection, PublicKey } from '@solana/web3.js';
import { PoolUpdateStream } from './poolStreamTypes';
import { updatePoolAccountSnapshot } from './poolAccountCache';
import { recordSlotUpdate } from './slotTracker';

type WsCommitment = 'processed' | 'confirmed' | 'finalized';

class WebsocketPoolUpdateStream implements PoolUpdateStream {
    private readonly commitment: WsCommitment;
    private readonly maxAccounts: number;
    private readonly maxPerConnection: number;
    private readonly logEveryMs: number;
    private readonly httpUrl: string;
    private readonly wsUrl: string;
    private poolIds: string[] = [];
    private poolIdSet = new Set<string>();
    private updatedAt = new Map<string, number>();
    private connections: Connection[] = [];
    private subscriptionsByConnection: Map<string, number>[] = [];
    private active = false;
    private updateCount = 0;
    private lastLogAt = 0;

    constructor(args: {
        httpUrl: string;
        wsUrl: string;
        commitment: WsCommitment;
        maxAccounts: number;
        maxPerConnection: number;
        logEveryMs: number;
    }) {
        this.httpUrl = args.httpUrl;
        this.wsUrl = args.wsUrl;
        this.commitment = args.commitment;
        this.maxAccounts = Math.max(1, args.maxAccounts);
        this.maxPerConnection = Math.max(1, args.maxPerConnection);
        this.logEveryMs = Math.max(0, args.logEveryMs);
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
            console.warn('[WebSocket] No pool accounts to subscribe to.');
            return;
        }
        this.active = true;
        void this.subscribeAll();
    }

    stop(): void {
        this.active = false;
        void this.unsubscribeAll();
    }

    isActive(): boolean {
        return this.active;
    }

    private restart(): void {
        void this.unsubscribeAll().finally(() => {
            if (!this.active) return;
            void this.subscribeAll();
        });
    }

    private async subscribeAll(): Promise<void> {
        const poolIds = this.poolIds.slice(0, this.maxAccounts);
        if (poolIds.length < this.poolIds.length) {
            console.warn(`[WebSocket] Pool list capped at ${poolIds.length}/${this.poolIds.length}`);
        }
        const chunks = chunkArray(poolIds, this.maxPerConnection);
        console.log(`[WebSocket] Subscribing to ${poolIds.length} pools across ${chunks.length} connections`);

        this.ensureConnections(chunks.length);
        this.subscriptionsByConnection = chunks.map(() => new Map<string, number>());

        chunks.forEach((chunk, index) => {
            const connection = this.connections[index];
            const subscriptions = this.subscriptionsByConnection[index];
            for (const poolId of chunk) {
                try {
                    const pubkey = new PublicKey(poolId);
                    const subId = connection.onAccountChange(
                        pubkey,
                        (accountInfo, context) => this.handleUpdate(poolId, accountInfo, context),
                        this.commitment
                    );
                    subscriptions.set(poolId, subId);
                } catch (error: any) {
                    console.warn(`[WebSocket] Subscribe failed ${poolId.slice(0, 8)}...: ${error?.message || error}`);
                }
            }
        });
    }

    private async unsubscribeAll(): Promise<void> {
        const removals: Promise<void | null>[] = [];
        for (let i = 0; i < this.subscriptionsByConnection.length; i += 1) {
            const connection = this.connections[i];
            const subscriptions = this.subscriptionsByConnection[i];
            if (!connection || !subscriptions) continue;
            for (const subId of subscriptions.values()) {
                removals.push(connection.removeAccountChangeListener(subId).catch(() => null));
            }
        }
        this.subscriptionsByConnection = [];
        await Promise.all(removals);
    }

    private handleUpdate(
        poolId: string,
        accountInfo?: { data: Buffer | Uint8Array; owner?: PublicKey; lamports?: number; executable?: boolean },
        context?: { slot?: number },
    ): void {
        if (!this.poolIdSet.has(poolId)) return;
        this.updatedAt.set(poolId, Date.now());
        this.updateCount += 1;
        const slot = typeof context?.slot === 'number' ? context.slot : undefined;
        if (accountInfo?.data) {
            const dataBuffer = Buffer.isBuffer(accountInfo.data)
                ? accountInfo.data
                : Buffer.from(accountInfo.data);
            updatePoolAccountSnapshot({
                poolId,
                data: dataBuffer,
                slot,
                owner: accountInfo.owner?.toBase58(),
                lamports: accountInfo.lamports,
                executable: accountInfo.executable,
            });
        }
        recordSlotUpdate(slot);

        if (this.logEveryMs > 0) {
            const now = Date.now();
            if (now - this.lastLogAt >= this.logEveryMs) {
                console.log(`[WebSocket] Updates in last window: ${this.updateCount}`);
                this.updateCount = 0;
                this.lastLogAt = now;
            }
        }
    }

    private ensureConnections(target: number): void {
        while (this.connections.length < target) {
            this.connections.push(
                new Connection(this.httpUrl, {
                    commitment: this.commitment,
                    wsEndpoint: this.wsUrl,
                })
            );
        }
    }
}

export function createWebsocketPoolUpdateStream(args: {
    httpUrl: string;
    wsUrl: string;
    commitment: WsCommitment;
    maxAccounts: number;
    maxPerConnection: number;
    logEveryMs: number;
}): PoolUpdateStream {
    return new WebsocketPoolUpdateStream(args);
}

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
    if (chunkSize <= 0) return [items];
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
}
