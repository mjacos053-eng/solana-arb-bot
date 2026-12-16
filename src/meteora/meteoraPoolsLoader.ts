import axios from 'axios';
import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { PoolInfo } from '../types';
import { getProgressBarManager } from '../utils/progressBar';
import { getMeteoraBlacklist } from './meteoraBlacklist';
dotenv.config();

const METEORA_POOLS_URL = 'https://dlmm-api.meteora.ag/pair/all';
const CACHE_FILE = path.resolve(__dirname, '../../data/meteora_pools.json');
const CACHE_LIFETIME = 86400 * 1000 * 30; // 30 дней

const MIN_TVL = Number(process.env.FILTER_MIN_TVL || 0);
const MIN_VOLUME = Number(process.env.FILTER_MIN_VOLUME_24H || 0);
const ALLOWED_TYPES = (process.env.FILTER_ALLOWED_TYPES || 'dlmm')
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

function isPoolEligible(pool: any): boolean {
    const volume = +pool.trade_volume_24h || 0;
    const tvl = +pool.liquidity || 0;

    // Filter by base token or bridge token pairs (for 3-hop middle pools)
    const mintX = pool.mint_x;
    const mintY = pool.mint_y;
    if (!mintX || !mintY) return false;
    const isBasePair = mintX === BASE_TOKEN || mintY === BASE_TOKEN;
    const isBridgePair = BRIDGE_TOKENS.size > 0 && BRIDGE_TOKENS.has(mintX) && BRIDGE_TOKENS.has(mintY);
    if (!isBasePair && !isBridgePair) {
        return false;
    }

    if (volume < MIN_VOLUME || tvl < MIN_TVL) return false;

    return true;
}

export async function fetchAndCachePools(): Promise<PoolInfo[]> {
    console.log('🌐 [Meteora] Fetching fresh pool data...');
    let res;
    try { res = await axios.get(METEORA_POOLS_URL); } catch (e: any) { console.warn(`⚠️ [Meteora] API unavailable (${e?.response?.status || e.message}), skipping Meteora pools`); return []; }
    const tokenList = await fetchTokenDecimalsMap();

    const allPools = res.data;
    const progressManager = getProgressBarManager();
    const bar = progressManager.createBar('🔄 Processing Meteora pools', allPools.length);

    const pools: PoolInfo[] = [];
    for (let i = 0; i < allPools.length; i++) {
        const pool = allPools[i];
        if (bar) progressManager.updateBar(i + 1);

        if (!isPoolEligible(pool)) continue;

        const tokenX = pool.name.split('-')[0].trim();
        const tokenY = pool.name.split('-')[1].trim();

        const decimalsA = tokenList.get(pool.mint_x) ? tokenList.get(pool.mint_x) : ["USDC", "USDT", "Fartcoin"].includes(tokenX) ? 6 : 9;
        const decimalsB = tokenList.get(pool.mint_y) ? tokenList.get(pool.mint_y) : ["USDC", "USDT", "Fartcoin"].includes(tokenY) ? 6 : 9;
        pools.push({
            id: pool.address,
            type: pool.type || 'dlmm',
            programId: pool.programId || 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
            tokenA: {
                symbol: tokenX,
                address: pool.mint_x,
                decimals: decimalsA || 9,
            },
            tokenB: {
                symbol: tokenY,
                address: pool.mint_y,
                decimals: decimalsB || 9,
            },
            tvl: +pool.liquidity,
            volume24h: +pool.trade_volume_24h,
            feeRate: (+pool.protocol_fee_percentage) / 100 || 0.003, // 0.3% default fee
        });
    }

    progressManager.stopBar();

    const blacklist = getMeteoraBlacklist();
    const filtered = blacklist.size > 0
        ? pools.filter((pool) => !blacklist.has(pool.id))
        : pools;

    if (blacklist.size > 0) {
        const removed = pools.length - filtered.length;
        if (removed > 0) {
            console.log(`🚫 [Meteora] Skipped ${removed} blacklisted pools`);
        }
    }

    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(filtered, null, 2), 'utf-8');

    console.log(`✅ [Meteora] Loaded and cached ${filtered.length} pools (processed ${allPools.length} total).`);
    return filtered;
}

export function loadPools(): any[] | Promise<any[]> {
    // Skip cache if DISABLE_POOL_CACHE is set
    if (DISABLE_POOL_CACHE) {
        console.log('🔄 [Meteora] Cache disabled, fetching fresh pools...');
        return fetchAndCachePools();
    }

    if (isCacheValid(CACHE_FILE)) {
        console.log('📁 [Meteora] Loading pools from cache...');
        try {
            const data = fs.readFileSync(CACHE_FILE, 'utf-8');
            const pools = JSON.parse(data);
            const blacklist = getMeteoraBlacklist();
            if (!Array.isArray(pools) || blacklist.size === 0) return pools;
            const filtered = pools.filter((pool: any) => pool?.id && !blacklist.has(pool.id));
            const removed = pools.length - filtered.length;
            if (removed > 0) {
                console.log(`🚫 [Meteora] Skipped ${removed} blacklisted pools`);
            }
            return filtered;
        } catch (e) {
            console.warn('⚠️ Cache corrupted, re-fetching...');
            return fetchAndCachePools();
        }
    } else {
        return fetchAndCachePools();
    }
}


export async function fetchTokenDecimalsMap(): Promise<Map<string, number>> {
    const response = await fetch('https://raw.githubusercontent.com/solana-labs/token-list/main/src/tokens/solana.tokenlist.json');
    if (!response.ok) {
        throw new Error(`Failed to fetch token list: ${response.statusText}`);
    }

    const data: any = await response.json();
    const tokens: any[] = data.tokens;

    const map = new Map<string, number>();

    for (const token of tokens) {
        map.set(token.address, token.decimals);
    }

    return map;
}
