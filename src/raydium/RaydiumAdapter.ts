import BN from 'bn.js';
import { DexAdapter } from '../DexAdapter';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from '../types';
import {
    ApiV3PoolInfoConcentratedItem,
    ApiV3PoolInfoStandardItem,
    ApiV3PoolInfoStandardItemCpmm,
    PoolInfoLayout,
    PoolUtils,
    Raydium,
    CurveCalculator,
    CREATE_CPMM_POOL_PROGRAM,
} from '@raydium-io/raydium-sdk-v2';
import { getCachedPoolById, loadPools, setPoolMemoryCache } from './raydiumPoolsLoader';
import { PublicKey, Connection } from '@solana/web3.js';
import { createRaydiumSDK } from './config';

import Decimal from 'decimal.js';
import { isExecutionQuiet, isValidAmm } from '../utils';
import { createCachedConnection } from '../rpc/cachedConnection';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

// CPMM program ID for identifying pool type
const CPMM_PROGRAM_ID = CREATE_CPMM_POOL_PROGRAM.toBase58();
const AUTO_BLACKLIST_ENABLED = parseBoolEnv(process.env.RAYDIUM_AUTO_BLACKLIST_ENABLED, true);
const AUTO_BLACKLIST_THRESHOLD = Math.max(1, Math.floor(parseNumberEnv(process.env.RAYDIUM_AUTO_BLACKLIST_THRESHOLD, 3)));

function parseAddressBlocklist(value: string | undefined): Set<string> {
    if (value === undefined) return new Set();
    const trimmed = value.trim();
    if (!trimmed) return new Set();
    return new Set(
        trimmed
            .split(/[,\s]+/)
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
    );
}

const MANUAL_POOL_BLACKLIST = parseAddressBlocklist(process.env.POOL_BLACKLIST);

interface CachedContext {
    context: any;
    timestamp: number;
}

const CONTEXT_CACHE_TTL_MS = 30000; // 30 seconds
const EPOCH_INFO_CACHE_TTL_MS = 600000; // 10 minutes (epoch changes very slowly)

export class RaydiumAdapter extends DexAdapter {
    public name = 'Raydium'
    private pools: PoolInfo[] = []
    private raydiumInstance: Raydium | null = null;
    private raydiumPrefetchInstance: Raydium | null = null;
    private connection: Connection | null = null;
    private cachedConnection: Connection | null = null;
    private prefetchConnection: Connection | null = null;
    private initializedPromise: Promise<void> | null = null;
    private contextCache: Map<string, CachedContext> = new Map();
    private epochInfoCache: { info: any; timestamp: number } | null = null;
    private manualBlacklist: Set<string> = MANUAL_POOL_BLACKLIST;
    private autoBlacklist: Set<string> = new Set();
    private failureCounts: Map<string, number> = new Map();
    private loggedBlacklists: Set<string> = new Set();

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
                this.raydiumInstance = await createRaydiumSDK(this.cachedConnection);
                this.raydiumPrefetchInstance = await createRaydiumSDK(this.prefetchConnection);
                console.log('Raydium SDK initialized successfully.');
            } catch (error) {
                console.error('Failed to initialize Raydium SDK:', error);
                this.initializedPromise = null;
                throw error;
            }
        })();

        return this.initializedPromise;
    }

    public async getRaydiumClient(allowRpc = false): Promise<Raydium> {
        if (!this.raydiumInstance || !this.initializedPromise) {
            throw new Error('Raydium SDK has not been initialized. Call init() first with a Connection object.');
        }
        await this.initializedPromise;
        if (allowRpc && this.raydiumPrefetchInstance) {
            return this.raydiumPrefetchInstance;
        }
        return this.raydiumInstance;
    }

    private cleanupExpiredCache(): void {
        const now = Date.now();
        for (const [key, value] of this.contextCache.entries()) {
            if (now - value.timestamp >= CONTEXT_CACHE_TTL_MS) {
                this.contextCache.delete(key);
            }
        }
    }

    private isPoolBlacklisted(poolId: string): boolean {
        return this.manualBlacklist.has(poolId) || this.autoBlacklist.has(poolId);
    }

    private logBlacklist(poolId: string, reason: string): void {
        if (this.loggedBlacklists.has(poolId) || isExecutionQuiet()) return;
        this.loggedBlacklists.add(poolId);
        console.warn(`🚫 [Raydium] Blacklisted pool ${poolId}: ${reason}`);
    }

    private recordPoolFailure(poolId: string, forceBlacklist = false): void {
        if (!AUTO_BLACKLIST_ENABLED) return;
        if (this.manualBlacklist.has(poolId)) return;
        if (forceBlacklist) {
            this.autoBlacklist.add(poolId);
            this.logBlacklist(poolId, 'auto-blacklist after fatal parse error');
            return;
        }
        const failures = (this.failureCounts.get(poolId) ?? 0) + 1;
        this.failureCounts.set(poolId, failures);
        if (failures >= AUTO_BLACKLIST_THRESHOLD) {
            this.autoBlacklist.add(poolId);
            this.logBlacklist(poolId, `auto-blacklist after ${failures} errors`);
        }
    }

    public async loadAllPools() {
        const allPools = await loadPools();

        const invalidPrograms = new Map<string, number>();
        let cpmmCount = 0;

        const filtered = allPools.filter((pool: PoolInfo) => {
            const type = String(pool.type || '').toLowerCase();
            if (type === 'standard') {
                if (!pool.programId || !isValidAmm(pool.programId)) {
                    const id = pool.programId || 'unknown';
                    invalidPrograms.set(id, (invalidPrograms.get(id) ?? 0) + 1);
                    return false;
                }
                // Identify CPMM pools by programId and change their type
                if (pool.programId === CPMM_PROGRAM_ID) {
                    pool.type = 'Cpmm';
                    cpmmCount++;
                }
            }
            return true;
        });

        // Populate memory cache to avoid re-fetching in getCachedPoolById
        setPoolMemoryCache(filtered as PoolInfo[]);

        if (invalidPrograms.size > 0) {
            const examples = Array.from(invalidPrograms.entries())
                .slice(0, 3)
                .map(([programId, count]) => `${programId}:${count}`)
                .join(', ');
            console.log(`⚠️ [Raydium] Skipped ${allPools.length - filtered.length} unsupported Standard pools. Programs: ${examples}`);
        }

        if (cpmmCount > 0) {
            console.log(`✅ [Raydium] Identified ${cpmmCount} CPMM pools`);
        }

        this.pools = filtered;
    }

    public getAllPools() {
        return this.pools
    }

    public async prepareSwapContext(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
        poolAccount?: PoolAccountSnapshot | null;
        allowRpc?: boolean;
    }): Promise<any> {
        const { poolId, inputMint, amountIn, typePool } = args;
        if (this.isPoolBlacklisted(poolId)) {
            if (this.manualBlacklist.has(poolId)) {
                this.logBlacklist(poolId, 'manual blacklist');
            }
            return null;
        }

        // Periodically cleanup expired cache entries (every ~100 calls)
        if (Math.random() < 0.01) {
            this.cleanupExpiredCache();
        }

        try {
            const r = await this.getRaydiumClient(!!args.allowRpc);
            const data = await getCachedPoolById(poolId);
            if (!data) throw new Error("Pool not found");

            if (typePool === "Concentrated") {
                const poolInfo = data as any as ApiV3PoolInfoConcentratedItem;

                const accountInfo = args.poolAccount?.data
                    ? { data: args.poolAccount.data }
                    : await r.connection.getAccountInfo(new PublicKey(poolInfo.id));
                if (!accountInfo) throw new Error('Pool not found');
                const rpcData = PoolInfoLayout.decode(accountInfo.data);

                const clmmPoolInfo = await PoolUtils.fetchComputeClmmInfo({
                    connection: r.connection,
                    poolInfo,
                    rpcData,
                });

                // Check cache for tick arrays (they change rarely)
                const cacheKey = `${poolId}-${inputMint}-${typePool}`;
                const cached = this.contextCache.get(cacheKey);
                const now = Date.now();

                let tickArrayCache: any;
                if (cached && (now - cached.timestamp) < CONTEXT_CACHE_TTL_MS) {
                    // Reuse cached tick arrays
                    tickArrayCache = cached.context.tickArrayCache;
                } else {
                    // Fetch fresh tick arrays
                    const tickCacheObj = await PoolUtils.fetchMultiplePoolTickArrays({
                        connection: r.connection,
                        poolKeys: [clmmPoolInfo],
                    });
                    tickArrayCache = tickCacheObj[clmmPoolInfo.id.toString()];

                    // Cache only the tick arrays
                    this.contextCache.set(cacheKey, {
                        context: { tickArrayCache },
                        timestamp: now,
                    });
                }

                const inputMintKey = new PublicKey(inputMint);

                // Cache epoch info globally (changes very slowly - every ~2 days)
                if (!this.epochInfoCache || (now - this.epochInfoCache.timestamp) >= EPOCH_INFO_CACHE_TTL_MS) {
                    this.epochInfoCache = {
                        info: await r.connection.getEpochInfo(),
                        timestamp: now,
                    };
                }

                return {
                    poolInfo: clmmPoolInfo,
                    tickArrayCache: tickArrayCache,
                    baseMint: inputMintKey,
                    epochInfo: this.epochInfoCache.info,
                    amountIn,
                    slippage: 0.005, // 0.5% slippage,
                    catchLiquidityInsufficient: true,
                };

            } else if (typePool === "Standard") {
                const poolInfo = data as any as ApiV3PoolInfoStandardItem;
                if (!isValidAmm(poolInfo.programId)) throw new Error('Not a valid AMM pool');

                // CRITICAL: Always fetch fresh reserves for accurate prices
                // Also fetch poolKeys needed for building swap instructions
                const { poolInfo: rpcPoolInfo, poolKeys } = await r.liquidity.getPoolInfoFromRpc({ poolId });

                const baseIn = inputMint === poolInfo.mintA.address;
                const [mintIn, mintOut] = baseIn
                    ? [poolInfo.mintA, poolInfo.mintB]
                    : [poolInfo.mintB, poolInfo.mintA];

                // No caching for Standard pools - reserves change every block
                const status = typeof rpcPoolInfo.status === 'number'
                    ? rpcPoolInfo.status
                    : (rpcPoolInfo.status as any).toNumber?.() ?? Number(rpcPoolInfo.status);
                return {
                    poolInfo: {
                        ...poolInfo,
                        baseReserve: rpcPoolInfo.baseReserve,
                        quoteReserve: rpcPoolInfo.quoteReserve,
                        status,
                        version: 4,
                    },
                    poolKeys,
                    amountIn,
                    mintIn: mintIn.address,
                    mintOut: mintOut.address,
                    slippage: 0.005, // 0.5% slippage
                    raydium: r,
                };

            } else if (typePool === "Cpmm") {
                // CPMM (Constant Product Market Maker) pools
                const { poolInfo, poolKeys, rpcData } = await r.cpmm.getPoolInfoFromRpc(poolId);

                const isBaseIn = inputMint === poolInfo.mintA.address;
                const [mintIn, mintOut] = isBaseIn
                    ? [poolInfo.mintA, poolInfo.mintB]
                    : [poolInfo.mintB, poolInfo.mintA];

                return {
                    poolInfo,
                    poolKeys,
                    rpcData,
                    amountIn,
                    mintIn: mintIn.address,
                    mintOut: mintOut.address,
                    isBaseIn,
                    slippage: 0.005, // 0.5% slippage
                    raydium: r,
                };

            } else {
                if (!isExecutionQuiet()) {
                    console.warn(`❌ Unsupported pool type: ${typePool}`);
                }
                return null;
            }

        } catch (e: any) {
            const msg = e?.message || String(e);
            const lowerMsg = msg.toLowerCase();
            const fatalParseError =
                lowerMsg.includes('incorrect account name') ||
                lowerMsg.includes('pool not found') ||
                lowerMsg.includes('not a valid amm pool') ||
                lowerMsg.includes('pool vault data not found') ||
                lowerMsg.includes('vault info error');
            this.recordPoolFailure(poolId, fatalParseError);
            if (!isExecutionQuiet()) {
                console.warn(`❌ prepareSwapContext error (Raydium): ${args.poolId} ${msg}`);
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
            if (typePool === "Concentrated") {
                const { poolInfo, tickArrayCache, baseMint, epochInfo, slippage, catchLiquidityInsufficient } = context;
                const result = PoolUtils.computeAmountOut({
                    poolInfo,
                    tickArrayCache: tickArrayCache,
                    baseMint,
                    epochInfo: epochInfo,
                    amountIn,
                    slippage,
                    catchLiquidityInsufficient,
                });

                const tokenA = poolInfo.mintA;

                const priceDecimal = result.executionPrice;
                const isBaseA = tokenA.address === inputMint;

                const normalizedPrice = isBaseA
                    ? priceDecimal
                    : new Decimal(1).div(priceDecimal);

                const executionPrice = new BN(normalizedPrice.mul(1e9).toFixed(0));
                const sqrtPriceX64Raw = (poolInfo as { sqrtPriceX64?: unknown }).sqrtPriceX64;
                const sqrtPriceX64 = sqrtPriceX64Raw !== undefined && sqrtPriceX64Raw !== null
                    ? new BN(sqrtPriceX64Raw.toString())
                    : undefined;

                return {
                    expectedOut: result.amountOut.amount,
                    executionPrice,
                    feeAmount: result.fee,
                    sqrtPriceX64,
                };
            } else if (typePool === "Standard") {
                const { poolInfo, mintIn, mintOut, slippage, raydium } = context;

                const out = raydium.liquidity.computeAmountOut({
                    poolInfo,
                    amountIn,
                    mintIn,
                    mintOut,
                    slippage,
                });

                // Use string conversion for large BN numbers to avoid overflow
                const priceStr = typeof out.executionPrice === 'object' && 'toString' in out.executionPrice
                    ? out.executionPrice.toString()
                    : String(out.executionPrice);
                const price = new Decimal(priceStr);
                const executionPrice = new BN(price.mul(1e9).toFixed(0));

                return {
                    expectedOut: out.amountOut,
                    executionPrice,
                    feeAmount: out.fee,
                };
            } else if (typePool === "Cpmm") {
                const { rpcData, isBaseIn, slippage } = context;

                // Use CurveCalculator for constant product swap calculation
                const swapResult = CurveCalculator.swap(
                    amountIn,
                    isBaseIn ? rpcData.baseReserve : rpcData.quoteReserve,
                    isBaseIn ? rpcData.quoteReserve : rpcData.baseReserve,
                    rpcData.configInfo.tradeFeeRate,
                );

                // Calculate execution price
                const inputDecimals = isBaseIn ? rpcData.mintDecimalA : rpcData.mintDecimalB;
                const outputDecimals = isBaseIn ? rpcData.mintDecimalB : rpcData.mintDecimalA;
                const inDecimal = new Decimal(amountIn.toString()).div(new Decimal(10).pow(inputDecimals));
                const outDecimal = new Decimal(swapResult.destinationAmountSwapped.toString()).div(new Decimal(10).pow(outputDecimals));
                const priceDecimal = outDecimal.div(inDecimal);
                const executionPrice = new BN(priceDecimal.mul(1e9).toFixed(0));

                return {
                    expectedOut: swapResult.destinationAmountSwapped,
                    executionPrice,
                    feeAmount: swapResult.tradeFee,
                };

            } else {
                return {
                    expectedOut: new BN(0),
                    executionPrice: new BN(0),
                    feeAmount: new BN(0),
                };
            }
        } catch (e: any) {
            // Log error for debugging (skip common tick array errors)
            const msg = e.message?.slice(0, 100) || String(e).slice(0, 100);
            // Skip common errors that happen frequently with low-liquidity pools
            if (!isExecutionQuiet() &&
                !msg.includes('not found next tick info') &&
                !msg.includes('insufficient liquidity') &&
                !msg.includes('tickArray not found')) {
                console.warn(`⚠️ simulateWithContext error (Raydium ${typePool}): ${msg}`);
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
        typePool: string;
    }): Promise<SimulateSwapResult> {
        const { poolId, inputMint, amountIn, typePool } = args;
        if (this.isPoolBlacklisted(poolId)) {
            if (this.manualBlacklist.has(poolId)) {
                this.logBlacklist(poolId, 'manual blacklist');
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }

        try {
            const r = await this.getRaydiumClient();
            const data = await r.api.fetchPoolById({ ids: poolId });

            if (!data.length) throw new Error("Pool not found");

            if (typePool === "Concentrated") {
                const poolInfo = data[0] as ApiV3PoolInfoConcentratedItem;

                const clmmPoolInfo = await PoolUtils.fetchComputeClmmInfo({
                    connection: r.connection,
                    poolInfo,
                });

                const tickCacheObj = await PoolUtils.fetchMultiplePoolTickArrays({
                    connection: r.connection,
                    poolKeys: [clmmPoolInfo],
                });

                const tickArrayCache = tickCacheObj[clmmPoolInfo.id.toString()];
                const inputMintKey = new PublicKey(inputMint);
                const epochInfo = await r.connection.getEpochInfo();

                const result = PoolUtils.computeAmountOut({
                    poolInfo: clmmPoolInfo,
                    tickArrayCache: tickArrayCache,
                    baseMint: inputMintKey,
                    epochInfo: epochInfo,
                    amountIn,
                    slippage: 0.005,
                    catchLiquidityInsufficient: true,
                });

                const tokenA = clmmPoolInfo.mintA;

                const priceDecimal = result.executionPrice;
                const isBaseA = tokenA.address === inputMint;

                const normalizedPrice = isBaseA
                    ? priceDecimal
                    : new Decimal(1).div(priceDecimal);

                const executionPrice = new BN(normalizedPrice.mul(1e9).toFixed(0));
                const sqrtPriceX64Raw = (clmmPoolInfo as { sqrtPriceX64?: unknown }).sqrtPriceX64;
                const sqrtPriceX64 = sqrtPriceX64Raw !== undefined && sqrtPriceX64Raw !== null
                    ? new BN(sqrtPriceX64Raw.toString())
                    : undefined;

                return {
                    expectedOut: result.amountOut.amount,
                    executionPrice,
                    feeAmount: result.fee,
                    sqrtPriceX64,
                };
            } else if (typePool === "Standard") {
                const poolInfo = data[0] as ApiV3PoolInfoStandardItem;
                if (!isValidAmm(poolInfo.programId)) throw new Error('Not a valid AMM pool');

                const rpcData = await r.liquidity.getRpcPoolInfo(poolId);

                const baseIn = inputMint === poolInfo.mintA.address;
                const [mintIn, mintOut] = baseIn
                    ? [poolInfo.mintA, poolInfo.mintB]
                    : [poolInfo.mintB, poolInfo.mintA];

                const out = r.liquidity.computeAmountOut({
                    poolInfo: {
                        ...poolInfo,
                        baseReserve: rpcData.baseReserve,
                        quoteReserve: rpcData.quoteReserve,
                        status: rpcData.status.toNumber(),
                        version: 4,
                    },
                    amountIn,
                    mintIn: mintIn.address,
                    mintOut: mintOut.address,
                    slippage: 0.005,
                });

                // Use string conversion for large BN numbers to avoid overflow
                const priceStr = typeof out.executionPrice === 'object' && 'toString' in out.executionPrice
                    ? out.executionPrice.toString()
                    : String(out.executionPrice);
                const price = new Decimal(priceStr);
                const executionPrice = new BN(price.mul(1e9).toFixed(0));

                return {
                    expectedOut: out.amountOut,
                    executionPrice,
                    feeAmount: out.fee,
                };
            } else {
                throw new Error(`Unsupported pool type: ${typePool}`);
            }
        } catch (e: any) {
            this.recordPoolFailure(poolId);
            if (!isExecutionQuiet()) {
                console.warn(`❌ simulateSwap error (Raydium, ${args.typePool}): ${poolId} ${e.message}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }
}
