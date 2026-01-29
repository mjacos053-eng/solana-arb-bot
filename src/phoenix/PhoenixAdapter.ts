import { Connection, PublicKey } from '@solana/web3.js';
import { DexAdapter } from '../DexAdapter';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from '../types';
import BN from 'bn.js';
import path from 'path';
import { loadOrderbookPools } from '../orderbook/orderbookPoolsLoader';
import { applyPhoenixFees } from '../orderbook/orderbookFees';
import { isExecutionQuiet, simulateSwapByOrderbook } from '../utils';
import { MarketState } from '@ellipsis-labs/phoenix-sdk';

const CACHE_FILE = path.join(__dirname, '../../data/phoenix_pools.json');
const FEE_CACHE_FILE = path.join(__dirname, '../../data/phoenix_fees.json');
const DEFAULT_SOURCE_FILE = path.join(__dirname, '../../data/phoenix_pools_source.json');
const PRICE_CACHE_TTL_MS = Number.isFinite(Number(process.env.ORDERBOOK_PRICE_TTL_MS))
    ? Number(process.env.ORDERBOOK_PRICE_TTL_MS)
    : 5000;
const MARKET_STATE_TTL_MS = Number.isFinite(Number(process.env.PHOENIX_MARKET_TTL_MS))
    ? Number(process.env.PHOENIX_MARKET_TTL_MS)
    : PRICE_CACHE_TTL_MS;
const DEFAULT_FEE_BPS = Number.isFinite(Number(process.env.FIXED_DEX_FEE_BPS))
    ? Number(process.env.FIXED_DEX_FEE_BPS)
    : 25;
const ORDERBOOK_DEPTH_LEVELS = Number.isFinite(Number(process.env.ORDERBOOK_DEPTH_LEVELS))
    ? Math.max(1, Number(process.env.ORDERBOOK_DEPTH_LEVELS))
    : 5;

export class PhoenixAdapter extends DexAdapter {
    name = 'Phoenix';
    private connection!: Connection;
    private pools: PoolInfo[] = [];
    private orderbookCache: Map<string, { bids: { price: number; size: number }[]; asks: { price: number; size: number }[]; updatedAt: number }> = new Map();
    private marketCache: Map<string, { state: MarketState; updatedAt: number }> = new Map();

    async init(rpcUrl: string): Promise<void> {
        this.connection = new Connection(rpcUrl, 'confirmed');
        console.log('Phoenix adapter initialized successfully.');
    }

    async loadAllPools(): Promise<void> {
        this.pools = await loadOrderbookPools({
            dexName: this.name,
            cacheFile: CACHE_FILE,
            sourceFile: process.env.PHOENIX_POOLS_FILE || DEFAULT_SOURCE_FILE,
            sourceUrl: process.env.PHOENIX_POOLS_URL,
            programId: process.env.PHOENIX_PROGRAM_ID,
            feeBps: DEFAULT_FEE_BPS,
        });

        if (this.pools.length) {
            await applyPhoenixFees(this.connection, this.pools, FEE_CACHE_FILE);
        }
    }

    getAllPools(): PoolInfo[] {
        return this.pools;
    }

    getConnection(): Connection {
        return this.connection;
    }

    async getMarketState(poolId: string): Promise<MarketState> {
        const cached = this.marketCache.get(poolId);
        const now = Date.now();
        const shouldRefresh = !cached || MARKET_STATE_TTL_MS <= 0 || (now - cached.updatedAt) >= MARKET_STATE_TTL_MS;
        if (!shouldRefresh) return cached.state;

        const state = await MarketState.loadFromAddress({
            connection: this.connection,
            address: new PublicKey(poolId),
        });
        this.marketCache.set(poolId, { state, updatedAt: now });
        return state;
    }

    private async getOrderbookSnapshot(poolId: string): Promise<{ bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } | null> {
        const cached = this.orderbookCache.get(poolId);
        const now = Date.now();
        if (cached && now - cached.updatedAt < PRICE_CACHE_TTL_MS) {
            return { bids: cached.bids, asks: cached.asks };
        }

        try {
            const state = await this.getMarketState(poolId);
            const ladder = state.getUiLadder(ORDERBOOK_DEPTH_LEVELS);
            const bids = (ladder.bids || [])
                .map((level) => ({ price: level.price, size: level.quantity }))
                .filter((level) => Number.isFinite(level.price) && level.price > 0 && Number.isFinite(level.size) && level.size > 0);
            const asks = (ladder.asks || [])
                .map((level) => ({ price: level.price, size: level.quantity }))
                .filter((level) => Number.isFinite(level.price) && level.price > 0 && Number.isFinite(level.size) && level.size > 0);

            if (!bids.length && !asks.length) {
                return null;
            }

            this.orderbookCache.set(poolId, { bids, asks, updatedAt: now });
            return { bids, asks };
        } catch (error: any) {
            if (!isExecutionQuiet()) {
                console.warn(`❌ [Phoenix] Failed to fetch orderbook for ${poolId}: ${error.message}`);
            }
            return null;
        }
    }

    async prepareSwapContext(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
        poolAccount?: PoolAccountSnapshot | null;
        allowRpc?: boolean;
    }): Promise<any> {
        const pool = this.pools.find(p => p.id === args.poolId);
        if (!pool) return null;

        const snapshot = await this.getOrderbookSnapshot(pool.id);
        return {
            pool,
            bids: snapshot?.bids ?? [],
            asks: snapshot?.asks ?? [],
            marketState: this.marketCache.get(pool.id)?.state,
        };
    }

    simulateWithContext(
        context: any,
        poolId: string,
        inputMint: string,
        amountIn: BN,
        typePool?: string
    ): SimulateSwapResult {
        if (!context || !context.pool) {
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }

        const pool: PoolInfo = context.pool;
        const feeBps = pool.feeRate !== undefined ? Math.round(pool.feeRate * 10000) : DEFAULT_FEE_BPS;
        const bids = context.bids ?? [];
        const asks = context.asks ?? [];
        return simulateSwapByOrderbook({
            amountIn,
            inputMint,
            tokenA: pool.tokenA,
            tokenB: pool.tokenB,
            bids,
            asks,
            feeBps,
        });
    }

    async simulateSwap(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
    }): Promise<SimulateSwapResult> {
        const context = await this.prepareSwapContext(args);
        return this.simulateWithContext(context, args.poolId, args.inputMint, args.amountIn, args.typePool);
    }
}
