import axios from 'axios';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { PoolInfo } from '../types';
import { getProgressBarManager } from '../utils/progressBar';
import { ORCA_WHIRLPOOL_PROGRAM_ID } from './constants';

dotenv.config();

const CACHE_FILE = path.resolve(__dirname, '../../data/orca_pools_v2_full.json');
const CACHE_LIFETIME = 1000 * 86400 * 30; // 30 дней
const API_URL = 'https://api.orca.so/v2/solana/pools';

const MIN_TVL = Number(process.env.FILTER_MIN_TVL || 0);
const MIN_VOLUME = Number(process.env.FILTER_MIN_VOLUME_24H || 0);
const ALLOWED_TYPES = (process.env.FILTER_ALLOWED_TYPES || '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
const BASE_TOKEN = process.env.BASE_ADDRESS_TOKEN || 'So11111111111111111111111111111111111111112';
const DEFAULT_BRIDGE_TOKENS = [
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
    '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH
    '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',  // mSOL
    'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // jitoSOL
    'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',  // bSOL
];
const DISABLE_POOL_CACHE = process.env.DISABLE_POOL_CACHE === 'true';

function parseBridgeTokens(value?: string): Set<string> {
    if (value === undefined) return new Set(DEFAULT_BRIDGE_TOKENS);
    const trimmed = value.trim();
    if (!trimmed) return new Set();
    const lowered = trimmed.toLowerCase();
    if (lowered === 'all' || lowered === '*' || lowered === 'any') return new Set(DEFAULT_BRIDGE_TOKENS);
    return new Set(trimmed.split(/[,\s]+/).filter((item) => item.length > 0));
}

const BRIDGE_TOKENS = parseBridgeTokens(process.env.BRIDGE_TOKENS);

function getTokenAddress(token: any): string | undefined {
    return token?.address || token?.mint;
}

function getTokenSymbol(token: any): string {
    return token?.symbol || '';
}

function getTokenDecimals(token: any): number {
    const decimals = Number(token?.decimals);
    return Number.isFinite(decimals) ? decimals : 0;
}

function getPoolTvl(pool: any): number {
    const tvl = pool?.tvlUsdc ?? pool?.tvl ?? 0;
    return Number(tvl) || 0;
}

function getPoolVolume(pool: any): number {
    const statsVolume = pool?.stats?.['24h']?.volume ?? pool?.stats?.volume;
    const rawVolume = statsVolume ?? pool?.volume24h ?? pool?.volume_24h ?? pool?.volume?.day ?? pool?.volume?.['day'] ?? 0;
    return Number(rawVolume) || 0;
}

function isCacheValid(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    return (Date.now() - stats.mtimeMs) < CACHE_LIFETIME;
}

function isPoolEligible(pool: any): boolean {
    const tvl = getPoolTvl(pool);
    const volume = getPoolVolume(pool);
    const type = (pool.poolType || pool.type || '').toLowerCase();

    // Filter by base token or bridge token pairs (for 3-hop middle pools)
    const tokenA = getTokenAddress(pool.tokenA);
    const tokenB = getTokenAddress(pool.tokenB);
    if (!tokenA || !tokenB) return false;
    const isBasePair = tokenA === BASE_TOKEN || tokenB === BASE_TOKEN;
    const isBridgePair = BRIDGE_TOKENS.size > 0 && BRIDGE_TOKENS.has(tokenA) && BRIDGE_TOKENS.has(tokenB);
    if (!isBasePair && !isBridgePair) {
        return false;
    }

    if (tvl < MIN_TVL || volume < MIN_VOLUME) return false;

    // Orca pools are "whirlpool" type - skip ALLOWED_TYPES check for Orca
    // as it's meant for Raydium pool types (concentrated/standard)

    return true;
}

function normalizeOrcaPool(pool: any): PoolInfo | null {
    const tokenAAddress = getTokenAddress(pool.tokenA);
    const tokenBAddress = getTokenAddress(pool.tokenB);
    if (!tokenAAddress || !tokenBAddress) return null;

    const poolId = pool.address || pool.id;
    if (!poolId) return null;

    const poolType = (pool.poolType ?? pool.type ?? 'Concentrated') as PoolInfo['type'];

    return {
        id: poolId,
        type: poolType,
        programId: ORCA_WHIRLPOOL_PROGRAM_ID,
        tokenA: {
            symbol: getTokenSymbol(pool.tokenA),
            address: tokenAAddress,
            decimals: getTokenDecimals(pool.tokenA),
        },
        tokenB: {
            symbol: getTokenSymbol(pool.tokenB),
            address: tokenBAddress,
            decimals: getTokenDecimals(pool.tokenB),
        },
        price: typeof pool.price === 'number' ? pool.price : Number(pool.price || 0),
        feeRate: typeof pool.feeRate === 'number' ? pool.feeRate : Number(pool.lpFeeRate || 0),
        tvl: getPoolTvl(pool),
        volume24h: getPoolVolume(pool),
    };
}

function normalizeOrcaCache(raw: any): PoolInfo[] | null {
    const rawPools = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.whirlpools)
            ? raw.whirlpools
            : null;
    if (!rawPools) return null;

    const normalized: PoolInfo[] = [];
    for (const pool of rawPools) {
        if (!isPoolEligible(pool)) continue;
        const entry = normalizeOrcaPool(pool);
        if (entry) normalized.push(entry);
    }
    return normalized;
}

export async function fetchAndCacheOrcaPoolsPaginated(): Promise<PoolInfo[]> {
    console.log('🌐 [Orca] Loading Orca V2 pools...');
    console.log(`   BASE_TOKEN: ${BASE_TOKEN}`);
    console.log(`   ALLOWED_TYPES: ${JSON.stringify(ALLOWED_TYPES)}`);
    console.log(`   MIN_TVL: ${MIN_TVL}, MIN_VOLUME: ${MIN_VOLUME}`);
    const allPools: PoolInfo[] = [];
    let nextCursor: string | null = null;
    let page = 0;
    let totalProcessed = 0;
    let solPoolsFound = 0;

    const progressManager = getProgressBarManager();
    // Estimate ~10 pages for progress (will update as we go)
    const bar = progressManager.createBar('🔄 Loading Orca pools', 10);

    do {
        const params: any = {
            size: 1000,
            sortBy: 'tvl',
            minTvl: MIN_TVL,
            minVolume: MIN_VOLUME,
        };
        if (nextCursor) params.after = nextCursor;

        const res = await axios.get(API_URL, { params });
        const { data, meta } = res.data;

        page++;
        totalProcessed += data.length;
        if (bar) progressManager.updateBar(page);


        for (const pool of data) {
            // Debug: count SOL pools
            const tokenA = getTokenAddress(pool.tokenA);
            const tokenB = getTokenAddress(pool.tokenB);
            if (tokenA === BASE_TOKEN || tokenB === BASE_TOKEN) {
                solPoolsFound++;
            }

            if (!isPoolEligible(pool)) continue;

            const normalized = normalizeOrcaPool(pool);
            if (normalized) {
                allPools.push(normalized);
            }
        }

        nextCursor = meta?.cursor?.next || null;
    } while (nextCursor);

    progressManager.stopBar();

    console.log(`   Debug: Found ${solPoolsFound} SOL pools in API response`);

    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(allPools, null, 2), 'utf-8');
    console.log(`✅ [Orca] Total loaded and saved: ${allPools.length} pools (${page} pages, ${totalProcessed} total).`);

    return allPools;
}

export function loadOrcaPools(): any[] | Promise<any[]> {
    // Skip cache if DISABLE_POOL_CACHE is set
    if (DISABLE_POOL_CACHE) {
        console.log('🔄 [Orca] Cache disabled, fetching fresh pools...');
        return fetchAndCacheOrcaPoolsPaginated();
    }

    if (isCacheValid(CACHE_FILE)) {
        console.log('📁 [Orca] Loading pools from cache...');
        try {
            const data = fs.readFileSync(CACHE_FILE, 'utf-8');
            const parsed = JSON.parse(data);
            const normalized = normalizeOrcaCache(parsed);
            if (normalized) {
                if (!Array.isArray(parsed)) {
                    try {
                        fs.writeFileSync(CACHE_FILE, JSON.stringify(normalized, null, 2), 'utf-8');
                    } catch {
                        // ignore cache rewrite errors
                    }
                }
                return normalized;
            }
            return parsed;
        } catch (e) {
            console.warn('⚠️ Cache read error, reloading...');
        }
    }
    return fetchAndCacheOrcaPoolsPaginated();
}
