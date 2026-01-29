import { Connection, PublicKey } from '@solana/web3.js';
import { DexAdapter } from '../DexAdapter';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from '../types';
import BN from 'bn.js';
import path from 'path';
import { loadOrderbookPools } from '../orderbook/orderbookPoolsLoader';
import { applyOpenbookFees } from '../orderbook/orderbookFees';
import { isExecutionQuiet, simulateSwapByOrderbook } from '../utils';
import { Market as SerumMarket } from '@project-serum/serum';
import { parseBoolEnv } from '../utils/env';

const CACHE_FILE = path.join(__dirname, '../../data/openbook_pools.json');
const FEE_CACHE_FILE = path.join(__dirname, '../../data/openbook_fees.json');
const PRICE_CACHE_TTL_MS = Number.isFinite(Number(process.env.ORDERBOOK_PRICE_TTL_MS))
    ? Number(process.env.ORDERBOOK_PRICE_TTL_MS)
    : 5000;
const DEFAULT_FEE_BPS = Number.isFinite(Number(process.env.FIXED_DEX_FEE_BPS))
    ? Number(process.env.FIXED_DEX_FEE_BPS)
    : 25;
const VALIDATE_MARKETS = parseBoolEnv(process.env.OPENBOOK_VALIDATE_MARKETS, true);
const ORDERBOOK_DEPTH_LEVELS = Number.isFinite(Number(process.env.ORDERBOOK_DEPTH_LEVELS))
    ? Math.max(1, Number(process.env.ORDERBOOK_DEPTH_LEVELS))
    : 5;

function resolveSymbol(pool: PoolInfo, mint: string): string {
    if (pool.tokenA.address === mint) return pool.tokenA.symbol;
    if (pool.tokenB.address === mint) return pool.tokenB.symbol;
    return 'UNKNOWN';
}

export class OpenbookAdapter extends DexAdapter {
    name = 'Openbook';
    private connection!: Connection;
    private pools: PoolInfo[] = [];
    private marketCache: Map<string, SerumMarket> = new Map();
    private orderbookCache: Map<string, { bids: { price: number; size: number }[]; asks: { price: number; size: number }[]; updatedAt: number }> = new Map();

    async init(rpcUrl: string): Promise<void> {
        this.connection = new Connection(rpcUrl, 'confirmed');
        console.log('Openbook adapter initialized successfully.');
    }

    async loadAllPools(): Promise<void> {
        this.pools = await loadOrderbookPools({
            dexName: this.name,
            cacheFile: CACHE_FILE,
            sourceFile: process.env.OPENBOOK_POOLS_FILE,
            sourceUrl: process.env.OPENBOOK_POOLS_URL,
            programId: process.env.OPENBOOK_PROGRAM_ID,
            feeBps: DEFAULT_FEE_BPS,
        });

        if (this.pools.length) {
            await applyOpenbookFees(
                this.connection,
                this.pools,
                FEE_CACHE_FILE,
                process.env.OPENBOOK_PROGRAM_ID
            );
        }

        if (VALIDATE_MARKETS && this.pools.length) {
            const validated: PoolInfo[] = [];
            const programIdFallback = process.env.OPENBOOK_PROGRAM_ID;
            for (const pool of this.pools) {
                const programId = pool.programId || programIdFallback;
                if (!programId) continue;
                try {
                    const market = await this.getMarket(pool.id, programId);
                    const baseMint = market.baseMintAddress.toBase58();
                    const quoteMint = market.quoteMintAddress.toBase58();
                    const baseDecimals = (market as any)._baseSplTokenDecimals;
                    const quoteDecimals = (market as any)._quoteSplTokenDecimals;

                    validated.push({
                        ...pool,
                        tokenA: {
                            address: baseMint,
                            symbol: resolveSymbol(pool, baseMint),
                            decimals: Number.isFinite(baseDecimals) ? baseDecimals : pool.tokenA.decimals,
                        },
                        tokenB: {
                            address: quoteMint,
                            symbol: resolveSymbol(pool, quoteMint),
                            decimals: Number.isFinite(quoteDecimals) ? quoteDecimals : pool.tokenB.decimals,
                        },
                    });
                } catch (error: any) {
                    console.warn(`⚠️ [Openbook] Market validation failed for ${pool.id}: ${error.message}`);
                }
            }
            this.pools = validated;
            console.log(`✅ [Openbook] Validated markets: ${this.pools.length}`);
        }
    }

    getAllPools(): PoolInfo[] {
        return this.pools;
    }

    getConnection(): Connection {
        return this.connection;
    }

    async getMarket(poolId: string, programId: string): Promise<SerumMarket> {
        const cached = this.marketCache.get(poolId);
        if (cached) return cached;

        const market = await SerumMarket.load(
            this.connection,
            new PublicKey(poolId),
            {},
            new PublicKey(programId)
        );
        this.marketCache.set(poolId, market);
        return market;
    }

    private async getOrderbookSnapshot(pool: PoolInfo): Promise<{ bids: { price: number; size: number }[]; asks: { price: number; size: number }[] } | null> {
        const cached = this.orderbookCache.get(pool.id);
        const now = Date.now();
        if (cached && now - cached.updatedAt < PRICE_CACHE_TTL_MS) {
            return { bids: cached.bids, asks: cached.asks };
        }

        const programId = pool.programId || process.env.OPENBOOK_PROGRAM_ID;
        if (!programId) {
            console.warn('❌ [Openbook] Program ID missing for orderbook fetch.');
            return null;
        }

        try {
            const market = await this.getMarket(pool.id, programId);
            const [bidsBook, asksBook] = await Promise.all([
                market.loadBids(this.connection),
                market.loadAsks(this.connection),
            ]);

            const bids = bidsBook.getL2(ORDERBOOK_DEPTH_LEVELS)
                .map(([price, size]) => ({ price, size }))
                .filter((level) => Number.isFinite(level.price) && level.price > 0 && Number.isFinite(level.size) && level.size > 0);
            const asks = asksBook.getL2(ORDERBOOK_DEPTH_LEVELS)
                .map(([price, size]) => ({ price, size }))
                .filter((level) => Number.isFinite(level.price) && level.price > 0 && Number.isFinite(level.size) && level.size > 0);

            if (!bids.length && !asks.length) {
                return null;
            }

            this.orderbookCache.set(pool.id, { bids, asks, updatedAt: now });
            return { bids, asks };
        } catch (error: any) {
            if (!isExecutionQuiet()) {
                console.warn(`❌ [Openbook] Failed to fetch orderbook for ${pool.id}: ${error.message}`);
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

        const snapshot = await this.getOrderbookSnapshot(pool);
        return {
            pool,
            bids: snapshot?.bids ?? [],
            asks: snapshot?.asks ?? [],
            market: this.marketCache.get(pool.id),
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
