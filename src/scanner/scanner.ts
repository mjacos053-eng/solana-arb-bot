import { DexAdapter } from '../DexAdapter';
import { sleep, logMemoryUsage } from '../utils';
import { sendTelegramMessage } from '../telegram/bot';
import Decimal from 'decimal.js';
import { PoolAccountSnapshot, PoolInfo, Route, RouteHop, SimulateSwapResult } from '../types';
import BN from 'bn.js';
import axios from 'axios';
import bs58 from 'bs58';
import { PauseController } from '../pause';
import { executeAtomicArb } from '../execution/executor';
import { getExecutionConfig } from '../execution/config';
import { getProgressBarManager } from '../utils/progressBar';
import { syncAltsFromBlockchain } from '../execution/altScanner';
import { prepopulateAltWithRoutes } from '../execution/alt';
import { precreateTokenAccounts } from '../execution/ataPrecreate';
import { deriveRouterConfigPda } from '../execution/arbRouter';
import { Connection, LAMPORTS_PER_SOL, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { getPdaExBitmapAccount } from '@raydium-io/raydium-sdk-v2';
import { owner } from '../raydium/config';
import { getGlobalRateLimiter } from '../rpc/rateLimiter';
import { startPendingBundleMonitor } from '../jito/jitoExecutor';
import { getJitoConfig } from '../jito/jitoClient';
import { startPendingTxMonitor } from '../execution/txMonitor';
import { invalidateTemplatesForPools } from '../execution/txTemplateCache';
import { getPriorityFeeCalculator } from '../execution/priorityFee';
import { createPoolUpdateStream, PoolUpdateStream } from '../stream/poolUpdateStream';
import { getPoolAccountSnapshot } from '../stream/poolAccountCache';
import { createAccountUpdateStream } from '../stream/accountUpdateStream';
import { AccountDependencyRegistry, AccountDependency } from '../stream/accountDependencyRegistry';
import { prefetchAccounts } from '../stream/accountPrefetch';
import { AccountUpdateStream } from '../stream/accountStreamTypes';
import { buildRoutes } from './routes';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import { calculateTheoreticalEdge, getPoolImpliedPrice } from '../utils/priceCalc';
import { getAccountSnapshot } from '../stream/accountSnapshotCache';
import { createLocalQuoteEngine, LocalQuoteEngine } from '../quote';
import crypto from 'crypto';
import { getBacktestLogger } from '../backtest';
import type { BacktestScanType, ExecutionLog, MarketSnapshotLog, RouteScanLog } from '../backtest';

interface ScannerOptions {
    allRoutes: Route[];
    adapters: DexAdapter[];
    baseToken: string;
    AMOUNT_IN: BN; // BN
    pauseController?: PauseController;
    stopAfterDeal?: boolean;
    scanRpcUrl?: string;
    executeRpcUrl?: string; // Optional RPC URL for execution (if different from scan RPC)
}

const executionConfig = getExecutionConfig();
const backtestLogger = getBacktestLogger();
const SCAN_BATCH_SIZE = parseNumberEnv(process.env.SCAN_BATCH_SIZE, 15);
const SCAN_BATCH_DELAY_MS = parseNumberEnv(process.env.SCAN_BATCH_DELAY_MS, 100);
const GOLDEN_SEARCH_ITERATIONS = parseNumberEnv(process.env.GOLDEN_SEARCH_ITERATIONS, 12);
const RPC_TOKENS_PREPARE_CONTEXT = parseNumberEnv(process.env.RPC_TOKENS_PREPARE_CONTEXT, 3);
const RPC_TOKENS_SIMULATE_SWAP = parseNumberEnv(process.env.RPC_TOKENS_SIMULATE_SWAP, 1);
const HYBRID_SCAN_STEPS = Math.max(4, parseNumberEnv(process.env.HYBRID_SCAN_STEPS, 124));
const CONTEXT_CACHE_TTL_MS = parseNumberEnv(process.env.CONTEXT_CACHE_TTL_MS, 10000);
const CONTEXT_CACHE_MAX = parseNumberEnv(process.env.CONTEXT_CACHE_MAX, 0);
const CONTEXT_CACHE_CLEANUP_EVERY = 200;
const CONTEXT_CACHE_LOG_INTERVAL_MS = parseNumberEnv(process.env.CONTEXT_CACHE_LOG_INTERVAL_MS, 60000);
const PERIODIC_REFRESH_HOURS = parseNumberEnv(process.env.PERIODIC_REFRESH_HOURS, 6);
const PERIODIC_REFRESH_MS = PERIODIC_REFRESH_HOURS > 0 ? PERIODIC_REFRESH_HOURS * 60 * 60 * 1000 : 0;
const SCAN_MAX_TIME_MS = parseNumberEnv(process.env.SCAN_MAX_TIME_MS, 3000);
const POOL_STREAM_TTL_MS = parseNumberEnv(process.env.POOL_STREAM_TTL_MS, 2000);
const POOL_STREAM_MIN_ROUTES = parseNumberEnv(process.env.POOL_STREAM_MIN_ROUTES, 50);
const POOL_STREAM_MAX_ROUTES = parseNumberEnv(process.env.POOL_STREAM_MAX_ROUTES, 2000);
const POOL_STREAM_PREFETCH_ENABLED = parseBoolEnv(process.env.POOL_STREAM_PREFETCH_ENABLED, true);
const POOL_STREAM_PREFETCH_CONCURRENCY = parseNumberEnv(process.env.POOL_STREAM_PREFETCH_CONCURRENCY, 8);
const POOL_STREAM_PREFETCH_MAX_POOLS = parseNumberEnv(process.env.POOL_STREAM_PREFETCH_MAX_POOLS, 200);
const POOL_ACCOUNT_CACHE_TTL_MS = parseNumberEnv(process.env.POOL_ACCOUNT_CACHE_TTL_MS, POOL_STREAM_TTL_MS);
const POOL_ACCOUNT_STALE_MAX_MS = parseNumberEnv(process.env.POOL_ACCOUNT_STALE_MAX_MS, 0);
const DEBUG_CACHE = parseBoolEnv(process.env.DEBUG_CACHE, false);
const ATA_REFRESH_INTERVAL_MS = parseNumberEnv(process.env.ATA_REFRESH_INTERVAL_MS, 30 * 60 * 1000);
const SCAN_LOOP_DELAY_MS = parseNumberEnv(process.env.SCAN_LOOP_DELAY_MS, 10000);
const ROUTE_PRIORITY_ENABLED = parseBoolEnv(process.env.ROUTE_PRIORITY_ENABLED, false);
const ROUTE_PRIORITY_JITTER = parseNumberEnv(process.env.ROUTE_PRIORITY_JITTER, 0);
const ROUTE_PRIORITY_DECAY_MS = parseNumberEnv(process.env.ROUTE_PRIORITY_DECAY_MS, 600000);
const ROUTE_PRIORITY_HIT_BOOST_LAMPORTS = parseNumberEnv(process.env.ROUTE_PRIORITY_HIT_BOOST_LAMPORTS, 0);
const ROUTE_STATS_MAX = parseNumberEnv(process.env.ROUTE_STATS_MAX, 5000);
const BUCKET_SCAN_ENABLED = parseBoolEnv(process.env.BUCKET_SCAN_ENABLED, false);
const CONTEXT_ALLOW_RPC = parseBoolEnv(process.env.CONTEXT_ALLOW_RPC, false);
const ACCOUNT_STREAM_TTL_MS = parseNumberEnv(process.env.ACCOUNT_STREAM_TTL_MS, POOL_STREAM_TTL_MS);
const THREE_HOP_MIN_PROFIT_MULTIPLIER = Math.max(
    1,
    parseNumberEnv(process.env.THREE_HOP_MIN_PROFIT_MULTIPLIER, 1),
);
const ACCOUNT_PREFETCH_ON_START = parseBoolEnv(process.env.ACCOUNT_PREFETCH_ON_START, true);
const ACCOUNT_PREFETCH_MAX_AGE_MS = parseNumberEnv(process.env.ACCOUNT_PREFETCH_MAX_AGE_MS, POOL_ACCOUNT_CACHE_TTL_MS);
const DLMM_PREFETCH_MAX_ACCOUNTS = Math.max(0, parseNumberEnv(process.env.DLMM_PREFETCH_MAX_ACCOUNTS, 100));
const REACTIVE_SCAN_ENABLED = parseBoolEnv(process.env.REACTIVE_SCAN_ENABLED, false);
const REACTIVE_SCAN_DEBOUNCE_MS = parseNumberEnv(process.env.REACTIVE_SCAN_DEBOUNCE_MS, 10);
const REACTIVE_SCAN_MIN_ROUTES = parseNumberEnv(process.env.REACTIVE_SCAN_MIN_ROUTES, 0);
const REACTIVE_SCAN_MAX_ROUTES = parseNumberEnv(process.env.REACTIVE_SCAN_MAX_ROUTES, 100);
const REACTIVE_SCAN_BATCH_SIZE = Math.max(1, parseNumberEnv(process.env.REACTIVE_SCAN_BATCH_SIZE, Math.min(10, SCAN_BATCH_SIZE)));
const REACTIVE_SCAN_BATCH_DELAY_MS = Math.max(0, parseNumberEnv(process.env.REACTIVE_SCAN_BATCH_DELAY_MS, 0));
const REACTIVE_SCAN_LOG_EVERY_MS = parseNumberEnv(process.env.REACTIVE_SCAN_LOG_EVERY_MS, 5000);
const REACTIVE_SCAN_ALLOW_FULL_SCAN = parseBoolEnv(process.env.REACTIVE_SCAN_ALLOW_FULL_SCAN, false);
const REACTIVE_MAINTENANCE_INTERVAL_MS = parseNumberEnv(process.env.REACTIVE_MAINTENANCE_INTERVAL_MS, 1000);
const REACTIVE_FALLBACK_ENABLED = parseBoolEnv(process.env.REACTIVE_FALLBACK_ENABLED, true);
const REACTIVE_FALLBACK_INTERVAL_MS = parseNumberEnv(process.env.REACTIVE_FALLBACK_INTERVAL_MS, 30000);
const REACTIVE_FALLBACK_MIN_SCANS = parseNumberEnv(process.env.REACTIVE_FALLBACK_MIN_SCANS, 1);
const DEPENDENCY_HYDRATE_ENABLED = parseBoolEnv(process.env.DEPENDENCY_HYDRATE_ENABLED, true);
const DEPENDENCY_HYDRATE_INTERVAL_MS = parseNumberEnv(process.env.DEPENDENCY_HYDRATE_INTERVAL_MS, 10000);
const DEPENDENCY_HYDRATE_MAX_POOLS = parseNumberEnv(process.env.DEPENDENCY_HYDRATE_MAX_POOLS, 25);
const CONTEXT_CACHE_MIN_SIZE = Math.max(0, parseNumberEnv(process.env.CONTEXT_CACHE_MIN_SIZE, 0));
const POOL_ERROR_REFRESH_THRESHOLD = Math.max(0, parseNumberEnv(process.env.POOL_ERROR_REFRESH_THRESHOLD, 0));
const PRE_FILTER_ENABLED = parseBoolEnv(process.env.PRE_FILTER_ENABLED, true);
const PRE_FILTER_MIN_EDGE_BPS = parseNumberEnv(process.env.PRE_FILTER_MIN_EDGE_BPS, 0);
const PRE_FILTER_SLIPPAGE_BPS = parseNumberEnv(process.env.PRE_FILTER_SLIPPAGE_BPS, -1);
const PRE_FILTER_FAIL_OPEN_ENABLED = parseBoolEnv(process.env.PRE_FILTER_FAIL_OPEN_ENABLED, true);
const PRE_FILTER_FAIL_OPEN_ROUTES = Math.max(0, parseNumberEnv(process.env.PRE_FILTER_FAIL_OPEN_ROUTES, 10));
const PRE_FILTER_BUFFER_MULTIPLIER = 1.1;
const DEFAULT_SWAP_FEE_BPS = 25;
const LOCAL_QUOTE_AB_ENABLED = parseBoolEnv(process.env.LOCAL_QUOTE_AB_ENABLED, false);
const LOCAL_QUOTE_AB_SAMPLE_RATE = Math.min(
    1,
    Math.max(0, parseNumberEnv(process.env.LOCAL_QUOTE_AB_SAMPLE_RATE, 0.1)),
);
const LOCAL_QUOTE_AB_MAX_DIFF_BPS = parseNumberEnv(process.env.LOCAL_QUOTE_AB_MAX_DIFF_BPS, 50);

function parseBucketAmounts(value: string | undefined): BN[] {
    if (!value) return [];
    const entries = value
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
    const amounts = entries.map((entry) => {
        try {
            const lamports = new Decimal(entry).mul(1e9).toDecimalPlaces(0, Decimal.ROUND_FLOOR);
            return lamports.lte(0) ? null : new BN(lamports.toString());
        } catch {
            return null;
        }
    }).filter((amount): amount is BN => !!amount);
    const unique = new Map<string, BN>();
    for (const amount of amounts) {
        const key = amount.toString();
        if (!unique.has(key)) unique.set(key, amount);
    }
    return Array.from(unique.values());
}

const BUCKET_SCAN_AMOUNTS = parseBucketAmounts(process.env.BUCKET_SCAN_AMOUNTS);

function getPoolFeeBps(pool: PoolInfo): number {
    const feeRate = typeof pool.feeRate === 'number'
        ? pool.feeRate
        : Number(pool.feeRate ?? NaN);
    if (Number.isFinite(feeRate) && feeRate > 0 && feeRate < 1) {
        return feeRate * 10000;
    }
    return DEFAULT_SWAP_FEE_BPS;
}

function createScanId(): string {
    try {
        return crypto.randomUUID();
    } catch {
        return `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    }
}

function getTokenDecimalsForMint(mint: string, pool: PoolInfo): number {
    if (pool.tokenA.address === mint) return pool.tokenA.decimals;
    if (pool.tokenB.address === mint) return pool.tokenB.decimals;
    return 9;
}

function toDecimalAmount(amount: BN, decimals: number): Decimal {
    return new Decimal(amount.toString()).div(new Decimal(10).pow(decimals));
}

function fromDecimalAmount(amount: Decimal, decimals: number): Decimal {
    return amount.mul(new Decimal(10).pow(decimals));
}

function computePriceImpactBps(impliedPrice: Decimal | null, executionPrice: BN | undefined): number {
    if (!impliedPrice || !executionPrice) return 0;
    if (impliedPrice.lte(0)) return 0;
    const execution = new Decimal(executionPrice.toString()).div(1e9);
    if (execution.lte(0)) return 0;
    return execution.div(impliedPrice).sub(1).abs().mul(10000).toNumber();
}

function countStaleAccounts(accounts: string[] | undefined, maxAgeMs: number): number {
    if (!accounts || accounts.length === 0) return 0;
    if (maxAgeMs <= 0) return 0;
    let stale = 0;
    const now = Date.now();
    for (const account of accounts) {
        const snapshot = getAccountSnapshot(account, maxAgeMs);
        if (!snapshot) {
            stale += 1;
            continue;
        }
        if (now - snapshot.updatedAt > maxAgeMs) {
            stale += 1;
        }
    }
    return stale;
}

function getMinRequiredEdge(args: {
    hopPools: PoolInfo[];
    amountIn: BN;
}): Decimal {
    const amountIn = new Decimal(args.amountIn.toString());
    if (amountIn.lte(0)) return new Decimal(0);

    const feeBps = args.hopPools.reduce((sum, pool) => sum + getPoolFeeBps(pool), 0);
    const slippageBps = PRE_FILTER_SLIPPAGE_BPS >= 0
        ? PRE_FILTER_SLIPPAGE_BPS
        : executionConfig.maxSlippageBps;
    const profitBps = new Decimal(executionConfig.minProfitLamports)
        .mul(10000)
        .div(amountIn);

    let totalBps = new Decimal(feeBps).add(slippageBps).add(profitBps);
    if (PRE_FILTER_MIN_EDGE_BPS > 0) {
        totalBps = new Decimal(PRE_FILTER_MIN_EDGE_BPS);
    } else {
        totalBps = totalBps.mul(PRE_FILTER_BUFFER_MULTIPLIER);
    }
    return totalBps.div(10000);
}

async function refreshAtaAccounts(routes: Route[], executeRpcUrl?: string): Promise<void> {
    if (!executeRpcUrl) return;
    try {
        const [configPda] = deriveRouterConfigPda(owner.publicKey);
        await precreateTokenAccounts({
            routes,
            rpcUrl: executeRpcUrl,
            quiet: executionConfig.quiet,
            routerConfig: configPda,
        });
    } catch (error: any) {
        console.warn(`⚠️ ATA pre-creation failed: ${error.message}`);
    }
}

const WSOL_MINT = new PublicKey('So11111111111111111111111111111111111111112');

async function refreshPoolsAndRoutes(args: {
    adapters: DexAdapter[];
    baseToken: string;
    executeConnection: Connection | null;
}): Promise<Route[] | null> {
    const { adapters, baseToken, executeConnection } = args;
    console.log('\n🔄 Periodic refresh: reloading pools and routes...');

    for (const adapter of adapters) {
        try {
            await adapter.loadAllPools();
            console.log(`   🔁 [${adapter.name}] Pools refreshed: ${adapter.getAllPools().length}`);
        } catch (error: any) {
            console.warn(`   ⚠️ [${adapter.name}] Pool refresh failed: ${error.message}`);
        }
    }

    const refreshedRoutes = buildRoutes(adapters, baseToken);
    console.log(`   🧭 [ALL] Routes after refresh: ${refreshedRoutes.length}`);
    clearContextCache();
    console.log('   🧹 Cleared context cache');

    if (executionConfig.altEnabled && executeConnection) {
        try {
            const result = await prepopulateAltWithRoutes({
                connection: executeConnection,
                payer: owner,
                adapters,
                config: executionConfig,
            });
            if (result.success) {
                console.log(`   ✅ ${result.details}`);
            } else {
                console.warn(`   ⚠️ ALT refresh skipped: ${result.details}`);
            }
        } catch (error: any) {
            console.warn(`   ⚠️ ALT refresh failed: ${error.message}`);
        }
    }

    return refreshedRoutes;
}

function collectPoolIds(routes: Route[]): string[] {
    const poolIds = new Set<string>();
    for (const route of routes) {
        for (const hop of route.hops) {
            poolIds.add(hop.poolId);
        }
    }
    return Array.from(poolIds);
}

function getPoolAccountSnapshotForContext(poolId: string, allowStale: boolean): PoolAccountSnapshot | null {
    const fresh = getPoolAccountSnapshot(poolId, POOL_ACCOUNT_CACHE_TTL_MS);
    if (fresh || !allowStale) return fresh;
    if (POOL_ACCOUNT_STALE_MAX_MS <= 0) {
        return getPoolAccountSnapshot(poolId);
    }
    if (POOL_ACCOUNT_STALE_MAX_MS <= POOL_ACCOUNT_CACHE_TTL_MS) return null;
    return getPoolAccountSnapshot(poolId, POOL_ACCOUNT_STALE_MAX_MS);
}

function normalizePubkey(value: unknown): string | null {
    if (!value) return null;
    if (value instanceof PublicKey) return value.toBase58();
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length < 32 || trimmed.length > 44) return null;
        try {
            const decoded = bs58.decode(trimmed);
            return decoded.length === 32 ? trimmed : null;
        } catch {
            return null;
        }
    }
    const asAny = value as { toBase58?: () => string };
    if (asAny && typeof asAny.toBase58 === 'function') {
        return asAny.toBase58();
    }
    const maybeNested = (value as any).publicKey ?? (value as any).pubkey ?? (value as any).address;
    if (maybeNested) return normalizePubkey(maybeNested);
    return null;
}

function addPubkey(target: Set<string>, value: unknown): void {
    const key = normalizePubkey(value);
    if (key) target.add(key);
}

function addPubkeysFromObject(
    target: Set<string>,
    value: unknown,
    depth = 0,
    maxDepth = 2,
    visited = new WeakSet<object>(),
): void {
    if (!value || depth > maxDepth) return;
    const key = normalizePubkey(value);
    if (key) {
        target.add(key);
        return;
    }
    if (Array.isArray(value)) {
        if (value.length > 50) return;
        for (const entry of value) {
            addPubkeysFromObject(target, entry, depth + 1, maxDepth, visited);
        }
        return;
    }
    if (typeof value !== 'object') return;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return;
    if (visited.has(value)) return;
    visited.add(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
        addPubkeysFromObject(target, entry, depth + 1, maxDepth, visited);
    }
}

function toDynamicDeps(accounts: Iterable<string>): AccountDependency[] {
    return Array.from(accounts).map((pubkey) => ({ pubkey, scope: 'dynamic' }));
}

function seedPoolDependencies(
    registry: AccountDependencyRegistry,
    routes: Route[],
    poolLookup?: Map<string, PoolLookupEntry>,
): void {
    const poolIds = new Set<string>();
    for (const route of routes) {
        for (const hop of route.hops) {
            poolIds.add(hop.poolId);
        }
    }
    for (const poolId of poolIds) {
        const deps = new Set<string>();
        addPubkey(deps, poolId);
        if (poolLookup) {
            const entry = poolLookup.get(poolId);
            const pool = entry?.pool as PoolInfo | undefined;
            if (pool) {
                addPubkey(deps, pool.vaultA);
                addPubkey(deps, pool.vaultB);
                addPubkey(deps, pool.vault0);
                addPubkey(deps, pool.vault1);
                addPubkey(deps, pool.tokenVaultA);
                addPubkey(deps, pool.tokenVaultB);
                addPubkey(deps, pool.reserveA);
                addPubkey(deps, pool.reserveB);
                addPubkey(deps, pool.reserveX);
                addPubkey(deps, pool.reserveY);
            }
        }
        registry.updatePool(poolId, toDynamicDeps(deps));
    }
}

function mergePoolDependencies(
    registry: AccountDependencyRegistry,
    poolId: string,
    deps: AccountDependency[],
): string[] {
    const existing = registry.getPoolDependencies(poolId);
    const merged = new Map<string, AccountDependency>();
    const added: string[] = [];

    for (const dep of existing) {
        merged.set(dep.pubkey, dep);
    }
    for (const dep of deps) {
        if (!merged.has(dep.pubkey)) {
            added.push(dep.pubkey);
        }
        merged.set(dep.pubkey, dep);
    }
    registry.updatePool(poolId, Array.from(merged.values()));
    return added;
}

function extractRaydiumDependencies(poolId: string, pool: PoolInfo, context: any): AccountDependency[] {
    const deps = new Set<string>();
    addPubkey(deps, poolId);
    if (!context) return toDynamicDeps(deps);

    if (pool.type === 'Concentrated') {
        const poolInfo = context.poolInfo;
        addPubkey(deps, poolInfo?.id ?? poolId);
        addPubkey(deps, poolInfo?.vaultA);
        addPubkey(deps, poolInfo?.vaultB);
        addPubkey(deps, poolInfo?.mintA?.address ?? poolInfo?.mintA);
        addPubkey(deps, poolInfo?.mintB?.address ?? poolInfo?.mintB);
        try {
            const programId = new PublicKey(pool.programId);
            const poolKey = new PublicKey(pool.id);
            const bitmapPda = getPdaExBitmapAccount(programId, poolKey);
            addPubkey(deps, bitmapPda.publicKey);
        } catch {
            // Ignore invalid PDA derivation
        }
        const tickArrayCache = context.tickArrayCache;
        if (tickArrayCache instanceof Map) {
            for (const key of tickArrayCache.keys()) addPubkey(deps, key);
        } else if (tickArrayCache && typeof tickArrayCache === 'object') {
            for (const value of Object.values(tickArrayCache)) {
                addPubkey(deps, value);
                addPubkey(deps, (value as any).address);
                addPubkey(deps, (value as any).publicKey);
            }
        }
    } else {
        addPubkeysFromObject(deps, context.poolKeys, 0, 2);
        addPubkeysFromObject(deps, context.poolInfo, 0, 1);
    }

    return toDynamicDeps(deps);
}

function extractOrcaDependencies(poolId: string, context: any): AccountDependency[] {
    const deps = new Set<string>();
    addPubkey(deps, poolId);
    if (!context) return toDynamicDeps(deps);

    const whirlpool = context.whirlpool;
    addPubkey(deps, whirlpool?.getAddress?.());
    const whirlpoolData = whirlpool?.getData?.();
    if (whirlpoolData) {
        addPubkey(deps, whirlpoolData.tokenVaultA);
        addPubkey(deps, whirlpoolData.tokenVaultB);
        addPubkey(deps, whirlpoolData.oracle);
        addPubkey(deps, whirlpoolData.tokenMintA);
        addPubkey(deps, whirlpoolData.tokenMintB);
        addPubkey(deps, whirlpoolData.tokenProgramA);
        addPubkey(deps, whirlpoolData.tokenProgramB);
    }

    const params = context.params;
    if (params) {
        const tickArrays = params.tickArrays ?? [];
        if (Array.isArray(tickArrays)) {
            for (const tickArray of tickArrays) {
                addPubkey(deps, (tickArray as any).address);
                addPubkey(deps, (tickArray as any).publicKey);
                addPubkey(deps, (tickArray as any).key);
            }
        }
        addPubkey(deps, params.fallbackTickArray);
        addPubkeysFromObject(deps, params.tokenExtensionCtx, 0, 2);
        addPubkeysFromObject(deps, params.oracleData, 0, 2);
    }

    return toDynamicDeps(deps);
}

function extractMeteoraDependencies(poolId: string, context: any): AccountDependency[] {
    const deps = new Set<string>();
    addPubkey(deps, poolId);
    addPubkey(deps, SYSVAR_CLOCK_PUBKEY);
    if (!context) return toDynamicDeps(deps);

    const dlmm = context.dlmm;
    addPubkey(deps, dlmm?.pubkey);
    addPubkeysFromObject(deps, dlmm?.lbPair, 0, 2);
    addPubkeysFromObject(deps, dlmm?.binArrayBitmapExtension, 0, 2);
    addPubkeysFromObject(deps, dlmm?.tokenX, 0, 2);
    addPubkeysFromObject(deps, dlmm?.tokenY, 0, 2);
    addPubkeysFromObject(deps, dlmm?.clock, 0, 2);

    const binArrays = context.binArrays;
    if (Array.isArray(binArrays)) {
        for (const binArray of binArrays) {
            addPubkeysFromObject(deps, binArray, 0, 1);
        }
    }

    return toDynamicDeps(deps);
}

function extractDependenciesForContext(args: {
    adapterName: string;
    pool: PoolInfo;
    poolId: string;
    context: any;
}): AccountDependency[] {
    const { adapterName, pool, poolId, context } = args;
    switch (adapterName) {
        case 'Raydium':
            return extractRaydiumDependencies(poolId, pool, context);
        case 'Orca':
            return extractOrcaDependencies(poolId, context);
        case 'Meteora':
            return extractMeteoraDependencies(poolId, context);
        default:
            return [{ pubkey: poolId, scope: 'dynamic' }];
    }
}

function buildPoolRouteIndex(routes: Route[]): Map<string, number[]> {
    const index = new Map<string, number[]>();
    routes.forEach((route, routeIndex) => {
        for (const hop of route.hops) {
            const list = index.get(hop.poolId);
            if (list) {
                list.push(routeIndex);
            } else {
                index.set(hop.poolId, [routeIndex]);
            }
        }
    });
    return index;
}

type PoolLookupEntry = {
    adapter: DexAdapter;
    pool: PoolInfo;
};

function buildPoolLookup(adapters: DexAdapter[]): Map<string, PoolLookupEntry> {
    const lookup = new Map<string, PoolLookupEntry>();
    for (const adapter of adapters) {
        for (const pool of adapter.getAllPools()) {
            if (!lookup.has(pool.id)) {
                lookup.set(pool.id, { adapter, pool });
            }
        }
    }
    return lookup;
}

type RouteStats = {
    score: number;
    lastUpdated: number;
    hits: number;
};

const routeStats = new Map<string, RouteStats>();

function getRouteKey(route: Route): string {
    return route.hops
        .map((hop) => `${hop.poolId}:${hop.inputMint}>${hop.outputMint}`)
        .join('|');
}

function getDecayedRouteScore(entry: RouteStats, now: number): number {
    if (ROUTE_PRIORITY_DECAY_MS <= 0) return entry.score;
    const ageMs = Math.max(0, now - entry.lastUpdated);
    if (ageMs === 0) return entry.score;
    const decay = Math.exp(-ageMs / ROUTE_PRIORITY_DECAY_MS);
    return entry.score * decay;
}

function getRouteScore(route: Route, now: number): number {
    const entry = routeStats.get(getRouteKey(route));
    if (!entry) return 0;
    return getDecayedRouteScore(entry, now);
}

function pruneRouteStats(now: number): void {
    if (ROUTE_STATS_MAX <= 0 || routeStats.size <= ROUTE_STATS_MAX) return;
    const scored = Array.from(routeStats.entries()).map(([key, entry]) => ({
        key,
        score: getDecayedRouteScore(entry, now),
    }));
    scored.sort((a, b) => a.score - b.score);
    const removeCount = routeStats.size - ROUTE_STATS_MAX;
    for (let i = 0; i < removeCount; i += 1) {
        routeStats.delete(scored[i].key);
    }
}

function recordRouteProfit(route: Route, profitLamports: number): void {
    if (profitLamports <= 0) return;
    const now = Date.now();
    const key = getRouteKey(route);
    const entry = routeStats.get(key);
    const baseScore = entry ? getDecayedRouteScore(entry, now) : 0;
    const nextScore = baseScore + profitLamports + Math.max(0, ROUTE_PRIORITY_HIT_BOOST_LAMPORTS);
    const hits = entry ? entry.hits + 1 : 1;
    routeStats.set(key, { score: nextScore, lastUpdated: now, hits });
    pruneRouteStats(now);
}

function orderRoutesForScan(routes: Route[]): Route[] {
    if (!ROUTE_PRIORITY_ENABLED) {
        return [...routes].sort(() => Math.random() - 0.5);
    }
    const now = Date.now();
    const jitter = Math.max(0, ROUTE_PRIORITY_JITTER);
    const scored = routes.map((route) => ({
        route,
        score: getRouteScore(route, now) + (jitter > 0 ? Math.random() * jitter : 0),
    }));
    scored.sort((a, b) => b.score - a.score);
    return scored.map((entry) => entry.route);
}

function selectRoutesForPoolUpdates(args: {
    routes: Route[];
    poolRouteIndex: Map<string, number[]>;
    updatedPools: Set<string>;
    minRoutes: number;
    maxRoutes: number;
}): Route[] {
    const { routes, poolRouteIndex, updatedPools } = args;
    const minRoutes = Math.max(0, args.minRoutes);
    const maxRoutes = Math.max(0, args.maxRoutes);

    if (updatedPools.size === 0) return routes;

    const selected = new Set<number>();
    for (const poolId of updatedPools) {
        const routeIndices = poolRouteIndex.get(poolId);
        if (!routeIndices) continue;
        for (const index of routeIndices) {
            selected.add(index);
            if (maxRoutes > 0 && selected.size >= maxRoutes) break;
        }
        if (maxRoutes > 0 && selected.size >= maxRoutes) break;
    }

    if (selected.size < Math.max(1, minRoutes)) {
        return routes;
    }

    const indices = Array.from(selected);
    if (maxRoutes > 0 && indices.length > maxRoutes) {
        indices.length = maxRoutes;
    }

    return indices.map((index) => routes[index]);
}

async function checkBalanceCircuitBreaker(executeRpcUrl?: string): Promise<boolean> {
    if (!executeRpcUrl || executionConfig.circuitBreakerMinSol <= 0) return false;
    try {
        const connection = new Connection(executeRpcUrl, 'confirmed');

        // Check native SOL balance
        const nativeLamports = await retryRpc(
            () => connection.getBalance(owner.publicKey),
            3,
            200,
            1,
            { retryOnRateLimit: true, rateLimitDelayMs: 1000 }
        );
        const nativeSol = nativeLamports / LAMPORTS_PER_SOL;

        // Check WSOL balance (what the bot actually trades with)
        let wsolSol = 0;
        try {
            const wsolAta = getAssociatedTokenAddressSync(WSOL_MINT, owner.publicKey, true, TOKEN_PROGRAM_ID);
            const wsolAccount = await connection.getTokenAccountBalance(wsolAta);
            wsolSol = parseFloat(wsolAccount.value.uiAmountString || '0');
        } catch {
            // WSOL account might not exist, that's ok
        }

        // Total available = native SOL + WSOL
        const totalSol = nativeSol + wsolSol;

        if (totalSol < executionConfig.circuitBreakerMinSol) {
            // Double-check with a fresh connection to avoid RPC glitches
            await sleep(500);
            const verifyConnection = new Connection(executeRpcUrl, 'confirmed');
            const verifyLamports = await verifyConnection.getBalance(owner.publicKey);
            const verifySol = verifyLamports / LAMPORTS_PER_SOL;

            if (verifySol < executionConfig.circuitBreakerMinSol && nativeSol < executionConfig.circuitBreakerMinSol) {
                console.error(`🛑 Circuit breaker: Total balance ${totalSol.toFixed(6)} SOL (native: ${nativeSol.toFixed(6)}, WSOL: ${wsolSol.toFixed(6)}) < ${executionConfig.circuitBreakerMinSol} SOL`);
                console.error(`   Verified native SOL: ${verifySol.toFixed(6)} SOL`);
                return true;
            } else {
                console.warn(`⚠️ Circuit breaker: First check showed low balance (${totalSol.toFixed(6)} SOL) but verification passed (${verifySol.toFixed(6)} SOL) - RPC glitch, continuing`);
                return false;
            }
        }
        return false;
    } catch (error: any) {
        console.warn(`⚠️ Circuit breaker balance check failed (ignored): ${error.message}`);
        return false;
    }
}

function updateFailureCircuitBreaker(
    executionResult: {
        attempted?: boolean;
        submitted?: boolean;
        reason?: string;
        ignoreCircuitBreaker?: boolean;
        jito?: { enabled?: boolean };
    } | null,
    consecutiveFailures: number
): { consecutiveFailures: number; tripped: boolean } {
    if (!executionResult || !executionResult.attempted) {
        return { consecutiveFailures, tripped: false };
    }
    if (executionResult.submitted) {
        return { consecutiveFailures: 0, tripped: false };
    }
    if (executionResult.ignoreCircuitBreaker) {
        return { consecutiveFailures, tripped: false };
    }
    if (executionResult.jito?.enabled) {
        return { consecutiveFailures, tripped: false };
    }
    const nextFailures = consecutiveFailures + 1;
    const maxFailures = executionConfig.circuitBreakerMaxFailures;
    if (maxFailures > 0 && nextFailures >= maxFailures) {
        console.error(`🛑 Circuit breaker: ${nextFailures} consecutive failed executions`);
        return { consecutiveFailures: nextFailures, tripped: true };
    }
    return { consecutiveFailures: nextFailures, tripped: false };
}

async function waitIfPaused(pauseController?: PauseController): Promise<void> {
    if (!pauseController) return;
    await pauseController.waitIfPaused();
}

interface RetryRpcOptions {
    retryOnRateLimit?: boolean;
    rateLimitDelayMs?: number;
}

async function retryRpc<T>(
    fn: () => Promise<T>,
    maxRetries = 3,
    baseDelayMs = 100,
    tokens = 1,
    options: RetryRpcOptions = {}
): Promise<T> {
    const { retryOnRateLimit = false, rateLimitDelayMs = baseDelayMs * 5 } = options;
    let lastError: any;
    for (let attempt = 0; attempt < maxRetries; attempt += 1) {
        try {
            const limiter = getGlobalRateLimiter();
            await limiter.waitForTokens(Math.max(1, tokens));
            return await fn();
        } catch (error: any) {
            lastError = error;

            // Default: don't retry on rate limit errors unless explicitly enabled
            const errorMsg = error?.message?.toLowerCase() || '';
            if (errorMsg.includes('429') || errorMsg.includes('rate limit') || errorMsg.includes('too many requests')) {
                if (!retryOnRateLimit) {
                    console.warn(`⚠️ Rate limit hit, skipping retries for this operation`);
                    throw error;
                }
                if (attempt === maxRetries - 1) break;
                const backoffMs = Math.max(rateLimitDelayMs, baseDelayMs) * (attempt + 1);
                await sleep(backoffMs);
                continue;
            }

            if (attempt === maxRetries - 1) break;
            await sleep(baseDelayMs * (attempt + 1));
        }
    }
    throw lastError ?? new Error('Max retries exceeded');
}

type ContextCacheEntry = {
    value?: any;
    promise?: Promise<any>;
    timestamp: number;
};

const contextCache = new Map<string, ContextCacheEntry>();
let contextCacheOps = 0;
let prefetchInFlight: Promise<void> | null = null;
let contextCacheHits = 0;
let contextCacheMisses = 0;
let contextCacheStale = 0;
let contextCacheNull = 0;
let contextCacheErrors = 0;
const nullContextLog = new Map<string, number>();
const NULL_CONTEXT_LOG_INTERVAL_MS = 10000;
let lastContextCacheLog = 0;

function maybeLogContextCacheStats(now: number): void {
    if (CONTEXT_CACHE_LOG_INTERVAL_MS <= 0) return;
    if (now - lastContextCacheLog < CONTEXT_CACHE_LOG_INTERVAL_MS) return;
    const total = contextCacheHits + contextCacheMisses + contextCacheStale + contextCacheNull + contextCacheErrors;
    if (total === 0) return;
    console.log(
        `🧠 [Cache] hits=${contextCacheHits} misses=${contextCacheMisses} stale=${contextCacheStale} null=${contextCacheNull} errors=${contextCacheErrors} size=${contextCache.size}`
    );
    contextCacheHits = 0;
    contextCacheMisses = 0;
    contextCacheStale = 0;
    contextCacheNull = 0;
    contextCacheErrors = 0;
    lastContextCacheLog = now;
}

function clearContextCache(): void {
    if (contextCache.size === 0) return;
    contextCache.clear();
    contextCacheOps = 0;
}

function getContextCacheKey(args: {
    adapter: DexAdapter;
    poolId: string;
    inputMint: string;
    amountIn: BN;
    typePool?: string;
}): string {
    const { adapter, poolId, inputMint, amountIn, typePool } = args;
    return [
        adapter.name,
        poolId,
        inputMint,
        amountIn.toString(),
        typePool ?? '',
    ].join('|');
}

function maybePruneContextCache(now: number): void {
    if (CONTEXT_CACHE_TTL_MS <= 0) return;
    contextCacheOps += 1;
    if (contextCacheOps % CONTEXT_CACHE_CLEANUP_EVERY !== 0) return;

    for (const [key, entry] of contextCache) {
        if (now - entry.timestamp > CONTEXT_CACHE_TTL_MS) {
            contextCache.delete(key);
        }
    }

    if (CONTEXT_CACHE_MAX > 0 && contextCache.size > CONTEXT_CACHE_MAX) {
        const entries = Array.from(contextCache.entries()).sort((a, b) => a[1].timestamp - b[1].timestamp);
        for (const [key] of entries) {
            contextCache.delete(key);
            if (contextCache.size <= CONTEXT_CACHE_MAX) break;
        }
    }
}

function invalidateContextCacheForPools(updatedPools: Set<string>): void {
    if (updatedPools.size === 0) return;
    let removed = 0;
    if (contextCache.size > 0) {
        for (const key of contextCache.keys()) {
            const parts = key.split('|');
            if (parts.length < 2) continue;
            if (updatedPools.has(parts[1])) {
                contextCache.delete(key);
                removed += 1;
            }
        }
    }
    if (DEBUG_CACHE && removed > 0) {
        console.log(`🧠 [Cache] Invalidated ${removed} swap contexts (pool updates)`);
    }
    invalidateTemplatesForPools(updatedPools);
}

async function getSwapContextCached(args: {
    adapter: DexAdapter;
    poolId: string;
    inputMint: string;
    amountIn: BN;
    typePool?: string;
    allowRpc?: boolean;
}): Promise<any> {
    const allowRpc = args.allowRpc ?? CONTEXT_ALLOW_RPC;
    if (CONTEXT_CACHE_TTL_MS <= 0) {
        const poolAccount = getPoolAccountSnapshotForContext(args.poolId, true);
        const loader = () => args.adapter.prepareSwapContext({
            poolId: args.poolId,
            inputMint: args.inputMint,
            amountIn: args.amountIn,
            typePool: args.typePool,
            poolAccount,
            allowRpc,
        });
        return allowRpc
            ? retryRpc(loader, 3, 100, RPC_TOKENS_PREPARE_CONTEXT)
            : loader();
    }

    const key = getContextCacheKey(args);
    const now = Date.now();
    const existing = contextCache.get(key);

    if (existing) {
        if (now - existing.timestamp <= CONTEXT_CACHE_TTL_MS) {
            if (Object.prototype.hasOwnProperty.call(existing, 'value')) {
                contextCacheHits += 1;
                maybeLogContextCacheStats(now);
                return existing.value;
            }
            if (existing.promise) {
                contextCacheHits += 1;
                maybeLogContextCacheStats(now);
                return await existing.promise;
            }
        } else {
            contextCache.delete(key);
            contextCacheStale += 1;
        }
    }
    contextCacheMisses += 1;
    maybeLogContextCacheStats(now);

    const poolAccount = getPoolAccountSnapshotForContext(args.poolId, true);
    const loaderFn = () => args.adapter.prepareSwapContext({
        poolId: args.poolId,
        inputMint: args.inputMint,
        amountIn: args.amountIn,
        typePool: args.typePool,
        poolAccount,
        allowRpc,
    });
    const loader = allowRpc
        ? retryRpc(loaderFn, 3, 100, RPC_TOKENS_PREPARE_CONTEXT)
        : loaderFn();

    contextCache.set(key, { promise: loader, timestamp: now });

    try {
        const value = await loader;
        if (!value) {
            contextCacheNull += 1;
            maybeLogContextCacheStats(Date.now());
            if (DEBUG_CACHE) {
                const now = Date.now();
                const lastLogged = nullContextLog.get(key) ?? 0;
                if (now - lastLogged >= NULL_CONTEXT_LOG_INTERVAL_MS) {
                    const hasPoolAccount = poolAccount != null;
                    console.warn(
                        `⚠️ [Cache] NULL context adapter=${args.adapter.name} pool=${args.poolId} mint=${args.inputMint} ` +
                        `type=${args.typePool ?? 'n/a'} allowRpc=${allowRpc} poolAccount=${hasPoolAccount}`
                    );
                    nullContextLog.set(key, now);
                }
            }
            if (!allowRpc && !poolAccount) {
                contextCache.delete(key);
                return value;
            }
        }
        contextCache.set(key, { value, timestamp: Date.now() });
        maybePruneContextCache(Date.now());
        return value;
    } catch (error) {
        contextCacheErrors += 1;
        maybeLogContextCacheStats(Date.now());
        contextCache.delete(key);
        throw error;
    }
}

async function getSwapContextFresh(args: {
    adapter: DexAdapter;
    poolId: string;
    inputMint: string;
    amountIn: BN;
    typePool?: string;
    allowRpc?: boolean;
}): Promise<any> {
    const allowRpc = args.allowRpc ?? CONTEXT_ALLOW_RPC;
    const poolAccount = getPoolAccountSnapshotForContext(args.poolId, false);
    const loader = () => args.adapter.prepareSwapContext({
        poolId: args.poolId,
        inputMint: args.inputMint,
        amountIn: args.amountIn,
        typePool: args.typePool,
        poolAccount,
        allowRpc,
    });
    return allowRpc
        ? retryRpc(loader, 3, 100, RPC_TOKENS_PREPARE_CONTEXT)
        : loader();
}

async function refreshRouteSimulation(args: {
    route: Route;
    hopAdapters: DexAdapter[];
    hopPools: PoolInfo[];
    amountIn: BN;
    baseToken: string;
}): Promise<{ swapResults: SimulateSwapResult[]; contexts: any[] } | null> {
    const { route, hopAdapters, hopPools, amountIn, baseToken } = args;
    let currentMint = route.hops[0]?.inputMint;
    if (currentMint !== baseToken) return null;

    let currentAmount = amountIn;
    const swapResults: SimulateSwapResult[] = [];
    const contexts: any[] = [];

    for (let i = 0; i < route.hops.length; i++) {
        const hop = route.hops[i];
        const pool = hopPools[i];
        const adapter = hopAdapters[i];

        if (hop.inputMint !== currentMint) return null;
        const context = await getSwapContextFresh({
            adapter,
            poolId: pool.id,
            inputMint: hop.inputMint,
            amountIn: currentAmount,
            typePool: pool.type,
            allowRpc: true,
        });
        if (!context) return null;
        contexts.push(context);
        const swap = adapter.simulateWithContext(
            context,
            pool.id,
            hop.inputMint,
            currentAmount,
            pool.type,
        );
        if (!swap || swap.expectedOut.isZero()) return null;
        swapResults.push(swap);
        currentAmount = swap.expectedOut;
        currentMint = hop.outputMint;
    }

    if (currentMint !== baseToken) return null;
    return { swapResults, contexts };
}

async function quoteHopWithLocalEngine(args: {
    adapter: DexAdapter;
    pool: PoolInfo;
    hop: RouteHop;
    amountIn: BN;
    localQuoteEngine: LocalQuoteEngine;
    dependencyRegistry?: AccountDependencyRegistry;
    prefetchAccounts?: (accounts: string[]) => void | Promise<void>;
}): Promise<{
    swap: SimulateSwapResult | null;
    context?: any;
    source: 'local' | 'sdk' | 'none';
    localMs?: number;
    sdkMs?: number;
    abCompared?: boolean;
    abDiffBps?: number;
    abSdkError?: boolean;
}> {
    const { adapter, pool, hop, amountIn, localQuoteEngine, dependencyRegistry, prefetchAccounts } = args;
    const poolAccount = getPoolAccountSnapshotForContext(pool.id, true);
    const dependencyAccounts = dependencyRegistry
        ? dependencyRegistry.getPoolDependencies(pool.id).map((dep) => dep.pubkey)
        : undefined;

    const abEnabled = LOCAL_QUOTE_AB_ENABLED && localQuoteEngine.enabled;
    const shouldCompare = abEnabled && (LOCAL_QUOTE_AB_SAMPLE_RATE >= 1 || Math.random() < LOCAL_QUOTE_AB_SAMPLE_RATE);

    const getSdkQuote = async (): Promise<{ swap: SimulateSwapResult | null; context?: any; sdkMs: number }> => {
        const start = Date.now();
        try {
            const context = await getSwapContextCached({
                adapter,
                poolId: pool.id,
                inputMint: hop.inputMint,
                amountIn,
                typePool: pool.type,
            });
            if (!context) {
                return { swap: null, sdkMs: Date.now() - start };
            }
            const swap = adapter.simulateWithContext(
                context,
                pool.id,
                hop.inputMint,
                amountIn,
                pool.type,
            );
            if (!swap || swap.expectedOut.isZero()) {
                return { swap: null, sdkMs: Date.now() - start };
            }
            return { swap, context, sdkMs: Date.now() - start };
        } catch {
            return { swap: null, sdkMs: Date.now() - start };
        }
    };

    let localMs: number | undefined;
    if (localQuoteEngine.enabled) {
        const localStart = Date.now();
        try {
            const localQuote = await localQuoteEngine.quote({
                adapterName: adapter.name,
                pool,
                poolAccount,
                inputMint: hop.inputMint,
                outputMint: hop.outputMint,
                amountIn,
                dependencyAccounts,
                getAccountSnapshot,
                accountMaxAgeMs: POOL_ACCOUNT_STALE_MAX_MS > 0 ? POOL_ACCOUNT_STALE_MAX_MS : undefined,
                prefetchAccounts,
            });
            localMs = Date.now() - localStart;
            if (localQuote && !localQuote.expectedOut.isZero()) {
                if (!shouldCompare) {
                    return { swap: localQuote, source: 'local', localMs };
                }
                const sdkQuote = await getSdkQuote();
                if (!sdkQuote.swap) {
                    return {
                        swap: localQuote,
                        source: 'local',
                        localMs,
                        sdkMs: sdkQuote.sdkMs,
                        abCompared: true,
                        abSdkError: true,
                    };
                }
                const localOut = new Decimal(localQuote.expectedOut.toString());
                const sdkOut = new Decimal(sdkQuote.swap.expectedOut.toString());
                const abDiffBps = sdkOut.lte(0)
                    ? undefined
                    : localOut.sub(sdkOut).abs().div(sdkOut).mul(10000).toNumber();
                return {
                    swap: localQuote,
                    source: 'local',
                    localMs,
                    sdkMs: sdkQuote.sdkMs,
                    abCompared: true,
                    abDiffBps,
                };
            }
        } catch {
            // Fall back to SDK path below
        }
        if (!localQuoteEngine.fallbackToSdk) {
            const fallbackMs = localMs ?? (Date.now() - localStart);
            return { swap: null, source: 'none', localMs: fallbackMs };
        }
    }

    try {
        const sdkQuote = await getSdkQuote();
        if (!sdkQuote.swap) return { swap: null, source: 'none', localMs, sdkMs: sdkQuote.sdkMs };
        return { swap: sdkQuote.swap, context: sdkQuote.context, source: 'sdk', localMs, sdkMs: sdkQuote.sdkMs };
    } catch {
        return { swap: null, source: 'none' };
    }
}

async function prefetchHotPoolContexts(args: {
    updatedPools: Set<string>;
    poolLookup: Map<string, PoolLookupEntry>;
    amountIn: BN;
    dependencyRegistry?: AccountDependencyRegistry;
    accountUpdateStream?: AccountUpdateStream | null;
    scanConnection?: Connection | null;
}): Promise<void> {
    if (!POOL_STREAM_PREFETCH_ENABLED) return;
    if (CONTEXT_CACHE_TTL_MS <= 0) return;
    if (args.updatedPools.size === 0) return;

    const maxPools = POOL_STREAM_PREFETCH_MAX_POOLS > 0
        ? Math.min(POOL_STREAM_PREFETCH_MAX_POOLS, args.updatedPools.size)
        : args.updatedPools.size;
    const poolIds = Array.from(args.updatedPools).slice(0, maxPools);

    const tasks: Array<() => Promise<string[]>> = [];
    const seenKeys = new Set<string>();

    for (const poolId of poolIds) {
        const entry = args.poolLookup.get(poolId);
        if (!entry) continue;
        const { adapter, pool } = entry;
        const inputMints = [pool.tokenA.address, pool.tokenB.address];
        for (const inputMint of inputMints) {
            const key = getContextCacheKey({
                adapter,
                poolId,
                inputMint,
                amountIn: args.amountIn,
                typePool: pool.type,
            });
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            tasks.push(async () => {
                try {
                    const context = await getSwapContextCached({
                        adapter,
                        poolId,
                        inputMint,
                        amountIn: args.amountIn,
                        typePool: pool.type,
                        allowRpc: true,
                    });
                    if (!context || !args.dependencyRegistry) return [];
                    const deps = extractDependenciesForContext({
                        adapterName: adapter.name,
                        pool,
                        poolId,
                        context,
                    });
                    return mergePoolDependencies(args.dependencyRegistry, poolId, deps);
                } catch {
                    // Ignore prefetch errors
                }
                return [];
            });
        }
    }

    if (tasks.length === 0) return;
    const newlyDiscovered = new Set<string>();
    const concurrency = Math.max(1, POOL_STREAM_PREFETCH_CONCURRENCY);
    for (let i = 0; i < tasks.length; i += concurrency) {
        const batch = tasks.slice(i, i + concurrency);
        const results = await Promise.allSettled(batch.map(task => task()));
        for (const result of results) {
            if (result.status !== 'fulfilled') continue;
            for (const account of result.value) {
                newlyDiscovered.add(account);
            }
        }
    }

    if (newlyDiscovered.size > 0) {
        if (args.accountUpdateStream && args.dependencyRegistry) {
            args.accountUpdateStream.updateAccounts(args.dependencyRegistry.getDynamicAccounts());
        }
        if (args.scanConnection) {
            await prefetchAccounts({
                connection: args.scanConnection,
                accounts: Array.from(newlyDiscovered),
                skipCached: true,
                maxAgeMs: ACCOUNT_PREFETCH_MAX_AGE_MS,
            });
        }
    }
}

async function runBatchWithEarlyExit(args: {
    routes: Route[];
    handler: (route: Route) => Promise<boolean>;
}): Promise<boolean> {
    const { routes, handler } = args;
    if (routes.length === 0) return false;

    return await new Promise((resolve) => {
        let remaining = routes.length;
        let resolved = false;

        const finalize = (result: boolean) => {
            if (resolved) return;
            resolved = true;
            resolve(result);
        };

        for (const route of routes) {
            Promise.resolve()
                .then(() => handler(route))
                .then((result) => {
                    if (resolved) return;
                    if (result) {
                        finalize(true);
                        return;
                    }
                    remaining -= 1;
                    if (remaining === 0) {
                        finalize(false);
                    }
                })
                .catch(() => {
                    if (resolved) return;
                    remaining -= 1;
                    if (remaining === 0) {
                        finalize(false);
                    }
                });
        }
    });
}

async function processRoutesInBatches(args: {
    routes: Route[];
    pauseController?: PauseController;
    handler: (route: Route) => Promise<boolean>;
    batchSize?: number;
    batchDelayMs?: number;
    logBatches?: boolean;
    label?: string;
}): Promise<boolean> {
    const { routes, pauseController, handler } = args;
    const batchSize = Math.max(1, args.batchSize ?? SCAN_BATCH_SIZE);
    const batchDelayMs = Math.max(0, args.batchDelayMs ?? SCAN_BATCH_DELAY_MS);
    const logBatches = args.logBatches ?? true;
    const label = args.label || '🔍 Scanning routes';

    const totalBatches = Math.ceil(routes.length / batchSize);
    const progressManager = logBatches ? getProgressBarManager() : null;
    const bar = progressManager ? progressManager.createBar(label, totalBatches) : null;

    if (logBatches) {
        console.log(`📊 Starting batch processing: ${totalBatches} batches, ${batchSize} routes/batch, ${batchDelayMs}ms delay`);
    }

    let batchNumber = 0;
    for (let i = 0; i < routes.length; i += batchSize) {
        await waitIfPaused(pauseController);
        const batch = routes.slice(i, i + batchSize);

        if (logBatches) {
            console.log(`🔄 Processing batch ${batchNumber + 1}/${totalBatches}...`);
        }
        const shouldStop = await runBatchWithEarlyExit({ routes: batch, handler });
        batchNumber++;
        if (progressManager) {
            progressManager.updateBar(batchNumber);
        }
        if (logBatches) {
            console.log(`✅ Batch ${batchNumber}/${totalBatches} complete`);
        }

        if (shouldStop) {
            if (progressManager) {
                progressManager.stopBar();
            }
            return true;
        }
        if (i + batchSize < routes.length && batchDelayMs > 0) {
            await sleep(batchDelayMs);
        }
    }

    if (progressManager) {
        progressManager.stopBar();
    }
    return false;
}

function formatExecutionLines(result: any): string[] {
    if (!result) return [];
    if (result.submitted) {
        const lines: string[] = [];
        const statusLabel = result.confirmation === 'pending' ? '✅ Submitted' : '✅ Executed';

        if (result.signature) {
            lines.push(`${statusLabel}: https://solscan.io/tx/${result.signature}`);
        } else {
            lines.push(statusLabel);
        }

        // Add Jito info if used
        if (result.jito?.enabled) {
            if (result.jito.tipLamports) {
                lines.push(`💎 Jito Tip: ${(result.jito.tipLamports / 1e9).toFixed(6)} SOL`);
            }
            if (result.jito.bundleId) {
                lines.push(`📦 Jito Bundle: https://jito.wtf/bundle/${result.jito.bundleId}`);
            }
        }
        if (result.sender?.enabled) {
            if (result.sender.submitted) {
                lines.push(`📡 Helius Sender: submitted`);
            } else {
                const errorText = result.sender.error ? result.sender.error.slice(0, 120) : '';
                lines.push(`⚠️ Helius Sender: failed${errorText ? ` (${errorText})` : ''}`);
            }
        }
        if (result.rebate?.enabled) {
            if (result.rebate.submitted) {
                lines.push(`💸 Helius Rebate: submitted`);
            } else {
                const errorText = result.rebate.error ? result.rebate.error.slice(0, 120) : '';
                lines.push(`⚠️ Helius Rebate: failed${errorText ? ` (${errorText})` : ''}`);
            }
        }

        // Add fee info
        if (result.estimatedFeesLamports) {
            lines.push(`⛽ Fees (est): ${(result.estimatedFeesLamports / 1e9).toFixed(6)} SOL`);
        }

        return lines;
    }

    const detailLine = result.details ? `🧩 Details: ${result.details}` : null;
    return [
        `⚠️ Execution skipped: ${result.reason ?? 'unknown'}`,
        ...(detailLine ? [detailLine] : []),
    ];
}

function formatSignedSol(lamports: number): string {
    if (!Number.isFinite(lamports)) return 'n/a';
    const sign = lamports < 0 ? '-' : '';
    return `${sign}${(Math.abs(lamports) / 1e9).toFixed(6)}`;
}

function logCycleSummary(stats: {
    routes: number;
    attempted: number;
    simulated: number;
    unprofitable: number;
    profitable: number;
    errors: number;
    refreshFailed: number;
    profitFaded: number;
    skippedByEdge: number;
    localQuotes: number;
    sdkFallbacks: number;
    localQuoteMsTotal: number;
    localQuoteSamples: number;
    sdkQuoteMsTotal: number;
    sdkQuoteSamples: number;
    abComparisons: number;
    abMismatches: number;
    abSdkErrors: number;
    abMaxDiffBps: number;
    abSumDiffBps: number;
    minProfitLamports: number;
    maxProfitLamports: number;
    sumProfitLamports: number;
    edgeSamples: number;
    edgeMinBps: number;
    edgeMaxBps: number;
    edgeSumBps: number;
    minEdgeSamples: number;
    minEdgeMinBps: number;
    minEdgeMaxBps: number;
    minEdgeSumBps: number;
    failOpenRoutes: number;
    failOpenSimulated: number;
}, minProfitLamports: number): void {
    const avgProfit = stats.simulated > 0
        ? stats.sumProfitLamports / stats.simulated
        : 0;
    const minProfit = stats.simulated > 0 ? stats.minProfitLamports : NaN;
    const maxProfit = stats.simulated > 0 ? stats.maxProfitLamports : NaN;
    const threshold = formatSignedSol(minProfitLamports);

    const parts = [
        `routes=${stats.routes}`,
        `attempted=${stats.attempted}`,
        `simulated=${stats.simulated}`,
        `unprofitable=${stats.unprofitable}`,
        `profitable=${stats.profitable}`,
        `errors=${stats.errors}`,
    ];
    if (stats.skippedByEdge > 0) parts.push(`skippedByEdge=${stats.skippedByEdge}`);
    if (stats.refreshFailed > 0) parts.push(`refreshFail=${stats.refreshFailed}`);
    if (stats.profitFaded > 0) parts.push(`profitFaded=${stats.profitFaded}`);
    if (stats.localQuotes + stats.sdkFallbacks > 0) {
        parts.push(`localQuotes=${stats.localQuotes}`);
        parts.push(`sdkFallbacks=${stats.sdkFallbacks}`);
    }
    if (stats.localQuoteSamples > 0) {
        parts.push(`localAvgMs=${(stats.localQuoteMsTotal / stats.localQuoteSamples).toFixed(1)}`);
    }
    if (stats.sdkQuoteSamples > 0) {
        parts.push(`sdkAvgMs=${(stats.sdkQuoteMsTotal / stats.sdkQuoteSamples).toFixed(1)}`);
    }
    if (stats.abComparisons > 0) {
        const abAvg = stats.abSumDiffBps / stats.abComparisons;
        parts.push(`abSamples=${stats.abComparisons}`);
        parts.push(`abAvgBps=${abAvg.toFixed(2)}`);
        parts.push(`abMaxBps=${stats.abMaxDiffBps.toFixed(2)}`);
        if (stats.abMismatches > 0) parts.push(`abMismatch=${stats.abMismatches}`);
        if (stats.abSdkErrors > 0) parts.push(`abSdkErrors=${stats.abSdkErrors}`);
    }
    if (stats.edgeSamples > 0) {
        const edgeAvg = stats.edgeSumBps / stats.edgeSamples;
        parts.push(`edgeMinBps=${stats.edgeMinBps.toFixed(2)}`);
        parts.push(`edgeAvgBps=${edgeAvg.toFixed(2)}`);
        parts.push(`edgeMaxBps=${stats.edgeMaxBps.toFixed(2)}`);
    }
    if (stats.minEdgeSamples > 0) {
        const minEdgeAvg = stats.minEdgeSumBps / stats.minEdgeSamples;
        parts.push(`minEdgeAvgBps=${minEdgeAvg.toFixed(2)}`);
        parts.push(`minEdgeMaxBps=${stats.minEdgeMaxBps.toFixed(2)}`);
    }
    if (stats.failOpenRoutes > 0) {
        parts.push(`failOpenRoutes=${stats.failOpenRoutes}`);
        if (stats.failOpenSimulated > 0) {
            parts.push(`failOpenSimulated=${stats.failOpenSimulated}`);
        }
    }
    if (stats.simulated > 0) {
        parts.push(`min=${formatSignedSol(minProfit)}`);
        parts.push(`avg=${formatSignedSol(avgProfit)}`);
        parts.push(`max=${formatSignedSol(maxProfit)}`);
        parts.push(`threshold=${threshold}`);
    }
    console.log(`📈 Cycle summary: ${parts.join(' | ')}`);
}

type BucketStats = {
    amountIn: BN;
    attempted: number;
    simulated: number;
    unprofitable: number;
    profitable: number;
    errors: number;
    minProfitLamports: number;
    maxProfitLamports: number;
    sumProfitLamports: number;
};

function initBucketStats(amounts: BN[]): BucketStats[] {
    return amounts.map((amount) => ({
        amountIn: amount,
        attempted: 0,
        simulated: 0,
        unprofitable: 0,
        profitable: 0,
        errors: 0,
        minProfitLamports: Number.POSITIVE_INFINITY,
        maxProfitLamports: Number.NEGATIVE_INFINITY,
        sumProfitLamports: 0,
    }));
}

function logBucketCycleSummary(stats: BucketStats[], minProfitLamports: number): void {
    if (stats.length === 0) return;
    console.log('📊 Bucket scan summary:');
    for (const bucket of stats) {
        const amountSol = new Decimal(bucket.amountIn.toString()).div(1e9).toFixed(3);
        const avgProfit = bucket.simulated > 0
            ? bucket.sumProfitLamports / bucket.simulated
            : 0;
        const minProfit = bucket.simulated > 0 ? bucket.minProfitLamports : NaN;
        const maxProfit = bucket.simulated > 0 ? bucket.maxProfitLamports : NaN;
        const parts = [
            `amount=${amountSol}`,
            `attempted=${bucket.attempted}`,
            `simulated=${bucket.simulated}`,
            `profitable=${bucket.profitable}`,
            `errors=${bucket.errors}`,
        ];
        if (bucket.simulated > 0) {
            parts.push(`min=${formatSignedSol(minProfit)}`);
            parts.push(`avg=${formatSignedSol(avgProfit)}`);
            parts.push(`max=${formatSignedSol(maxProfit)}`);
            parts.push(`threshold=${formatSignedSol(minProfitLamports)}`);
        }
        console.log(`   - ${parts.join(' | ')}`);
    }
}

async function scanRouteBuckets(args: {
    route: Route;
    hopAdapters: DexAdapter[];
    hopPools: PoolInfo[];
    baseToken: string;
    amountIns: BN[];
    bucketStats: BucketStats[];
    minProfitLamports: number;
    localQuoteEngine: LocalQuoteEngine;
    dependencyRegistry?: AccountDependencyRegistry;
    prefetchAccounts?: (accounts: string[]) => void | Promise<void>;
}): Promise<void> {
    const {
        route,
        hopAdapters,
        hopPools,
        baseToken,
        amountIns,
        bucketStats,
        minProfitLamports,
        localQuoteEngine,
        dependencyRegistry,
    } = args;
    if (amountIns.length === 0) return;

    for (let bucketIndex = 0; bucketIndex < amountIns.length; bucketIndex += 1) {
        const amountIn = amountIns[bucketIndex];
        const stats = bucketStats[bucketIndex];
        stats.attempted += 1;

        let currentMint = route.hops[0].inputMint;
        if (currentMint !== baseToken) {
            stats.errors += 1;
            continue;
        }

        let currentAmount = amountIn;
        let failed = false;
        let lastSwap: SimulateSwapResult | null = null;

        for (let i = 0; i < route.hops.length; i++) {
            const hop = route.hops[i];
            const pool = hopPools[i];
            const adapter = hopAdapters[i];

            if (hop.inputMint !== currentMint) {
                failed = true;
                break;
            }

            const quote = await quoteHopWithLocalEngine({
                adapter,
                pool,
                hop,
                amountIn: currentAmount,
                localQuoteEngine,
                dependencyRegistry,
                prefetchAccounts: args.prefetchAccounts,
            });
            const swap = quote.swap;
            if (!swap) {
                failed = true;
                break;
            }

            lastSwap = swap;
            currentAmount = swap.expectedOut;
            currentMint = hop.outputMint;
        }

        if (failed || !lastSwap || currentMint !== baseToken) {
            stats.errors += 1;
            continue;
        }

        const profitLamports = Number(lastSwap.expectedOut.toString()) - Number(amountIn.toString());
        stats.simulated += 1;
        stats.sumProfitLamports += profitLamports;
        stats.minProfitLamports = Math.min(stats.minProfitLamports, profitLamports);
        stats.maxProfitLamports = Math.max(stats.maxProfitLamports, profitLamports);

        if (profitLamports >= minProfitLamports) {
            stats.profitable += 1;
        } else {
            stats.unprofitable += 1;
        }
    }
}

export async function runScannerLoop({
    allRoutes,
    adapters,
    baseToken,
    AMOUNT_IN,
    pauseController,
    stopAfterDeal,
    scanRpcUrl,
    executeRpcUrl,
}: ScannerOptions) {
    console.log('🚀 Starting infinite arbitrage search loop...');
    const scanConnection = scanRpcUrl ? new Connection(scanRpcUrl, 'processed') : null;
    const statusConnection = executeRpcUrl ? new Connection(executeRpcUrl, 'confirmed') : null;
    const executeConnection = executeRpcUrl ? new Connection(executeRpcUrl, 'confirmed') : null;
    const backtestConnection = executeConnection ?? statusConnection ?? scanConnection;
    const jitoConfig = getJitoConfig();
    const localQuoteEngine = createLocalQuoteEngine();
    if (localQuoteEngine.enabled) {
        console.log(
            `🧮 Local quote engine enabled (fallback ${localQuoteEngine.fallbackToSdk ? 'on' : 'off'})`,
        );
    }
    if (statusConnection) {
        if (jitoConfig.enabled) {
            startPendingBundleMonitor(statusConnection);
        } else {
            startPendingTxMonitor(statusConnection);
        }
    }

    let currentRoutes = allRoutes;
    let unprofitableAttempts = 0;
    let scanLoopCount = 0;
    let consecutiveFailures = 0;
    let consecutivePoolErrors = 0;
    let snapshotTimer: NodeJS.Timeout | null = null;
    const cleanupSnapshotTimer = (): void => {
        if (!snapshotTimer) return;
        clearInterval(snapshotTimer);
        snapshotTimer = null;
    };

    const emitMarketSnapshot = async (): Promise<void> => {
        if (!backtestLogger.isEnabled()) return;
        if (!backtestConnection) return;
        try {
            const poolsByDex: Record<string, number> = {};
            let totalPools = 0;
            let activePools = 0;
            const poolIds = collectPoolIds(currentRoutes);
            for (const adapter of adapters) {
                const count = adapter.getAllPools().length;
                poolsByDex[adapter.name] = count;
                totalPools += count;
            }
            if (POOL_ACCOUNT_CACHE_TTL_MS > 0) {
                for (const poolId of poolIds) {
                    const snap = getPoolAccountSnapshot(poolId, POOL_ACCOUNT_CACHE_TTL_MS);
                    if (snap) activePools += 1;
                }
            }

            const routesByHops: Record<number, number> = {};
            for (const route of currentRoutes) {
                const hops = route.hops.length;
                routesByHops[hops] = (routesByHops[hops] ?? 0) + 1;
            }

            let slot = 0;
            let blockTime = 0;
            try {
                slot = await backtestConnection.getSlot('processed');
                const perf = await backtestConnection.getRecentPerformanceSamples(1);
                if (perf && perf.length > 0 && perf[0].numSlots > 0) {
                    blockTime = perf[0].samplePeriodSecs / perf[0].numSlots;
                }
            } catch {
                // ignore
            }

            let priorityFeePercentiles = { p25: 0, p50: 0, p75: 0, p90: 0 };
            try {
                const calculator = getPriorityFeeCalculator(backtestConnection);
                const feeData = await calculator.getPriorityFeeWithCap([owner.publicKey]);
                priorityFeePercentiles = {
                    p25: feeData.p50,
                    p50: feeData.p50,
                    p75: feeData.p75,
                    p90: feeData.p90,
                };
            } catch {
                // ignore
            }

            const topOpportunities = Array.from(routeStats.entries())
                .sort((a, b) => b[1].score - a[1].score)
                .slice(0, 5)
                .map(([key, entry]) => {
                    const route = currentRoutes.find((candidate) => getRouteKey(candidate) === key);
                    const avgProfit = entry.hits > 0 ? entry.score / entry.hits : 0;
                    const profitBps = (avgProfit / Number(AMOUNT_IN.toString())) * 10000;
                    return {
                        routeId: key,
                        profitBps,
                        pools: route ? route.hops.map((hop) => hop.poolId) : [],
                    };
                });

            const snapshot: MarketSnapshotLog = {
                timestamp: new Date().toISOString(),
                slot,
                stats: {
                    totalPools,
                    activePools,
                    totalRoutes: currentRoutes.length,
                    poolsByDex,
                    routesByHops,
                },
                topOpportunities,
                network: {
                    avgSlot: slot,
                    blockTime,
                    priorityFeePercentiles,
                },
            };
            backtestLogger.logSnapshot(snapshot);
        } catch {
            // ignore snapshot errors
        }
    };

    if (backtestLogger.isEnabled() && backtestLogger.getSnapshotIntervalMs() > 0) {
        snapshotTimer = setInterval(() => {
            void emitMarketSnapshot();
        }, backtestLogger.getSnapshotIntervalMs());
        void emitMarketSnapshot();
    }
    let circuitBreakerTripped = false;
    const scanStartTime = Date.now();
    let lastPeriodicRefresh = Date.now();
    let lastAtaRefresh = 0;
    let poolRouteIndex = buildPoolRouteIndex(currentRoutes);
    let poolLookup = buildPoolLookup(adapters);
    let dependencyRegistry = new AccountDependencyRegistry();
    seedPoolDependencies(dependencyRegistry, currentRoutes, poolLookup);
    let lastDependencyLogAt = 0;
    let lastDependencyHydrateAt = 0;
    const logDependencyStats = (): void => {
        if (!DEBUG_CACHE) return;
        const now = Date.now();
        const interval = Math.max(5000, CONTEXT_CACHE_LOG_INTERVAL_MS);
        if (now - lastDependencyLogAt < interval) return;
        const poolIds = collectPoolIds(currentRoutes);
        let poolsWithDeps = 0;
        let poolsOnlySelf = 0;
        let totalDeps = 0;
        for (const poolId of poolIds) {
            const deps = dependencyRegistry.getPoolDependencies(poolId);
            totalDeps += deps.length;
            if (deps.length > 0) poolsWithDeps += 1;
            if (deps.length === 1 && deps[0].pubkey === poolId) poolsOnlySelf += 1;
        }
        const avgDeps = poolIds.length > 0 ? (totalDeps / poolIds.length) : 0;
        const dynamicCount = dependencyRegistry.getDynamicAccounts().length;
        const staticCount = dependencyRegistry.getStaticAccounts().length;
        console.log(
            `🔗 [Deps] pools=${poolIds.length} withDeps=${poolsWithDeps} onlySelf=${poolsOnlySelf} ` +
            `avgDeps=${avgDeps.toFixed(1)} dynamic=${dynamicCount} static=${staticCount}`
        );
        lastDependencyLogAt = now;
    };
    const maybeHydrateDependencies = async (): Promise<void> => {
        if (!DEPENDENCY_HYDRATE_ENABLED || !POOL_STREAM_PREFETCH_ENABLED) return;
        const now = Date.now();
        if (now - lastDependencyHydrateAt < DEPENDENCY_HYDRATE_INTERVAL_MS) return;
        if (prefetchInFlight) return;
        const poolIds = collectPoolIds(currentRoutes);
        const candidates: string[] = [];
        for (const poolId of poolIds) {
            const deps = dependencyRegistry.getPoolDependencies(poolId);
            if (deps.length === 1 && deps[0].pubkey === poolId) {
                candidates.push(poolId);
            }
        }
        if (candidates.length === 0) {
            lastDependencyHydrateAt = now;
            return;
        }
        const maxPools = DEPENDENCY_HYDRATE_MAX_POOLS > 0
            ? Math.min(DEPENDENCY_HYDRATE_MAX_POOLS, candidates.length)
            : candidates.length;
        const updatedPools = new Set(candidates.slice(0, maxPools));
        if (DEBUG_CACHE) {
            console.log(`🔗 [Deps] hydrate=${updatedPools.size}`);
        }
        lastDependencyHydrateAt = now;
        prefetchInFlight = prefetchHotPoolContexts({
            updatedPools,
            poolLookup,
            amountIn: AMOUNT_IN,
            dependencyRegistry,
            accountUpdateStream,
            scanConnection,
        }).finally(() => {
            prefetchInFlight = null;
        });
    };
    const accountUpdateStream = createAccountUpdateStream(dependencyRegistry.getDynamicAccounts());
    const accountStreamEnabled = !!accountUpdateStream;
    if (accountStreamEnabled) {
        console.log(`📡 Account stream enabled (TTL ${ACCOUNT_STREAM_TTL_MS}ms)`);
    }
    const dlmmPrefetchAccounts = (accounts: string[]): void => {
        if ((!scanConnection && !accountUpdateStream) || accounts.length === 0) return;
        const unique = Array.from(new Set(accounts));
        const batch = DLMM_PREFETCH_MAX_ACCOUNTS > 0
            ? unique.slice(0, DLMM_PREFETCH_MAX_ACCOUNTS)
            : unique;
        if (batch.length === 0) return;
        if (accountUpdateStream) {
            try {
                accountUpdateStream.updateAccounts(batch);
            } catch {
                // Ignore stream update errors
            }
        }
        if (scanConnection) {
            void prefetchAccounts({
                connection: scanConnection,
                accounts: batch,
                skipCached: true,
                maxAgeMs: ACCOUNT_PREFETCH_MAX_AGE_MS,
            }).catch(() => {
                // Ignore prefetch errors
            });
        }
    };
    if (ACCOUNT_PREFETCH_ON_START && scanConnection) {
        await prefetchAccounts({
            connection: scanConnection,
            accounts: dependencyRegistry.getDynamicAccounts(),
            skipCached: true,
            maxAgeMs: ACCOUNT_PREFETCH_MAX_AGE_MS,
        });
    }
    if (POOL_STREAM_PREFETCH_ENABLED) {
        await prefetchHotPoolContexts({
            updatedPools: new Set(collectPoolIds(currentRoutes)),
            poolLookup,
            amountIn: AMOUNT_IN,
            dependencyRegistry,
            accountUpdateStream,
            scanConnection,
        });
    }
    const poolUpdateStream: PoolUpdateStream | null = createPoolUpdateStream(collectPoolIds(currentRoutes));
    const poolStreamEnabled = parseBoolEnv(process.env.POOL_STREAM_ENABLED, false) && !!poolUpdateStream;
    if (poolStreamEnabled) {
        console.log(`📡 Pool stream enabled (TTL ${POOL_STREAM_TTL_MS}ms)`);
    }
    let lastPoolStreamLog = 0;
    const bucketScanEnabled = BUCKET_SCAN_ENABLED && BUCKET_SCAN_AMOUNTS.length > 0;
    if (BUCKET_SCAN_ENABLED && BUCKET_SCAN_AMOUNTS.length === 0) {
        console.warn('⚠️ BUCKET_SCAN_ENABLED=true but BUCKET_SCAN_AMOUNTS is empty');
    }
    if (bucketScanEnabled) {
        const amountLabels = BUCKET_SCAN_AMOUNTS
            .map((amount) => new Decimal(amount.toString()).div(1e9).toFixed(3))
            .join(', ');
        console.log(`🪣 Bucket scan enabled: [${amountLabels}] SOL (execution disabled)`);
    }

    if (REACTIVE_SCAN_ENABLED && !accountStreamEnabled) {
        console.warn('⚠️ REACTIVE_SCAN_ENABLED=true but account stream is disabled. Falling back to loop scanner.');
    }

    const applyRefreshedRoutes = async (refreshed: Route[] | null, reason: string): Promise<void> => {
        if (refreshed && refreshed.length > 0) {
            currentRoutes = refreshed;
            poolRouteIndex = buildPoolRouteIndex(currentRoutes);
            poolLookup = buildPoolLookup(adapters);
            dependencyRegistry = new AccountDependencyRegistry();
            seedPoolDependencies(dependencyRegistry, currentRoutes, poolLookup);
            if (accountUpdateStream) {
                accountUpdateStream.updateAccounts(dependencyRegistry.getDynamicAccounts());
            }
            if (ACCOUNT_PREFETCH_ON_START && scanConnection) {
                await prefetchAccounts({
                    connection: scanConnection,
                    accounts: dependencyRegistry.getDynamicAccounts(),
                    skipCached: true,
                    maxAgeMs: ACCOUNT_PREFETCH_MAX_AGE_MS,
                });
            }
            poolUpdateStream?.updatePools(collectPoolIds(currentRoutes));
        } else {
            console.warn(`⚠️ ${reason} returned no routes, keeping current routes`);
        }
    };

    const refreshPoolsAndRoutesIfNeeded = async (): Promise<void> => {
        if (PERIODIC_REFRESH_MS <= 0 || Date.now() - lastPeriodicRefresh < PERIODIC_REFRESH_MS) return;
        const refreshed = await refreshPoolsAndRoutes({
            adapters,
            baseToken,
            executeConnection,
        });
        await applyRefreshedRoutes(refreshed, 'Periodic refresh');
        lastPeriodicRefresh = Date.now();
    };

    const refreshAtaIfNeeded = async (): Promise<void> => {
        if (ATA_REFRESH_INTERVAL_MS <= 0) return;
        if (lastAtaRefresh === 0 || Date.now() - lastAtaRefresh >= ATA_REFRESH_INTERVAL_MS) {
            await refreshAtaAccounts(currentRoutes, executeRpcUrl);
            lastAtaRefresh = Date.now();
        }
    };

    const runScanCycle = async (args: {
        routes: Route[];
        header?: string;
        logSummary?: boolean;
        batchSize?: number;
        batchDelayMs?: number;
        logBatches?: boolean;
        preFilterEnabled?: boolean;
        scanType?: BacktestScanType;
    }): Promise<boolean> => {
        type RouteHopLog = RouteScanLog['route']['hops'][number];
        const randomizedRoutes = orderRoutesForScan(args.routes);
        if (args.header) {
            console.log(`\n${args.header}`);
        }

        const bucketStats = bucketScanEnabled ? initBucketStats(BUCKET_SCAN_AMOUNTS) : null;
        const cycleStats = bucketScanEnabled ? null : {
            routes: randomizedRoutes.length,
            attempted: 0,
            simulated: 0,
            unprofitable: 0,
            profitable: 0,
            errors: 0,
            refreshFailed: 0,
            profitFaded: 0,
            skippedByEdge: 0,
            localQuotes: 0,
            sdkFallbacks: 0,
            localQuoteMsTotal: 0,
            localQuoteSamples: 0,
            sdkQuoteMsTotal: 0,
            sdkQuoteSamples: 0,
            abComparisons: 0,
            abMismatches: 0,
            abSdkErrors: 0,
            abMaxDiffBps: 0,
            abSumDiffBps: 0,
            minProfitLamports: Number.POSITIVE_INFINITY,
            maxProfitLamports: Number.NEGATIVE_INFINITY,
            sumProfitLamports: 0,
            edgeSamples: 0,
            edgeMinBps: Number.POSITIVE_INFINITY,
            edgeMaxBps: Number.NEGATIVE_INFINITY,
            edgeSumBps: 0,
            minEdgeSamples: 0,
            minEdgeMinBps: Number.POSITIVE_INFINITY,
            minEdgeMaxBps: Number.NEGATIVE_INFINITY,
            minEdgeSumBps: 0,
            failOpenRoutes: 0,
            failOpenSimulated: 0,
        };

        type EdgeCandidate = { route: Route; edgeBps: number };
        const preFilterEnabled = args.preFilterEnabled ?? PRE_FILTER_ENABLED;
        const scanType: BacktestScanType = args.scanType ?? 'loop';
        const edgeCandidates: EdgeCandidate[] = preFilterEnabled && PRE_FILTER_FAIL_OPEN_ENABLED ? [] : [];

        const runBatch = async (routes: Route[], enablePreFilter: boolean): Promise<boolean> => {
            return processRoutesInBatches({
                routes,
                pauseController,
                batchSize: args.batchSize,
                batchDelayMs: args.batchDelayMs,
                logBatches: args.logBatches,
                label: args.header,
                handler: async (route) => {
                await waitIfPaused(pauseController);
                if (!route.hops.length) return false;

                const backtestEnabled = backtestLogger.isEnabled();
                const scanId = backtestEnabled ? createScanId() : '';
                const scanTimestamp = new Date().toISOString();
                let decisionAction: RouteScanLog['decision']['action'] = 'skipped_cache';
                let decisionReason: string | undefined;
                let theoreticalEdgeBps = 0;
                let minEdgeBps = 0;
                let quoteSource: RouteScanLog['context']['quoteSource'] = 'none';
                let cacheHit = true;
                let cacheAgeMs = 0;
                let accountsStale = 0;
                let amountOutLamports = 0;
                let grossProfitLamports = 0;
                let netProfitLamports = 0;
                let netProfitBps = 0;
                let expectedSlippageBps = 0;
                let swapFeesLamports = 0;
                let routeSlot = 0;
                const hopLogs: RouteHopLog[] = [];
                const poolAccounts: Array<PoolAccountSnapshot | null> = [];
                const impliedPrices: Array<Decimal | null> = [];
                const minProfitLamportsThreshold = route.hops.length >= 3
                    ? Math.ceil(executionConfig.minProfitLamports * THREE_HOP_MIN_PROFIT_MULTIPLIER)
                    : executionConfig.minProfitLamports;
                const shouldLogRoutes = backtestEnabled && !bucketScanEnabled;

                const hopAdapters: DexAdapter[] = [];
                const hopPools: PoolInfo[] = [];
                let hopContexts: any[] = [];
                for (const hop of route.hops) {
                    const adapter = adapters.find(a => a.name === hop.dex);
                    if (!adapter) return false;
                    const pool = adapter.getAllPools().find(p => p.id === hop.poolId);
                    if (!pool) return false;
                    hopAdapters.push(adapter);
                    hopPools.push(pool);
                }

                if (bucketScanEnabled && bucketStats) {
                    const bucketMinProfitLamports = route.hops.length >= 3
                        ? Math.ceil(executionConfig.minProfitLamports * THREE_HOP_MIN_PROFIT_MULTIPLIER)
                        : executionConfig.minProfitLamports;
                    await scanRouteBuckets({
                        route,
                        hopAdapters,
                        hopPools,
                        baseToken,
                        amountIns: BUCKET_SCAN_AMOUNTS,
                        bucketStats,
                        minProfitLamports: bucketMinProfitLamports,
                        localQuoteEngine,
                        dependencyRegistry,
                        prefetchAccounts: dlmmPrefetchAccounts,
                    });
                    return false;
                }

                if (!cycleStats) return false;

                cycleStats.attempted += 1;

                const shouldComputePrices = enablePreFilter || shouldLogRoutes;
                if (shouldComputePrices) {
                    const hopPrices: Decimal[] = [];
                    for (let i = 0; i < route.hops.length; i++) {
                        const hop = route.hops[i];
                        const pool = hopPools[i];
                        const adapter = hopAdapters[i];
                        const poolAccount = getPoolAccountSnapshotForContext(pool.id, true);
                        poolAccounts.push(poolAccount);
                        const price = getPoolImpliedPrice({
                            adapterName: adapter.name,
                            pool,
                            poolAccount,
                            inputMint: hop.inputMint,
                            outputMint: hop.outputMint,
                            getAccountSnapshot,
                            accountMaxAgeMs: POOL_ACCOUNT_STALE_MAX_MS > 0 ? POOL_ACCOUNT_STALE_MAX_MS : undefined,
                        });
                        impliedPrices.push(price);
                        if (!price) {
                            hopPrices.length = 0;
                            break;
                        }
                        hopPrices.push(price);
                    }

                    if (hopPrices.length === route.hops.length) {
                        const theoreticalEdge = calculateTheoreticalEdge(hopPrices);
                        const minEdge = getMinRequiredEdge({
                            hopPools,
                            amountIn: AMOUNT_IN,
                        });
                        const edgeBps = Number(theoreticalEdge.mul(10000).toString());
                        const minEdgeBpsCandidate = Number(minEdge.mul(10000).toString());
                        if (Number.isFinite(edgeBps)) {
                            theoreticalEdgeBps = edgeBps;
                            cycleStats.edgeSamples += 1;
                            cycleStats.edgeSumBps += edgeBps;
                            cycleStats.edgeMinBps = Math.min(cycleStats.edgeMinBps, edgeBps);
                            cycleStats.edgeMaxBps = Math.max(cycleStats.edgeMaxBps, edgeBps);
                            edgeCandidates.push({ route, edgeBps });
                        }
                        if (Number.isFinite(minEdgeBpsCandidate)) {
                            minEdgeBps = minEdgeBpsCandidate;
                            cycleStats.minEdgeSamples += 1;
                            cycleStats.minEdgeSumBps += minEdgeBpsCandidate;
                            cycleStats.minEdgeMinBps = Math.min(cycleStats.minEdgeMinBps, minEdgeBpsCandidate);
                            cycleStats.minEdgeMaxBps = Math.max(cycleStats.minEdgeMaxBps, minEdgeBpsCandidate);
                        }
                        if (enablePreFilter && theoreticalEdge.lt(minEdge)) {
                            cycleStats.skippedByEdge += 1;
                            decisionAction = 'skipped_prefilter';
                            decisionReason = `edge ${edgeBps.toFixed(2)}bps < min ${minEdgeBpsCandidate.toFixed(2)}bps`;
                            return false;
                        }
                    }
                }

                let swapResults: SimulateSwapResult[] = [];
                const startTime = Date.now();
                try {
                    let currentMint = route.hops[0].inputMint;
                    if (currentMint !== baseToken) {
                        decisionAction = 'skipped_cache';
                        decisionReason = 'Base mint mismatch';
                        return false;
                    }

                    let currentAmount = AMOUNT_IN;

                    for (let i = 0; i < route.hops.length; i++) {
                        const hop = route.hops[i];
                        const pool = hopPools[i];
                        const adapter = hopAdapters[i];

                        if (hop.inputMint !== currentMint) return false;
                        if (pool.tokenA.address !== hop.inputMint && pool.tokenB.address !== hop.inputMint) return false;
                        if (pool.tokenA.address !== hop.outputMint && pool.tokenB.address !== hop.outputMint) return false;

                        const quote = await quoteHopWithLocalEngine({
                            adapter,
                            pool,
                            hop,
                            amountIn: currentAmount,
                            localQuoteEngine,
                            dependencyRegistry,
                            prefetchAccounts: dlmmPrefetchAccounts,
                        });
                        const swap = quote.swap;
                        if (quote.source === 'sdk') {
                            quoteSource = 'sdk';
                        } else if (quote.source === 'local' && quoteSource !== 'sdk') {
                            quoteSource = 'local';
                        } else if (quote.source === 'none' && quoteSource === 'none') {
                            quoteSource = 'none';
                        }
                        if (shouldLogRoutes) {
                            const poolAccount = getPoolAccountSnapshotForContext(pool.id, true);
                            poolAccounts.push(poolAccount);
                            if (!poolAccount) {
                                cacheHit = false;
                            } else {
                                const ageMs = Date.now() - poolAccount.updatedAt;
                                cacheAgeMs = Math.max(cacheAgeMs, ageMs);
                                if (POOL_ACCOUNT_STALE_MAX_MS > 0 && ageMs > POOL_ACCOUNT_STALE_MAX_MS) {
                                    cacheHit = false;
                                }
                                if (!routeSlot && poolAccount.slot) {
                                    routeSlot = poolAccount.slot;
                                }
                            }
                            const deps = dependencyRegistry
                                ? dependencyRegistry.getPoolDependencies(pool.id).map((dep) => dep.pubkey)
                                : undefined;
                            accountsStale += countStaleAccounts(
                                deps,
                                POOL_ACCOUNT_STALE_MAX_MS > 0 ? POOL_ACCOUNT_STALE_MAX_MS : ACCOUNT_PREFETCH_MAX_AGE_MS,
                            );
                        }
                        if (localQuoteEngine.enabled && cycleStats) {
                            if (quote.source === 'local') {
                                cycleStats.localQuotes += 1;
                            } else if (quote.source === 'sdk') {
                                cycleStats.sdkFallbacks += 1;
                            }
                            if (quote.source === 'local' && typeof quote.localMs === 'number') {
                                cycleStats.localQuoteMsTotal += quote.localMs;
                                cycleStats.localQuoteSamples += 1;
                            }
                            if (typeof quote.sdkMs === 'number') {
                                cycleStats.sdkQuoteMsTotal += quote.sdkMs;
                                cycleStats.sdkQuoteSamples += 1;
                            }
                            if (quote.abCompared) {
                                cycleStats.abComparisons += 1;
                                if (typeof quote.abDiffBps === 'number') {
                                    cycleStats.abSumDiffBps += quote.abDiffBps;
                                    cycleStats.abMaxDiffBps = Math.max(cycleStats.abMaxDiffBps, quote.abDiffBps);
                                    if (quote.abDiffBps > LOCAL_QUOTE_AB_MAX_DIFF_BPS) {
                                        cycleStats.abMismatches += 1;
                                    }
                                }
                                if (quote.abSdkError) {
                                    cycleStats.abSdkErrors += 1;
                                }
                            }
                        }
                        if (!swap) {
                            decisionAction = 'skipped_cache';
                            decisionReason = 'Quote unavailable';
                            return false;
                        }
                        if (quote.context) {
                            hopContexts.push(quote.context);
                        }

                        swapResults.push(swap);
                        currentAmount = swap.expectedOut;
                        currentMint = hop.outputMint;
                    }

                    if (currentMint !== baseToken) {
                        decisionAction = 'skipped_cache';
                        decisionReason = 'Route did not return to base token';
                        return false;
                    }

                    let lastSwap = swapResults[swapResults.length - 1];
                    let profit = new Decimal(lastSwap.expectedOut.toString()).sub(AMOUNT_IN.toString());
                    let profitLamports = Number(lastSwap.expectedOut.toString()) - Number(AMOUNT_IN.toString());
                    const minProfitLamports = minProfitLamportsThreshold;
                    amountOutLamports = Number(lastSwap.expectedOut.toString());
                    grossProfitLamports = profitLamports;
                    cycleStats.simulated += 1;
                    cycleStats.sumProfitLamports += profitLamports;
                    cycleStats.minProfitLamports = Math.min(cycleStats.minProfitLamports, profitLamports);
                    cycleStats.maxProfitLamports = Math.max(cycleStats.maxProfitLamports, profitLamports);
                    if (shouldLogRoutes) {
                        const baseDecimals = 9;
                        const executionPrices = swapResults.map((swap) =>
                            new Decimal(swap.executionPrice.toString()).div(1e9),
                        );
                        const feeTotals = swapResults.map((swap) => swap.feeAmount ?? new BN(0));
                        const feeConverted = feeTotals.map((feeAmount, index) => {
                            const inputMint = route.hops[index].inputMint;
                            const inputDecimals = getTokenDecimalsForMint(inputMint, hopPools[index]);
                            const feeInput = toDecimalAmount(feeAmount, inputDecimals);
                            let conversion = new Decimal(1);
                            for (let j = index; j < executionPrices.length; j += 1) {
                                conversion = conversion.mul(executionPrices[j]);
                            }
                            return feeInput.mul(conversion);
                        });
                        const totalFeeBase = feeConverted.reduce((sum, value) => sum.add(value), new Decimal(0));
                        swapFeesLamports = Number(fromDecimalAmount(totalFeeBase, baseDecimals).toFixed(0));

                        expectedSlippageBps = swapResults.reduce((sum, swap, index) => {
                            const priceImpact = computePriceImpactBps(impliedPrices[index], swap.executionPrice);
                            return sum + priceImpact;
                        }, 0);

                        for (let i = 0; i < route.hops.length; i++) {
                            const hop = route.hops[i];
                            const pool = hopPools[i];
                            const swap = swapResults[i];
                            const priceImpactBps = computePriceImpactBps(impliedPrices[i], swap.executionPrice);
                            hopLogs.push({
                                dex: hop.dex as RouteHopLog['dex'],
                                poolType: pool.type,
                                poolId: pool.id,
                                inputMint: hop.inputMint,
                                outputMint: hop.outputMint,
                                inputSymbol: hop.inputSymbol,
                                outputSymbol: hop.outputSymbol,
                                poolTvl: pool.tvl ?? 0,
                                poolVolume24h: pool.volume24h ?? 0,
                                feeRate: typeof pool.feeRate === 'number' ? pool.feeRate : Number(pool.feeRate ?? 0),
                                amountIn: Number(i === 0 ? AMOUNT_IN.toString() : swapResults[i - 1].expectedOut.toString()),
                                amountOut: Number(swap.expectedOut.toString()),
                                priceImpactBps,
                                activeBinId: swap.activeBinId,
                                binArraysUsed: swap.binArraysUsed,
                            });
                        }
                    }

                    const baseFeeLamports = 5000;
                    const priorityFeeLamports = (!parseBoolEnv(process.env.JITO_ENABLED ?? process.env.JITO_ENABLE, true) || parseBoolEnv(process.env.HELIUS_SENDER_ENABLED, false))
                        ? Math.ceil((executionConfig.computeUnitLimit * executionConfig.priorityFeeMicroLamports) / 1_000_000)
                        : 0;
                    const tipLamports = parseBoolEnv(process.env.HELIUS_SENDER_ENABLED, false)
                        ? parseNumberEnv(process.env.HELIUS_SENDER_MIN_TIP_LAMPORTS, 0)
                        : parseBoolEnv(process.env.JITO_ENABLED ?? process.env.JITO_ENABLE, true)
                            ? parseNumberEnv(process.env.JITO_MIN_TIP_LAMPORTS, 0)
                            : 0;
                    const externalFeesLamports = baseFeeLamports + priorityFeeLamports + tipLamports;
                    const totalFeesLamports = swapFeesLamports + externalFeesLamports;
                    netProfitLamports = profitLamports - externalFeesLamports;
                    netProfitBps = new Decimal(netProfitLamports)
                        .mul(10000)
                        .div(new Decimal(AMOUNT_IN.toString()))
                        .toNumber();
                    // Only consider profitable if profit exceeds minimum threshold (Jito tip + fees)
                    if (profit.gte(minProfitLamports)) {
                        cycleStats.profitable += 1;
                        const scanTime = Date.now() - startTime;

                        // Skip stale opportunities - if scan took too long, price likely moved
                        if (scanTime > SCAN_MAX_TIME_MS) {
                            console.log(`⏭️  Skipping stale opportunity: scan took ${scanTime}ms > ${SCAN_MAX_TIME_MS}ms`);
                            decisionAction = 'skipped_slippage';
                            decisionReason = `stale: ${scanTime}ms > ${SCAN_MAX_TIME_MS}ms`;
                            return false;
                        }

                        const profitSOL = profit.div(1e9);
                        const dexPath = route.hops.map(hop => hop.dex).join(' → ');
                        console.log(`💡 Potential profit found: ${profitSOL.toFixed(9)} SOL on ${dexPath}`);

                        let executionResult = null;
                        if (executionConfig.enabled) {
                            await waitIfPaused(pauseController);
                            let preExecutionBalance: number | null = null;
                            if (backtestEnabled && backtestConnection) {
                                try {
                                    preExecutionBalance = await backtestConnection.getBalance(owner.publicKey);
                                } catch {
                                    preExecutionBalance = null;
                                }
                            }
                            const refreshed = await refreshRouteSimulation({
                                route,
                                hopAdapters,
                                hopPools,
                                amountIn: AMOUNT_IN,
                                baseToken,
                            });
                            if (!refreshed) {
                                cycleStats.refreshFailed += 1;
                                console.log('⏭️  Refresh failed, skipping execution');
                                decisionAction = 'skipped_cache';
                                decisionReason = 'refresh_failed';
                                return false;
                            }
                            hopContexts = refreshed.contexts;
                            swapResults = refreshed.swapResults;
                            lastSwap = swapResults[swapResults.length - 1];
                            profit = new Decimal(lastSwap.expectedOut.toString()).sub(AMOUNT_IN.toString());
                            profitLamports = Number(lastSwap.expectedOut.toString()) - Number(AMOUNT_IN.toString());
                            if (profit.lt(executionConfig.minProfitLamports)) {
                                cycleStats.profitFaded += 1;
                                console.log(`⏭️  Profit faded after refresh: ${profit.toFixed(9)} SOL`);
                                decisionAction = 'skipped_profit';
                                decisionReason = 'profit_faded';
                                return false;
                            }
                            recordRouteProfit(route, Math.max(0, profitLamports));
                            executionResult = await executeAtomicArb({
                                route,
                                hopAdapters,
                                hopPools,
                                hopContexts,
                                swapResults,
                                amountIn: AMOUNT_IN,
                                baseMint: baseToken,
                                rpcUrl: executeRpcUrl,
                                scanStartTime: startTime,
                                expectedProfitLamports: profitLamports,
                            });
                            if (backtestEnabled && executionResult?.attempted) {
                                let postExecutionBalance: number | null = null;
                                if (backtestConnection && executionResult.submitted) {
                                    try {
                                        postExecutionBalance = await backtestConnection.getBalance(owner.publicKey);
                                    } catch {
                                        postExecutionBalance = null;
                                    }
                                }
                                const totalTimeMs = executionResult.totalTimeMs ?? 0;
                                const timings = executionResult.timings ?? {};
                                const buildTimeMs = Object.entries(timings)
                                    .filter(([key]) => !['send_transaction', 'queue_confirmation'].includes(key))
                                    .reduce((sum, [, value]) => sum + value, 0);
                                const sendTimeMs = timings.send_transaction ?? 0;
                                const confirmTimeMs = timings.queue_confirmation ?? 0;
                                const status: ExecutionLog['result']['status'] = executionResult.submitted
                                    ? 'success'
                                    : (executionResult.reason?.includes('slippage') ? 'slippage_exceeded' : 'failed');

                                const executionLog: ExecutionLog = {
                                    routeScanId: scanId,
                                    timestamp: new Date().toISOString(),
                                    preExecution: {
                                        walletBalance: preExecutionBalance ?? 0,
                                        expectedProfit: profitLamports,
                                        priorityFeeUsed: executionResult.priorityFeeLamports ?? 0,
                                        computeUnitsRequested: executionResult.computeUnitLimit ?? executionConfig.computeUnitLimit,
                                    },
                                    result: {
                                        status,
                                        signature: executionResult.signature,
                                        slot: executionResult.signature ? routeSlot : undefined,
                                        actualAmountOut: undefined,
                                        actualProfit: undefined,
                                        actualSlippageBps: undefined,
                                        buildTimeMs,
                                        sendTimeMs,
                                        confirmTimeMs,
                                        totalTimeMs,
                                        errorCode: executionResult.reason,
                                        errorMessage: executionResult.details,
                                        failedAtHop: undefined,
                                    },
                                    postExecution: postExecutionBalance !== null
                                        ? {
                                            walletBalance: postExecutionBalance,
                                            balanceChange: postExecutionBalance - (preExecutionBalance ?? 0),
                                        }
                                        : undefined,
                                };
                                backtestLogger.logExecution(executionLog);
                            }
                        } else {
                            recordRouteProfit(route, Math.max(0, profitLamports));
                            decisionAction = 'attempted';
                            decisionReason = 'execution_disabled';
                        }

                        const profitToken = profit.div(1e9);
                        const priceWsolUsdt = new Decimal(152); // TODO: can fetch dynamically
                        const profitUsdt = profitToken.mul(priceWsolUsdt);

                        const elapsed = Date.now() - startTime;
                        const time = `${Math.floor(elapsed / 1000)}s ${elapsed % 1000}ms`;

                        const priceLines = swapResults.map((swap, index) => {
                            const hop = route.hops[index];
                            const price = new Decimal(swap.executionPrice.toString()).div(1e9);
                            return `   - ${hop.inputSymbol} → ${hop.outputSymbol}: ${price.toFixed(9)}`;
                        });

                        const message = [
                            `🏦 Exchanges: ${route.hops.map(hop => hop.dex).join(' → ')}`,
                            `🔀 Route: ${[route.hops[0].inputSymbol, ...route.hops.map(hop => hop.outputSymbol)].join(' → ')}`,
                            `🆔 Pool IDs: ${route.hops.map(hop => `[${hop.poolId.slice(0, 7)}](https://solscan.io/account/${hop.poolId})`).join(' → ')}`,
                            `📦 Pool Types: ${hopPools.map(pool => pool.type).join(' → ')}`,
                            `🧮 Execution Price:`,
                            ...priceLines,
                            `💰 In: ${(Number(AMOUNT_IN.toString()) / 1e9).toFixed(9)} ${route.fromSymbol}`,
                            `🎯 Out: ${(Number(lastSwap.expectedOut.toString()) / 1e9).toFixed(9)} ${route.fromSymbol}`,
                            `📈 *Profit ${route.fromSymbol}*: ${profitToken.toFixed(9)}`,
                            `💵 *Profit USDT*: ${profitUsdt.toFixed(9)}`,
                            `🕒 Found in: ${time}`,
                            `🔄 Unprofitable routes before: ${unprofitableAttempts}`,
                            ...formatExecutionLines(executionResult),
                        ].join('\n');

                        // Always send to Telegram (even in fast/quiet mode)
                        await sendTelegramMessage(message);

                        // Only log to console if not quiet
                        if (!executionConfig.quiet) {
                            console.log('\n' + message + '\n');
                        }

                        const failureState = updateFailureCircuitBreaker(executionResult, consecutiveFailures);
                        consecutiveFailures = failureState.consecutiveFailures;
                        if (failureState.tripped) {
                            circuitBreakerTripped = true;
                            return true;
                        }

                        unprofitableAttempts = 0;

                        if (executionResult?.submitted) {
                            decisionAction = 'executed';
                            if (stopAfterDeal) {
                                console.log('🛑 Stop-after-deal enabled. Exiting.');
                            } else if (!executionConfig.quiet) {
                                console.log('🔄 Execution submitted. Restarting scan cycle for fresh data.');
                            }
                            return true;
                        }
                        decisionAction = 'attempted';
                        decisionReason = executionResult?.reason;
                    } else {
                        unprofitableAttempts++;
                        cycleStats.unprofitable += 1;
                        decisionAction = 'skipped_profit';
                        decisionReason = `profit ${profitLamports} < min ${minProfitLamports}`;
                        if (!executionConfig.quiet && unprofitableAttempts % 10 === 0) {
                            console.log(`📊 Scanned ${unprofitableAttempts} unprofitable routes...`);
                        }
                    }
                } catch (err: any) {
                    cycleStats.errors += 1;
                    decisionAction = 'skipped_cache';
                    decisionReason = err?.message ? String(err.message) : 'simulation_error';
                    if (!executionConfig.quiet) {
                        console.warn(`❌ Simulation error for ${route.hops.map(hop => hop.dex).join(' → ')}: ${err.message}`);
                    }
                }
                finally {
                    if (shouldLogRoutes) {
                        const now = Date.now();
                        if (poolAccounts.length > 0) {
                            for (const snap of poolAccounts) {
                                if (!snap) {
                                    cacheHit = false;
                                    continue;
                                }
                                cacheAgeMs = Math.max(cacheAgeMs, now - snap.updatedAt);
                            }
                        }
                        if (!routeSlot && poolAccounts.length > 0) {
                            const slotCandidate = poolAccounts.find((snap) => snap?.slot)?.slot;
                            if (slotCandidate) routeSlot = slotCandidate;
                        }
                        const totalHops = route.hops.length;
                        const uniqueDexes = new Set(route.hops.map((hop) => hop.dex)).size;
                        const hasToken2022 = swapResults.some((swap) => !!swap.hasToken2022);
                        const amountInLamports = Number(AMOUNT_IN.toString());
                        if (!amountOutLamports && swapResults.length > 0) {
                            amountOutLamports = Number(swapResults[swapResults.length - 1].expectedOut.toString());
                            grossProfitLamports = amountOutLamports - amountInLamports;
                        }

                        const baseFeeLamports = 5000;
                        const priorityFeeLamports = (!parseBoolEnv(process.env.JITO_ENABLED ?? process.env.JITO_ENABLE, true) || parseBoolEnv(process.env.HELIUS_SENDER_ENABLED, false))
                            ? Math.ceil((executionConfig.computeUnitLimit * executionConfig.priorityFeeMicroLamports) / 1_000_000)
                            : 0;
                        const tipLamports = parseBoolEnv(process.env.HELIUS_SENDER_ENABLED, false)
                            ? parseNumberEnv(process.env.HELIUS_SENDER_MIN_TIP_LAMPORTS, 0)
                            : parseBoolEnv(process.env.JITO_ENABLED ?? process.env.JITO_ENABLE, true)
                                ? parseNumberEnv(process.env.JITO_MIN_TIP_LAMPORTS, 0)
                                : 0;
                        const externalFees = baseFeeLamports + priorityFeeLamports + tipLamports;
                        const totalFees = swapFeesLamports + externalFees;
                        if (!netProfitLamports && amountOutLamports) {
                            netProfitLamports = grossProfitLamports - externalFees;
                            netProfitBps = amountInLamports > 0
                                ? new Decimal(netProfitLamports).mul(10000).div(amountInLamports).toNumber()
                                : 0;
                        }

                        const maxSlippage = executionConfig.maxSlippageBps;
                        const worstCaseOut = new Decimal(amountOutLamports)
                            .mul(new Decimal(1).minus(new Decimal(maxSlippage).div(10000)));
                        const worstCaseProfit = worstCaseOut.sub(amountInLamports).sub(externalFees).toNumber();

                        const edgeThreshold = minEdgeBps || PRE_FILTER_MIN_EDGE_BPS;
                        const routeLog: RouteScanLog = {
                            id: scanId,
                            timestamp: scanTimestamp,
                            slot: routeSlot,
                            scanType,
                            route: {
                                hops: hopLogs.length > 0 ? hopLogs : route.hops.map((hop, index) => ({
                                    dex: hop.dex as RouteHopLog['dex'],
                                    poolType: hopPools[index]?.type ?? 'unknown',
                                    poolId: hop.poolId,
                                    inputMint: hop.inputMint,
                                    outputMint: hop.outputMint,
                                    inputSymbol: hop.inputSymbol,
                                    outputSymbol: hop.outputSymbol,
                                    poolTvl: hopPools[index]?.tvl ?? 0,
                                    poolVolume24h: hopPools[index]?.volume24h ?? 0,
                                    feeRate: typeof hopPools[index]?.feeRate === 'number' ? (hopPools[index]?.feeRate as number) : Number(hopPools[index]?.feeRate ?? 0),
                                    amountIn: 0,
                                    amountOut: 0,
                                    priceImpactBps: 0,
                                })),
                                totalHops,
                                uniqueDexes,
                                hasToken2022,
                            },
                            calculation: {
                                amountIn: amountInLamports,
                                amountOut: amountOutLamports,
                                grossProfit: grossProfitLamports,
                                fees: {
                                    swapFeesTotal: swapFeesLamports,
                                    priorityFee: priorityFeeLamports + tipLamports,
                                    networkFee: baseFeeLamports,
                                    totalFees,
                                },
                                netProfit: netProfitLamports,
                                netProfitBps,
                                theoreticalEdgeBps,
                                expectedSlippageBps,
                                worstCaseProfit,
                            },
                            decision: {
                                action: decisionAction,
                                reason: decisionReason,
                                thresholds: {
                                    minProfitLamports: minProfitLamportsThreshold,
                                    minEdgeBps: edgeThreshold,
                                    maxSlippageBps: executionConfig.maxSlippageBps,
                                },
                                profitVsThreshold: minProfitLamportsThreshold > 0
                                    ? netProfitLamports / minProfitLamportsThreshold
                                    : 0,
                                edgeVsThreshold: edgeThreshold > 0
                                    ? theoreticalEdgeBps / edgeThreshold
                                    : 0,
                            },
                            context: {
                                cacheHit,
                                cacheAge: cacheAgeMs,
                                accountsStale,
                                quoteSource,
                            },
                        };

                        backtestLogger.logRoute(routeLog);
                    }
                }
                return false;
            },
            });
        };

        let shouldStop = await runBatch(randomizedRoutes, preFilterEnabled);

        if (
            cycleStats &&
            preFilterEnabled &&
            PRE_FILTER_FAIL_OPEN_ENABLED &&
            PRE_FILTER_FAIL_OPEN_ROUTES > 0 &&
            cycleStats.simulated === 0 &&
            cycleStats.skippedByEdge >= cycleStats.routes &&
            edgeCandidates.length > 0
        ) {
            const failOpenRoutes = edgeCandidates
                .sort((a, b) => b.edgeBps - a.edgeBps)
                .slice(0, PRE_FILTER_FAIL_OPEN_ROUTES)
                .map((entry) => entry.route);

            if (failOpenRoutes.length > 0) {
                cycleStats.failOpenRoutes = failOpenRoutes.length;
                if (!executionConfig.quiet) {
                    console.log(`⚠️ Pre-filter skipped all routes; fail-open scanning top ${failOpenRoutes.length}`);
                }
                const simulatedBefore = cycleStats.simulated;
                const failOpenStop = await runBatch(failOpenRoutes, false);
                cycleStats.failOpenSimulated = cycleStats.simulated - simulatedBefore;
                shouldStop = shouldStop || failOpenStop;
            }
        }

        if (bucketStats) {
            if (args.logSummary !== false) {
                logBucketCycleSummary(bucketStats, executionConfig.minProfitLamports);
            }
        } else if (cycleStats) {
            if (args.logSummary !== false) {
                logCycleSummary(cycleStats, executionConfig.minProfitLamports);
            }
            if (POOL_ERROR_REFRESH_THRESHOLD > 0) {
                if (cycleStats.errors > 0) {
                    consecutivePoolErrors += 1;
                } else {
                    consecutivePoolErrors = 0;
                }
            }
        }

        return shouldStop;
    };

    if (REACTIVE_SCAN_ENABLED && accountStreamEnabled) {
        console.log(`⚡ Reactive scanner enabled (debounce ${REACTIVE_SCAN_DEBOUNCE_MS}ms, max routes ${REACTIVE_SCAN_MAX_ROUTES})`);

        let reactiveScanCount = 0;
        let lastReactiveLogAt = Date.now();
        let reactiveWindowScans = 0;
        let reactiveWindowRoutes = 0;
        let reactiveWindowPools = 0;
        let reactiveWindowDurationMs = 0;
        let reactiveWindowMaxDurationMs = 0;
        let reactiveWindowSkippedNoPools = 0;
        let reactiveWindowSkippedFull = 0;
        let reactiveWindowTrimmedFull = 0;
        let pendingAccounts = new Set<string>();
        let lastFallbackAt = Date.now();
        let scansSinceLastFallback = 0;
        let fallbackInFlight = false;
        let scanTimer: NodeJS.Timeout | null = null;
        let scanInFlight = false;
        let scanQueued = false;
        let stopRequested = false;
        let maintenanceInFlight = false;
        let stopResolve: (() => void) | null = null;
        const stopPromise = new Promise<void>((resolve) => {
            stopResolve = resolve;
        });

        const shouldLogReactive = (): boolean => {
            if (REACTIVE_SCAN_LOG_EVERY_MS <= 0) return false;
            const now = Date.now();
            return now - lastReactiveLogAt >= REACTIVE_SCAN_LOG_EVERY_MS;
        };

        const resetReactiveWindow = (): void => {
            reactiveWindowScans = 0;
            reactiveWindowRoutes = 0;
            reactiveWindowPools = 0;
            reactiveWindowDurationMs = 0;
            reactiveWindowMaxDurationMs = 0;
            reactiveWindowSkippedNoPools = 0;
            reactiveWindowSkippedFull = 0;
            reactiveWindowTrimmedFull = 0;
        };

        const recordReactiveScan = (routes: number, pools: number, durationMs: number, trimmedFull: boolean): void => {
            reactiveScanCount += 1;
            scansSinceLastFallback += 1;
            reactiveWindowScans += 1;
            reactiveWindowRoutes += routes;
            reactiveWindowPools += pools;
            reactiveWindowDurationMs += durationMs;
            reactiveWindowMaxDurationMs = Math.max(reactiveWindowMaxDurationMs, durationMs);
            if (trimmedFull) {
                reactiveWindowTrimmedFull += 1;
            }
        };

        const recordReactiveSkip = (reason: 'no-pools' | 'full-scan'): void => {
            if (reason === 'no-pools') {
                reactiveWindowSkippedNoPools += 1;
            } else {
                reactiveWindowSkippedFull += 1;
            }
        };

        const logReactiveStats = (): void => {
            if (REACTIVE_SCAN_LOG_EVERY_MS <= 0) return;
            const now = Date.now();
            if (!shouldLogReactive()) return;
            const windowMs = Math.max(1, now - lastReactiveLogAt);
            const scans = reactiveWindowScans;
            if (
                scans === 0 &&
                reactiveWindowSkippedNoPools === 0 &&
                reactiveWindowSkippedFull === 0 &&
                reactiveWindowTrimmedFull === 0
            ) {
                lastReactiveLogAt = now;
                return;
            }

            const scansPerSec = scans > 0 ? (scans / (windowMs / 1000)).toFixed(2) : '0.00';
            const avgLatency = scans > 0 ? reactiveWindowDurationMs / scans : 0;
            const avgRoutes = scans > 0 ? reactiveWindowRoutes / scans : 0;
            const avgPools = scans > 0 ? reactiveWindowPools / scans : 0;

            console.log(
                `⚡ Reactive stats: scans=${scans} (${scansPerSec}/s) avg=${avgLatency.toFixed(1)}ms ` +
                `max=${reactiveWindowMaxDurationMs.toFixed(1)}ms avgRoutes=${avgRoutes.toFixed(1)} ` +
                `avgPools=${avgPools.toFixed(1)} skippedNoPools=${reactiveWindowSkippedNoPools} ` +
                `skippedFull=${reactiveWindowSkippedFull} trimmedFull=${reactiveWindowTrimmedFull}`,
            );

            lastReactiveLogAt = now;
            resetReactiveWindow();
        };

        const requestStop = (reason: string): void => {
            if (stopRequested) return;
            stopRequested = true;
            console.warn(reason);
            if (scanTimer) {
                clearTimeout(scanTimer);
                scanTimer = null;
            }
            accountUpdateStream?.stop();
            poolUpdateStream?.stop();
            if (stopResolve) {
                stopResolve();
                stopResolve = null;
            }
        };

        const runMaintenance = async (): Promise<void> => {
            if (stopRequested) return;
            if (await checkBalanceCircuitBreaker(executeRpcUrl)) {
                requestStop('🛑 Circuit breaker tripped (balance)');
                return;
            }
            await refreshPoolsAndRoutesIfNeeded();
            await refreshAtaIfNeeded();
            logMemoryUsage();
            logDependencyStats();
            await maybeHydrateDependencies();

            if (
                POOL_ERROR_REFRESH_THRESHOLD > 0 &&
                consecutivePoolErrors >= POOL_ERROR_REFRESH_THRESHOLD
            ) {
                console.warn('🔄 Pool error threshold reached, refreshing pools and routes...');
                const refreshed = await refreshPoolsAndRoutes({
                    adapters,
                    baseToken,
                    executeConnection,
                });
                await applyRefreshedRoutes(refreshed, 'Pool error refresh');
                consecutivePoolErrors = 0;
                lastPeriodicRefresh = Date.now();
            }

            if (
                CONTEXT_CACHE_MIN_SIZE > 0 &&
                contextCache.size < CONTEXT_CACHE_MIN_SIZE &&
                !prefetchInFlight
            ) {
                console.warn(`⚠️ [Cache] Critically low: ${contextCache.size} items`);
                prefetchInFlight = prefetchHotPoolContexts({
                    updatedPools: new Set(collectPoolIds(currentRoutes)),
                    poolLookup,
                    amountIn: AMOUNT_IN,
                    dependencyRegistry,
                    accountUpdateStream,
                    scanConnection,
                }).finally(() => {
                    prefetchInFlight = null;
                });
            }

            if (
                REACTIVE_FALLBACK_ENABLED &&
                REACTIVE_FALLBACK_INTERVAL_MS > 0 &&
                Date.now() - lastFallbackAt >= REACTIVE_FALLBACK_INTERVAL_MS
            ) {
                const scansInWindow = scansSinceLastFallback;
                const shouldFallback = scansInWindow < REACTIVE_FALLBACK_MIN_SCANS;

                lastFallbackAt = Date.now();
                scansSinceLastFallback = 0;

                if (DEBUG_CACHE) {
                    console.log(
                        `🔍 [Fallback check] scans=${scansInWindow} need<${REACTIVE_FALLBACK_MIN_SCANS} shouldFallback=${shouldFallback} fallbackInFlight=${fallbackInFlight} scanInFlight=${scanInFlight}`,
                    );
                }

                if (shouldFallback && !fallbackInFlight && !scanInFlight) {
                    console.log(
                        `🔁 Reactive fallback triggered (${scansInWindow} scans in last ${REACTIVE_FALLBACK_INTERVAL_MS}ms)`,
                    );
                    fallbackInFlight = true;
                    try {
                        const header = `🔁 Reactive fallback scan | routes=${currentRoutes.length}`;
                        const shouldStop = await runScanCycle({
                            routes: currentRoutes,
                            header,
                            logSummary: true,
                            batchSize: SCAN_BATCH_SIZE,
                            batchDelayMs: SCAN_BATCH_DELAY_MS,
                            logBatches: false,
                            scanType: 'fallback',
                        });
                        if (shouldStop || circuitBreakerTripped) {
                            requestStop('🛑 Reactive fallback stop requested.');
                        }
                    } finally {
                        fallbackInFlight = false;
                    }
                }
            }
        };

        const scheduleScan = (): void => {
            if (stopRequested) return;
            if (scanTimer) return;
            scanTimer = setTimeout(() => {
                scanTimer = null;
                void runReactiveScan();
            }, Math.max(0, REACTIVE_SCAN_DEBOUNCE_MS));
        };

        const runReactiveScan = async (): Promise<void> => {
            if (stopRequested) return;
            if (scanInFlight) {
                if (DEBUG_CACHE) {
                    console.log(`🔍 [Debug] runReactiveScan: scanInFlight=true, queuing`);
                }
                scanQueued = true;
                return;
            }
            scanInFlight = true;

            const accounts = Array.from(pendingAccounts);
            pendingAccounts = new Set<string>();
            if (accounts.length === 0) {
                if (DEBUG_CACHE) {
                    console.log(`🔍 [Debug] runReactiveScan: no pending accounts`);
                }
                scanInFlight = false;
                return;
            }
            if (DEBUG_CACHE) {
                console.log(`🔍 [Debug] runReactiveScan: processing ${accounts.length} accounts`);
            }

            const updatedPools = new Set<string>();
            for (const account of accounts) {
                const pools = dependencyRegistry.getPoolsForAccount(account);
                for (const poolId of pools) {
                    updatedPools.add(poolId);
                }
            }

            if (updatedPools.size === 0) {
                if (DEBUG_CACHE) {
                    const sample = accounts.slice(0, 5).join(', ');
                    const suffix = accounts.length > 5 ? '...' : '';
                    console.log(`🔍 [Debug] No pools found for accounts: ${sample}${suffix}`);
                }
                recordReactiveSkip('no-pools');
                logReactiveStats();
                scanInFlight = false;
                if (scanQueued || pendingAccounts.size > 0) {
                    scanQueued = false;
                    scheduleScan();
                }
                return;
            }

            invalidateContextCacheForPools(updatedPools);
            if (POOL_STREAM_PREFETCH_ENABLED && updatedPools.size > 0) {
                if (!prefetchInFlight) {
                    prefetchInFlight = prefetchHotPoolContexts({
                        updatedPools,
                        poolLookup,
                        amountIn: AMOUNT_IN,
                        dependencyRegistry,
                        accountUpdateStream,
                        scanConnection,
                    }).finally(() => {
                        prefetchInFlight = null;
                    });
                }
            }

            let routesToScan = selectRoutesForPoolUpdates({
                routes: currentRoutes,
                poolRouteIndex,
                updatedPools,
                minRoutes: REACTIVE_SCAN_MIN_ROUTES,
                maxRoutes: REACTIVE_SCAN_MAX_ROUTES,
            });

            let trimmedFullScan = false;
            if (!REACTIVE_SCAN_ALLOW_FULL_SCAN && updatedPools.size > 0 && routesToScan.length === currentRoutes.length) {
                if (REACTIVE_SCAN_MAX_ROUTES > 0 && REACTIVE_SCAN_MAX_ROUTES < routesToScan.length) {
                    routesToScan = orderRoutesForScan(routesToScan).slice(0, REACTIVE_SCAN_MAX_ROUTES);
                    trimmedFullScan = true;
                } else {
                    recordReactiveSkip('full-scan');
                    logReactiveStats();
                    scanInFlight = false;
                    if (scanQueued || pendingAccounts.size > 0) {
                        scanQueued = false;
                        scheduleScan();
                    }
                    return;
                }
            }

            if (routesToScan.length === 0) {
                recordReactiveSkip('full-scan');
                logReactiveStats();
                scanInFlight = false;
                if (scanQueued || pendingAccounts.size > 0) {
                    scanQueued = false;
                    scheduleScan();
                }
                return;
            }

            const logThisScan = shouldLogReactive();
            const scanNumber = reactiveScanCount + 1;
            const header = logThisScan
                ? `⚡ Reactive Scan #${scanNumber} | 🧭 Routes: ${routesToScan.length} | 🧩 Pools: ${updatedPools.size}`
                : undefined;

            const scanStart = Date.now();
            const shouldStop = await runScanCycle({
                routes: routesToScan,
                header,
                logSummary: logThisScan,
                batchSize: REACTIVE_SCAN_BATCH_SIZE,
                batchDelayMs: REACTIVE_SCAN_BATCH_DELAY_MS,
                logBatches: false,
                scanType: 'reactive',
            });
            const scanDuration = Date.now() - scanStart;
            recordReactiveScan(routesToScan.length, updatedPools.size, scanDuration, trimmedFullScan);
            logReactiveStats();

            if (shouldStop || circuitBreakerTripped) {
                requestStop('🛑 Reactive scan stop requested.');
            }

            scanInFlight = false;
            if (scanQueued || pendingAccounts.size > 0) {
                scanQueued = false;
                scheduleScan();
            }
        };

        let onUpdateCallCount = 0;
        let lastOnUpdateLogAt = Date.now();
        const unsubscribe = accountUpdateStream.onUpdate((account) => {
            pendingAccounts.add(account);
            onUpdateCallCount++;
            if (DEBUG_CACHE && Date.now() - lastOnUpdateLogAt >= 5000) {
                console.log(`🔍 [Debug] onUpdate called ${onUpdateCallCount}x in last 5s, pendingAccounts=${pendingAccounts.size}, scanTimer=${!!scanTimer}`);
                onUpdateCallCount = 0;
                lastOnUpdateLogAt = Date.now();
            }
            scheduleScan();
        });

        const maintenanceTimer = setInterval(() => {
            if (maintenanceInFlight || stopRequested) return;
            maintenanceInFlight = true;
            void runMaintenance().finally(() => {
                maintenanceInFlight = false;
            });
        }, Math.max(250, REACTIVE_MAINTENANCE_INTERVAL_MS));

        try {
            await stopPromise;
        } finally {
            clearInterval(maintenanceTimer);
            cleanupSnapshotTimer();
            unsubscribe();
            accountUpdateStream?.stop();
            poolUpdateStream?.stop();
        }
        return;
    }

    while (true) {
        await waitIfPaused(pauseController);
        scanLoopCount++;
        if (await checkBalanceCircuitBreaker(executeRpcUrl)) {
            cleanupSnapshotTimer();
            return;
        }
        await refreshPoolsAndRoutesIfNeeded();
        await refreshAtaIfNeeded();

        let routesToScan = currentRoutes;
        const updatedPools = new Set<string>();

        if (poolStreamEnabled && POOL_STREAM_TTL_MS > 0) {
            const poolUpdates = poolUpdateStream?.consumeUpdatedPools(POOL_STREAM_TTL_MS) ?? new Set<string>();
            for (const poolId of poolUpdates) {
                updatedPools.add(poolId);
            }
        }

        if (accountStreamEnabled && ACCOUNT_STREAM_TTL_MS > 0) {
            const updatedAccounts = accountUpdateStream?.consumeUpdatedAccounts(ACCOUNT_STREAM_TTL_MS) ?? new Set<string>();
            for (const account of updatedAccounts) {
                const pools = dependencyRegistry.getPoolsForAccount(account);
                for (const poolId of pools) {
                    updatedPools.add(poolId);
                }
            }
        }

        if ((poolStreamEnabled && POOL_STREAM_TTL_MS > 0) || (accountStreamEnabled && ACCOUNT_STREAM_TTL_MS > 0)) {
            invalidateContextCacheForPools(updatedPools);
            if (POOL_STREAM_PREFETCH_ENABLED && updatedPools.size > 0) {
                if (!prefetchInFlight) {
                    prefetchInFlight = prefetchHotPoolContexts({
                        updatedPools,
                        poolLookup,
                        amountIn: AMOUNT_IN,
                        dependencyRegistry,
                        accountUpdateStream,
                        scanConnection,
                    }).finally(() => {
                        prefetchInFlight = null;
                    });
                }
            }
            routesToScan = selectRoutesForPoolUpdates({
                routes: currentRoutes,
                poolRouteIndex,
                updatedPools,
                minRoutes: POOL_STREAM_MIN_ROUTES,
                maxRoutes: POOL_STREAM_MAX_ROUTES,
            });

            if (routesToScan.length !== currentRoutes.length) {
                const now = Date.now();
                if (now - lastPoolStreamLog > 10000) {
                    console.log(`📡 Stream: scanning ${routesToScan.length}/${currentRoutes.length} hot routes`);
                    lastPoolStreamLog = now;
                }
            }
        }

        const elapsed = ((Date.now() - scanStartTime) / 1000).toFixed(1);
        const shouldStop = await runScanCycle({
            routes: routesToScan,
            header: `🔄 Scan Loop #${scanLoopCount} | ⏱️  Uptime: ${elapsed}s | 🧭 Routes: ${routesToScan.length}`,
            logSummary: true,
            logBatches: true,
            batchSize: SCAN_BATCH_SIZE,
            batchDelayMs: SCAN_BATCH_DELAY_MS,
            scanType: 'loop',
        });

        if (shouldStop) {
            cleanupSnapshotTimer();
            return;
        }
        if (circuitBreakerTripped) {
            cleanupSnapshotTimer();
            return;
        }

        if (
            POOL_ERROR_REFRESH_THRESHOLD > 0 &&
            consecutivePoolErrors >= POOL_ERROR_REFRESH_THRESHOLD
        ) {
            console.warn('🔄 Pool error threshold reached, refreshing pools and routes...');
            const refreshed = await refreshPoolsAndRoutes({
                adapters,
                baseToken,
                executeConnection,
            });
            await applyRefreshedRoutes(refreshed, 'Pool error refresh');
            consecutivePoolErrors = 0;
            lastPeriodicRefresh = Date.now();
        }

        console.log('⏳ Cycle completed. Waiting before next run...\n');
        await waitIfPaused(pauseController);
        await sleep(Math.max(0, SCAN_LOOP_DELAY_MS));
        await waitIfPaused(pauseController);
        logMemoryUsage();
        logDependencyStats();
        await maybeHydrateDependencies();

        if (
            CONTEXT_CACHE_MIN_SIZE > 0 &&
            contextCache.size < CONTEXT_CACHE_MIN_SIZE &&
            !prefetchInFlight
        ) {
            console.warn(`⚠️ [Cache] Critically low: ${contextCache.size} items`);
            prefetchInFlight = prefetchHotPoolContexts({
                updatedPools: new Set(collectPoolIds(currentRoutes)),
                poolLookup,
                amountIn: AMOUNT_IN,
                dependencyRegistry,
                accountUpdateStream,
                scanConnection,
            }).finally(() => {
                prefetchInFlight = null;
            });
        }
    }
}

export async function runOptimizedScannerLoop(options: ScannerOptions) {
    return runScannerLoop(options);
}

export async function runHybridProfitScanner(options: ScannerOptions) {
    return runScannerLoop(options);
}

let cachedPrice: Decimal | null = null;
let lastFetched: number | null = null;
const CACHE_DURATION_MS = 15 * 60 * 1000; // 15 минут
export async function getWsolUsdtPrice(): Promise<Decimal> {
    const now = Date.now();

    // Если есть кэш и он не устарел — возвращаем его
    if (cachedPrice && lastFetched && now - lastFetched < CACHE_DURATION_MS) {
        return cachedPrice;
    }

    const url = 'https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd';

    try {
        const res = await axios.get(url);
        const price = res.data['solana']?.usd;

        if (price) {
            cachedPrice = new Decimal(price);
            lastFetched = now;
            return cachedPrice;
        } else {
            throw new Error('Price not found in API response');
        }
    } catch (error: any) {
        console.error('⚠️ Failed to fetch WSOL price:', error.message);
        return cachedPrice ?? new Decimal(0);
    }
}
