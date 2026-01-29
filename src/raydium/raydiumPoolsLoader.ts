import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { getProgressBarManager } from '../utils/progressBar';
import dotenv from 'dotenv';
import { PoolInfo } from '../types';
dotenv.config();

const RAYDIUM_POOLS_URL = 'https://api-v3.raydium.io/pools/info/list';
const CACHE_FILE = path.resolve(__dirname, '../../data/raydium_pools.json');
const CACHE_LIFETIME = 86400 * 1000 * 30; // 30 дней в миллисекундах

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

function isCacheValid(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    const age = Date.now() - stats.mtimeMs;
    return age < CACHE_LIFETIME;
}

export function isPoolEligible(pool: any): boolean {
    const volume = pool.volume24h || pool.day?.volume || 0;
    const tvl = pool.tvl || 0;
    const type = (pool.type || '').toLowerCase();

    // Filter by base token or bridge token pairs (for 3-hop middle pools)
    const mintA = pool.mintA?.address || pool.mintA;
    const mintB = pool.mintB?.address || pool.mintB;
    if (!mintA || !mintB) return false;
    const isBasePair = mintA === BASE_TOKEN || mintB === BASE_TOKEN;
    const isBridgePair = BRIDGE_TOKENS.size > 0 && BRIDGE_TOKENS.has(mintA) && BRIDGE_TOKENS.has(mintB);
    if (!isBasePair && !isBridgePair) {
        return false;
    }

    // Filter by volume and TVL
    if (volume < MIN_VOLUME || tvl < MIN_TVL) return false;

    // Filter by pool type if specified
    if (type && ALLOWED_TYPES.length > 0 && !ALLOWED_TYPES.includes(type)) {
        return false;
    }

    return true;
}

export async function fetchAndCachePools(): Promise<PoolInfo[]> {
    console.log('🌐 [Raydium] Fetching fresh pool data...');
    let allPools: any[] = [];
    let page = 1;
    const pageSize = 1000;

    // First request to get total count
    const firstRes = await axios.get(RAYDIUM_POOLS_URL, {
        params: {
            poolType: 'all',
            poolSortField: 'default',
            sortType: 'desc',
            pageSize,
            page: 1,
        },
    });

    const totalCount = firstRes.data.data.count || 0;
    const totalPages = Math.ceil(totalCount / pageSize);

    const progressManager = getProgressBarManager();
    const bar = progressManager.createBar('🔄 Loading Raydium pools', totalPages);

    // Process first page
    const firstDataPage = firstRes.data.data.data;
    firstDataPage.forEach((pool: any) => {
        if (!isPoolEligible(pool)) return;
        allPools.push({
            config: pool.config,
            mintA: pool.mintA,
            mintB: pool.mintB,
            id: pool.id,
            type: pool.type,
            programId: pool.programId,
            tokenA: {
                symbol: pool.mintA.symbol,
                address: pool.mintA.address,
                decimals: pool.mintA.decimals,
            },
            tokenB: {
                symbol: pool.mintB.symbol,
                address: pool.mintB.address,
                decimals: pool.mintB.decimals,
            },
            price: pool.price,
            feeRate: pool.feeRate,
            tvl: pool.tvl,
            volume24h: pool.day?.volume || 0,
        });
    });
    progressManager.updateBar(1);

    // Continue with remaining pages
    page = 2;
    while (page <= totalPages) {
        const res = await axios.get(RAYDIUM_POOLS_URL, {
            params: {
                poolType: 'all',
                poolSortField: 'default',
                sortType: 'desc',
                pageSize,
                page,
            },
        });

        const jsonData = res.data;
        const dataPage = jsonData.data.data;

        dataPage.forEach((pool: any) => {
            if (!isPoolEligible(pool)) return;
            allPools.push({
                config: pool.config,
                mintA: pool.mintA,
                mintB: pool.mintB,
                id: pool.id,
                type: pool.type,
                programId: pool.programId,
                tokenA: {
                    symbol: pool.mintA.symbol,
                    address: pool.mintA.address,
                    decimals: pool.mintA.decimals,
                },
                tokenB: {
                    symbol: pool.mintB.symbol,
                    address: pool.mintB.address,
                    decimals: pool.mintB.decimals,
                },
                price: pool.price,
                feeRate: pool.feeRate,
                tvl: pool.tvl,
                volume24h: pool.day?.volume || 0,
            });
        });

        progressManager.updateBar(page);

        if (!jsonData.data.hasNextPage) break;
        page += 1;
    }

    progressManager.stopBar();

    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(allPools, null, 2), 'utf-8');

    console.log(`✅ [Raydium] Loaded and cached ${allPools.length} pools.`);
    return allPools;
}

export function loadPools(): any[] | Promise<any[]> {
    // Skip cache if DISABLE_POOL_CACHE is set
    if (DISABLE_POOL_CACHE) {
        console.log('🔄 [Raydium] Cache disabled, fetching fresh pools...');
        return fetchAndCachePools();
    }

    if (isCacheValid(CACHE_FILE)) {
        // console.log('📁 [Raydium] Loading pools from cache...');
        try {
            const data = fs.readFileSync(CACHE_FILE, 'utf-8');
            return JSON.parse(data);
        } catch (e) {
            console.warn('⚠️ Cache corrupted, reloading...');
            return fetchAndCachePools();
        }
    } else {
        return fetchAndCachePools();
    }
}

// In-memory pool cache to avoid reloading on every getCachedPoolById call
let poolMemoryCache: PoolInfo[] | null = null;

export async function getCachedPoolById(id: string): Promise<PoolInfo> {
    // Use memory cache if available
    if (!poolMemoryCache) {
        poolMemoryCache = await loadPools() as PoolInfo[];
    }

    const pool = poolMemoryCache.find((p: PoolInfo) => p.id === id);
    if (!pool) {
        throw new Error(`Пул с ID ${id} не найден в кэше`);
    }
    return pool;
}

// Set memory cache (called from adapter after initial load)
export function setPoolMemoryCache(pools: PoolInfo[]): void {
    poolMemoryCache = pools;
}

// Clear memory cache (call this if you need to force reload)
export function clearPoolMemoryCache(): void {
    poolMemoryCache = null;
}
