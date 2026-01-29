import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { PoolInfo, Token } from '../types';

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MIN_TVL = Number(process.env.FILTER_MIN_TVL || 0);
const MIN_VOLUME = Number(process.env.FILTER_MIN_VOLUME_24H || 0);

type OrderbookSourceOptions = {
    dexName: string;
    cacheFile: string;
    sourceFile?: string;
    sourceUrl?: string;
    programId?: string;
    feeBps: number;
};

const STABLE_DECIMALS: Record<string, number> = {
    USDC: 6,
    USDT: 6,
};

function getNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function guessDecimals(symbol?: string): number {
    if (!symbol) return 9;
    return STABLE_DECIMALS[symbol.toUpperCase()] ?? 9;
}

function normalizeToken(raw: any): Token | null {
    if (!raw) return null;
    if (typeof raw === 'string') {
        return {
            address: raw,
            symbol: 'UNKNOWN',
            decimals: 9,
        };
    }

    const address = raw.address ?? raw.mint ?? raw.publicKey ?? raw.id;
    if (!address) return null;

    const symbol = raw.symbol ?? raw.ticker ?? raw.name ?? 'UNKNOWN';
    const decimalsRaw = raw.decimals ?? raw.decimal ?? raw.scale ?? raw.precision;
    const decimals = getNumber(decimalsRaw) ?? guessDecimals(symbol);

    return {
        address,
        symbol,
        decimals,
    };
}

function extractPoolsArray(payload: any): any[] {
    if (!payload) return [];
    if (Array.isArray(payload)) return payload;
    if (Array.isArray(payload.pools)) return payload.pools;
    if (Array.isArray(payload.data)) return payload.data;
    if (Array.isArray(payload.markets)) return payload.markets;
    return [];
}

function resolveSourceFile(sourceFile: string): string {
    return path.isAbsolute(sourceFile) ? sourceFile : path.resolve(process.cwd(), sourceFile);
}

function isCacheValid(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    return Date.now() - stats.mtimeMs < CACHE_TTL_MS;
}

function parsePrice(item: any): number | null {
    const candidates = [
        item.price,
        item.lastPrice,
        item.midPrice,
        item.markPrice,
        item.priceNative,
        item.priceTokenB,
        item.priceQuote,
    ];
    for (const candidate of candidates) {
        const parsed = getNumber(candidate);
        if (parsed && parsed > 0) return parsed;
    }
    return null;
}

function normalizePool(item: any, args: OrderbookSourceOptions): PoolInfo | null {
    const id =
        item.id ??
        item.address ??
        item.marketId ??
        item.market ??
        item.publicKey ??
        item.pubkey;
    if (!id) return null;

    const tokenA =
        normalizeToken(item.tokenA) ??
        normalizeToken(item.baseToken) ??
        normalizeToken(item.base) ??
        normalizeToken(item.baseMint ? { address: item.baseMint, symbol: item.baseSymbol, decimals: item.baseDecimals } : null);

    const tokenB =
        normalizeToken(item.tokenB) ??
        normalizeToken(item.quoteToken) ??
        normalizeToken(item.quote) ??
        normalizeToken(item.quoteMint ? { address: item.quoteMint, symbol: item.quoteSymbol, decimals: item.quoteDecimals } : null);

    if (!tokenA || !tokenB) return null;

    const price = parsePrice(item);
    if (!price) return null;

    const tvlValue =
        getNumber(item.tvl) ??
        getNumber(item.tvlUsd) ??
        getNumber(item.liquidity) ??
        getNumber(item.liquidityUsd) ??
        null;

    const volumeValue =
        getNumber(item.volume24h) ??
        getNumber(item.volume_24h) ??
        getNumber(item.volume) ??
        getNumber(item.volumeUsd24h) ??
        getNumber(item.volume_usd_24h) ??
        null;

    if ((tvlValue !== null && tvlValue < MIN_TVL) || (volumeValue !== null && volumeValue < MIN_VOLUME)) {
        return null;
    }

    const tvl = tvlValue ?? 0;
    const volume24h = volumeValue ?? 0;

    return {
        id,
        type: 'Orderbook',
        programId: args.programId ?? '',
        tokenA,
        tokenB,
        price,
        feeRate: args.feeBps / 10000,
        tvl,
        volume24h,
    };
}

export async function loadOrderbookPools(args: OrderbookSourceOptions): Promise<PoolInfo[]> {
    const { dexName, cacheFile, sourceFile, sourceUrl } = args;

    if (sourceFile) {
        try {
            const filePath = resolveSourceFile(sourceFile);
            const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            const pools = extractPoolsArray(data)
                .map((item) => normalizePool(item, args))
                .filter((pool): pool is PoolInfo => !!pool);
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            fs.writeFileSync(cacheFile, JSON.stringify(pools, null, 2), 'utf-8');
            console.log(`✅ [${dexName}] Loaded ${pools.length} pools from ${filePath}.`);
            return pools;
        } catch (error: any) {
            console.warn(`⚠️ [${dexName}] Failed to load pools from file: ${error.message}`);
        }
    }

    if (isCacheValid(cacheFile)) {
        try {
            const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
            console.log(`📁 [${dexName}] Loaded pools from cache.`);
            return cached as PoolInfo[];
        } catch (error: any) {
            console.warn(`⚠️ [${dexName}] Cache read failed: ${error.message}`);
        }
    }

    if (sourceUrl) {
        try {
            console.log(`🌐 [${dexName}] Fetching pools from ${sourceUrl}...`);
            const response = await axios.get(sourceUrl, { timeout: 30000 });
            const pools = extractPoolsArray(response.data)
                .map((item) => normalizePool(item, args))
                .filter((pool): pool is PoolInfo => !!pool);
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            fs.writeFileSync(cacheFile, JSON.stringify(pools, null, 2), 'utf-8');
            console.log(`✅ [${dexName}] Loaded ${pools.length} pools from URL.`);
            return pools;
        } catch (error: any) {
            console.warn(`⚠️ [${dexName}] Failed to fetch pools: ${error.message}`);
        }
    }

    if (fs.existsSync(cacheFile)) {
        try {
            const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf-8'));
            console.log(`📁 [${dexName}] Loaded stale cache as fallback.`);
            return cached as PoolInfo[];
        } catch (error: any) {
            console.warn(`⚠️ [${dexName}] Fallback cache read failed: ${error.message}`);
        }
    }

    console.warn(`⚠️ [${dexName}] No pool source configured. Set ${dexName.toUpperCase()}_POOLS_FILE or ${dexName.toUpperCase()}_POOLS_URL.`);
    return [];
}
