import { Connection, PublicKey } from '@solana/web3.js';
import { AccountUpdateStream } from './accountStreamTypes';
import { updateAccountSnapshot } from './accountSnapshotCache';
import { recordSlotUpdate } from './slotTracker';

type WsCommitment = 'processed' | 'confirmed' | 'finalized';

class WebsocketAccountUpdateStream implements AccountUpdateStream {
    private readonly commitment: WsCommitment;
    private readonly maxAccounts: number;
    private readonly maxPerConnection: number;
    private readonly logEveryMs: number;
    private readonly httpUrl: string;
    private readonly wsUrl: string;
    private accounts: string[] = [];
    private accountSet = new Set<string>();
    private updatedAt = new Map<string, number>();
    private connections: Connection[] = [];
    private subscriptionsByConnection: Map<string, number>[] = [];
    private active = false;
    private updateCount = 0;
    private lastLogAt = 0;
    private listeners = new Set<(account: string) => void>();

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
            console.warn('[WebSocket] No accounts to subscribe to.');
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
        const accounts = this.accounts.slice(0, this.maxAccounts);
        if (accounts.length < this.accounts.length) {
            console.warn(`[WebSocket] Account list capped at ${accounts.length}/${this.accounts.length}`);
        }
        const chunks = chunkArray(accounts, this.maxPerConnection);
        console.log(`[WebSocket] Subscribing to ${accounts.length} accounts across ${chunks.length} connections`);

        this.ensureConnections(chunks.length);
        this.subscriptionsByConnection = chunks.map(() => new Map<string, number>());

        chunks.forEach((chunk, index) => {
            const connection = this.connections[index];
            const subscriptions = this.subscriptionsByConnection[index];
            for (const account of chunk) {
                try {
                    const pubkey = new PublicKey(account);
                    const subId = connection.onAccountChange(
                        pubkey,
                        (accountInfo, context) => this.handleUpdate(account, accountInfo, context),
                        this.commitment,
                    );
                    subscriptions.set(account, subId);
                } catch (error: any) {
                    console.warn(`[WebSocket] Subscribe failed ${account.slice(0, 8)}...: ${error?.message || error}`);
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
        account: string,
        accountInfo?: { data: Buffer | Uint8Array; owner?: PublicKey; lamports?: number; executable?: boolean },
        context?: { slot?: number },
    ): void {
        if (!this.accountSet.has(account)) return;
        this.updatedAt.set(account, Date.now());
        this.updateCount += 1;
        const slot = typeof context?.slot === 'number' ? context.slot : undefined;
        if (accountInfo?.data) {
            const dataBuffer = Buffer.isBuffer(accountInfo.data)
                ? accountInfo.data
                : Buffer.from(accountInfo.data);
            updateAccountSnapshot({
                account,
                data: dataBuffer,
                slot,
                owner: accountInfo.owner?.toBase58(),
                lamports: accountInfo.lamports,
                executable: accountInfo.executable,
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
                        console.warn(`[WebSocket] Update listener failed: ${message}`);
                    }
                });
            }
        }

        if (this.logEveryMs > 0) {
            const now = Date.now();
            if (now - this.lastLogAt >= this.logEveryMs) {
                console.log(`[WebSocket] Account updates in last window: ${this.updateCount}`);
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
                }),
            );
        }
    }
}

export function createWebsocketAccountUpdateStream(args: {
    httpUrl: string;
    wsUrl: string;
    commitment: WsCommitment;
    maxAccounts: number;
    maxPerConnection: number;
    logEveryMs: number;
}): AccountUpdateStream {
    return new WebsocketAccountUpdateStream(args);
}

function chunkArray<T>(items: T[], chunkSize: number): T[][] {
    if (chunkSize <= 0) return [items];
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += chunkSize) {
        chunks.push(items.slice(i, i + chunkSize));
    }
    return chunks;
}
