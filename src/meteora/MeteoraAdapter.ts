import BN from 'bn.js';
import Decimal from 'decimal.js';
import DLMM from '@meteora-ag/dlmm';
import { PublicKey, Connection } from '@solana/web3.js';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from '../types';
import { loadPools } from './meteoraPoolsLoader';
import { DexAdapter } from '../DexAdapter';
import { isExecutionQuiet } from '../utils';
import { createCachedConnection } from '../rpc/cachedConnection';
import { addMeteoraBlacklist, getMeteoraBlacklist, isMeteoraBlacklisted } from './meteoraBlacklist';

function toNumber(value: any): number | undefined {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'number') return value;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value.toNumber === 'function') return value.toNumber();
    if (typeof value.toString === 'function') {
        const parsed = Number(value.toString());
        return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
}

export class MeteoraAdapter extends DexAdapter {
    public name = 'Meteora';
    private pools: PoolInfo[] = [];
    private connection: Connection | null = null;
    private cachedConnection: Connection | null = null;
    private prefetchConnection: Connection | null = null;
    private initializedPromise: Promise<void> | null = null;
    private blacklistedPools = new Set<string>();

    constructor() {
        super();
    }

    public async init(apiUrl: string): Promise<void> {
        const connection = new Connection(apiUrl, 'processed');
        if (this.initializedPromise) {
            return this.initializedPromise;
        }

        this.initializedPromise = (async () => {
            try {
                this.connection = connection;
                this.cachedConnection = createCachedConnection(connection, { fallbackToRpc: false });
                this.prefetchConnection = createCachedConnection(connection, { fallbackToRpc: true });
                console.log('Meteora Adapter initialized successfully.');
            } catch (error) {
                console.error('Failed to initialize Meteora Adapter:', error);
                this.initializedPromise = null;
                throw error;
            }
        })();

        return this.initializedPromise;
    }

    public async getConnection(): Promise<Connection> {
        if (!this.connection || !this.initializedPromise) {
            throw new Error('Meteora Adapter has not been initialized. Call init() first with a Connection object.');
        }
        await this.initializedPromise;
        return this.cachedConnection ?? this.connection;
    }

    public async getPrefetchConnection(): Promise<Connection> {
        if (!this.connection || !this.initializedPromise) {
            throw new Error('Meteora Adapter has not been initialized. Call init() first with a Connection object.');
        }
        await this.initializedPromise;
        return this.prefetchConnection ?? this.connection;
    }

    public async loadAllPools() {
        this.pools = await loadPools();
        this.blacklistedPools = new Set(getMeteoraBlacklist());
    }

    public getAllPools() {
        return this.pools;
    }

    private shouldBlacklist(poolId: string, message: string): boolean {
        const lower = message.toLowerCase();
        if (lower.includes('lb pair account') && lower.includes('not found') && message.includes(poolId)) {
            return true;
        }
        if (lower.includes('not found') && message.includes(poolId)) {
            return true;
        }
        return false;
    }

    private blacklistPool(poolId: string, reason: string): void {
        if (this.blacklistedPools.has(poolId)) return;
        const added = addMeteoraBlacklist(poolId, reason);
        this.blacklistedPools.add(poolId);
        this.pools = this.pools.filter((pool) => pool.id !== poolId);
        if (added && !isExecutionQuiet()) {
            console.warn(`🚫 [Meteora] Blacklisted pool ${poolId}: ${reason}`);
        }
    }

    public async prepareSwapContext(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
        poolAccount?: PoolAccountSnapshot | null;
        allowRpc?: boolean;
    }): Promise<any> {
        try {
            const { poolId, inputMint, amountIn } = args;
            if (isMeteoraBlacklisted(poolId) || this.blacklistedPools.has(poolId)) {
                return null;
            }
            const connection = args.allowRpc ? await this.getPrefetchConnection() : await this.getConnection();

            // CRITICAL: Always fetch fresh pool data for accurate prices
            const dlmm = await DLMM.create(connection, new PublicKey(poolId));
            await dlmm.refetchStates();

            const swapForY = dlmm.tokenX.mint.address.toString() === inputMint;
            const binArrays = await dlmm.getBinArrayForSwap(swapForY, 8);
            const slippage = new BN(50);

            return {
                amountIn,
                swapForY,
                slippage,
                binArrays,
                dlmm,
            };

        } catch (e: any) {
            const message = e?.message ? String(e.message) : String(e);
            if (this.shouldBlacklist(args.poolId, message)) {
                this.blacklistPool(args.poolId, message);
            }
            if (!isExecutionQuiet()) {
                console.warn(`❌ prepareSwapContext error (Meteora): ${args.poolId} ${message}`);
            }
            return null;
        }
    }

    public simulateWithContext(
        context: any,
        poolId: string,
        inputMint: string,
        amountIn: BN,
        typePool?: string,
    ): SimulateSwapResult {
        try {
            const { dlmm, swapForY, slippage, binArrays } = context;
            const quote = dlmm.swapQuote(
                amountIn,
                swapForY,
                slippage,
                binArrays,
            );

            const tokenXMint = dlmm.tokenX?.mint;
            const tokenYMint = dlmm.tokenY?.mint;
            const tokenXAddress = tokenXMint?.address?.toString();
            const tokenYAddress = tokenYMint?.address?.toString();
            if (!tokenXAddress || !tokenYAddress) {
                throw new Error('Missing DLMM mint data');
            }
            const isInputX = inputMint === tokenXAddress;
            const inputDecimals = isInputX ? tokenXMint.decimals : tokenYMint.decimals;
            const outputDecimals = isInputX ? tokenYMint.decimals : tokenXMint.decimals;
            if (!Number.isFinite(inputDecimals) || !Number.isFinite(outputDecimals)) {
                throw new Error('Invalid DLMM mint decimals');
            }

            const amountInDecimal = new Decimal(amountIn.toString())
                .div(new Decimal(10).pow(inputDecimals));
            const amountOutDecimal = new Decimal(quote.outAmount.toString())
                .div(new Decimal(10).pow(outputDecimals));
            if (amountInDecimal.lte(0) || amountOutDecimal.lte(0)) {
                throw new Error('Invalid DLMM quote amounts');
            }
            const executionPrice = new BN(amountOutDecimal.div(amountInDecimal).mul(1e9).toFixed(0));
            const activeBinId = toNumber(dlmm?.lbPair?.activeId);

            return {
                expectedOut: quote.outAmount,
                executionPrice,
                feeAmount: quote.fee,
                activeBinId,
            };
        } catch (e: any) {
            const msg = e.message?.slice(0, 100) || String(e).slice(0, 100);
            if (!isExecutionQuiet()) {
                console.warn(`⚠️ simulateWithContext error (Meteora): ${msg}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }

    public async simulateSwap(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
    }): Promise<SimulateSwapResult> {
        const { poolId, inputMint, amountIn } = args;
        try {
            const connection = await this.getConnection(); // Get the initialized connection
            const dlmm = await DLMM.create(connection, new PublicKey(poolId));
            await dlmm.refetchStates();

            const swapForY = dlmm.tokenX.mint.address.toString() === inputMint;
            const binArrays = await dlmm.getBinArrayForSwap(swapForY, 4);
            const slippage = new BN(5); // 0.5% slippage = 5 bps

            const quote = dlmm.swapQuote(
                amountIn,
                swapForY,
                slippage,
                binArrays
            );

            const tokenXMint = dlmm.tokenX?.mint;
            const tokenYMint = dlmm.tokenY?.mint;
            const tokenXAddress = tokenXMint?.address?.toString();
            const tokenYAddress = tokenYMint?.address?.toString();
            if (!tokenXAddress || !tokenYAddress) {
                throw new Error('Missing DLMM mint data');
            }
            const isInputX = inputMint === tokenXAddress;
            const inputDecimals = isInputX ? tokenXMint.decimals : tokenYMint.decimals;
            const outputDecimals = isInputX ? tokenYMint.decimals : tokenXMint.decimals;
            if (!Number.isFinite(inputDecimals) || !Number.isFinite(outputDecimals)) {
                throw new Error('Invalid DLMM mint decimals');
            }
            const amountInDecimal = new Decimal(amountIn.toString())
                .div(new Decimal(10).pow(inputDecimals));
            const amountOutDecimal = new Decimal(quote.outAmount.toString())
                .div(new Decimal(10).pow(outputDecimals));
            if (amountInDecimal.lte(0) || amountOutDecimal.lte(0)) {
                throw new Error('Invalid DLMM quote amounts');
            }
            const executionPrice = new BN(amountOutDecimal.div(amountInDecimal).mul(1e9).toFixed(0));
            const activeBinId = toNumber(dlmm?.lbPair?.activeId);

            return {
                expectedOut: quote.outAmount,
                executionPrice,
                feeAmount: quote.fee,
                activeBinId,
            };
        } catch (e: any) {
            if (!isExecutionQuiet()) {
                console.warn(`❌ simulateSwap error (Meteora): ${poolId} ${e.message}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }
}
