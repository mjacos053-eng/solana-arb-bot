import { DexAdapter } from '../DexAdapter';
import { PoolInfo, Route, RouteHop } from '../types';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

const MIN_COMBINED_TVL = Number.isFinite(Number(process.env.FILTER_MIN_COMBINED_TVL))
    ? Number(process.env.FILTER_MIN_COMBINED_TVL)
    : 0;
const MIN_COMBINED_VOLUME = Number.isFinite(Number(process.env.FILTER_MIN_COMBINED_VOLUME_24H))
    ? Number(process.env.FILTER_MIN_COMBINED_VOLUME_24H)
    : 0;

const THREE_HOP_ENABLED = parseBoolEnv(process.env.THREE_HOP_ENABLED, true);
const THREE_HOP_MAX_ROUTES = Math.max(0, parseNumberEnv(process.env.THREE_HOP_MAX_ROUTES, 0));
const THREE_HOP_MIN_POOL_TVL = Math.max(0, parseNumberEnv(process.env.THREE_HOP_MIN_POOL_TVL, 0));
const THREE_HOP_FILTER_SAME_TYPE = parseBoolEnv(process.env.THREE_HOP_FILTER_SAME_TYPE, false);
const THREE_HOP_WHITELIST_ONLY = parseBoolEnv(process.env.THREE_HOP_WHITELIST_ONLY, false);
const ALLOW_SAME_DEX = parseBoolEnv(process.env.ALLOW_SAME_DEX, false);

const MIN_HOPS_RAW = Number.isFinite(Number(process.env.MIN_HOPS))
    ? Number(process.env.MIN_HOPS)
    : 2;
const MAX_HOPS_RAW = Number.isFinite(Number(process.env.MAX_HOPS))
    ? Number(process.env.MAX_HOPS)
    : 3;
const MIN_HOPS = Math.min(Math.max(2, Math.floor(MIN_HOPS_RAW)), 3);
const MAX_HOPS = Math.min(Math.max(2, Math.floor(MAX_HOPS_RAW)), 3);
const HOP_RANGE = {
    min: Math.min(MIN_HOPS, MAX_HOPS),
    max: Math.max(MIN_HOPS, MAX_HOPS),
};

// Concentrated liquidity pool types that use many accounts (tick/bin arrays)
// Routes with consecutive CLMM hops often exceed transaction size limits
const CLMM_POOL_TYPES = new Set(['whirlpool', 'dlmm', 'concentrated']);
const SKIP_CLMM_TO_CLMM = process.env.SKIP_CLMM_TO_CLMM?.toLowerCase() !== 'false'; // Default: true

function isClmmPoolType(poolType: string | undefined): boolean {
    if (!poolType) return false;
    return CLMM_POOL_TYPES.has(poolType.toLowerCase());
}

const DEFAULT_VIA_TOKEN_SYMBOLS = [
    'USDC',
    'USDT',
    'MSOL',
    'BSOL',
    'JITOSOL',
    'BTC',
    'WBTC',
    'SOBTC',
    'ETH',
    'WETH',
    'SOETH',
];

function parseListEnv(value: string): string[] {
    return value
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

function parseSymbolAllowlist(value: string | undefined): Set<string> {
    if (value === undefined) return new Set(DEFAULT_VIA_TOKEN_SYMBOLS);
    const trimmed = value.trim();
    if (!trimmed) return new Set();
    const lowered = trimmed.toLowerCase();
    if (lowered === 'all' || lowered === '*' || lowered === 'any') return new Set();
    return new Set(parseListEnv(trimmed).map((item) => item.toUpperCase()));
}

function parseAddressAllowlist(value: string | undefined): Set<string> {
    if (value === undefined) return new Set();
    const trimmed = value.trim();
    if (!trimmed) return new Set();
    const lowered = trimmed.toLowerCase();
    if (lowered === 'all' || lowered === '*' || lowered === 'any') return new Set();
    return new Set(parseListEnv(trimmed));
}

function parseAddressBlocklist(value: string | undefined): Set<string> {
    if (value === undefined) return new Set();
    const trimmed = value.trim();
    if (!trimmed) return new Set();
    return new Set(parseListEnv(trimmed));
}

function formatTriangleKey(viaSymbol: string, midSymbol: string): string {
    return `${viaSymbol.toUpperCase()}-${midSymbol.toUpperCase()}`;
}

function parseTriangleAllowlist(value: string | undefined): Set<string> {
    if (!value) return new Set();
    const trimmed = value.trim();
    if (!trimmed) return new Set();
    const lowered = trimmed.toLowerCase();
    if (lowered === 'all' || lowered === '*' || lowered === 'any') return new Set();
    const entries = parseListEnv(trimmed);
    const allowlist = new Set<string>();
    for (const entry of entries) {
        const [via, mid] = entry.split(/[-/]/).map((item) => item.trim()).filter(Boolean);
        if (!via || !mid) continue;
        allowlist.add(formatTriangleKey(via, mid));
    }
    return allowlist;
}

const VIA_SYMBOL_ALLOWLIST = parseSymbolAllowlist(process.env.FILTER_VIA_TOKEN_SYMBOLS);
const VIA_ADDRESS_ALLOWLIST = parseAddressAllowlist(process.env.FILTER_VIA_TOKEN_ADDRESSES);
const POOL_ID_BLACKLIST = parseAddressBlocklist(process.env.POOL_BLACKLIST);
const THREE_HOP_TRIANGLES = parseTriangleAllowlist(process.env.THREE_HOP_TRIANGLES);

function poolHasMints(pool: PoolInfo, mintA: string, mintB: string): boolean {
    return (
        (pool.tokenA.address === mintA && pool.tokenB.address === mintB) ||
        (pool.tokenA.address === mintB && pool.tokenB.address === mintA)
    );
}

function resolveSymbol(address: string, pool: PoolInfo | null, tokenMeta: Map<string, { symbol: string }>): string {
    if (pool) {
        if (pool.tokenA.address === address) return pool.tokenA.symbol || tokenMeta.get(address)?.symbol || 'Unknown';
        if (pool.tokenB.address === address) return pool.tokenB.symbol || tokenMeta.get(address)?.symbol || 'Unknown';
    }
    return tokenMeta.get(address)?.symbol || 'Unknown';
}

function buildHop(args: {
    adapter: DexAdapter;
    pool: PoolInfo;
    inputMint: string;
    outputMint: string;
    tokenMeta: Map<string, { symbol: string }>;
}): RouteHop | null {
    const { adapter, pool, inputMint, outputMint, tokenMeta } = args;
    if (!poolHasMints(pool, inputMint, outputMint)) return null;
    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint,
        outputMint,
        inputSymbol: resolveSymbol(inputMint, pool, tokenMeta),
        outputSymbol: resolveSymbol(outputMint, pool, tokenMeta),
    };
}

export function buildRoutes(adapters: DexAdapter[], baseAddressToken: string) {
    const allRoutes: Route[] = [];
    const tokenToDexMap: Map<string, { adapter: DexAdapter; pool: PoolInfo }[]> = new Map();
    const tokenMetaByAddress: Map<string, { symbol: string }> = new Map();
    let blacklistedPools = 0;

    for (const adapter of adapters) {
        for (const pool of adapter.getAllPools()) {
            if (POOL_ID_BLACKLIST.size > 0 && POOL_ID_BLACKLIST.has(pool.id)) {
                blacklistedPools += 1;
                continue;
            }
            for (const token of [pool.tokenA, pool.tokenB]) {
                if (!tokenToDexMap.has(token.address)) tokenToDexMap.set(token.address, []);
                tokenToDexMap.get(token.address)!.push({ adapter, pool });
                if (!tokenMetaByAddress.has(token.address)) {
                    tokenMetaByAddress.set(token.address, { symbol: token.symbol || 'Unknown' });
                }
            }
        }
    }

    if (POOL_ID_BLACKLIST.size > 0 && blacklistedPools > 0) {
        console.log(`🚫 Skipped ${blacklistedPools} pools from POOL_BLACKLIST`);
    }

    const baseTokenInfo = (() => {
        for (const adapter of adapters) {
            for (const pool of adapter.getAllPools()) {
                for (const token of [pool.tokenA, pool.tokenB]) {
                    if (token.address === baseAddressToken) {
                        return token;
                    }
                }
            }
        }
        return null;
    })();

    const baseSymbol = baseTokenInfo?.symbol ?? tokenMetaByAddress.get(baseAddressToken)?.symbol ?? 'Unknown';

    const candidateTokens = [...tokenToDexMap.keys()].filter((t) => t !== baseAddressToken).filter((address) => {
        if (VIA_ADDRESS_ALLOWLIST.size > 0 && !VIA_ADDRESS_ALLOWLIST.has(address)) return false;
        if (VIA_SYMBOL_ALLOWLIST.size > 0) {
            const symbol = tokenMetaByAddress.get(address)?.symbol?.toUpperCase();
            if (!symbol || !VIA_SYMBOL_ALLOWLIST.has(symbol)) return false;
        }
        return true;
    });

    if (HOP_RANGE.min <= 2 && HOP_RANGE.max >= 2) {
        for (const via of candidateTokens) {
            const hop1Routes = tokenToDexMap.get(baseAddressToken)?.filter(({ pool }) =>
                pool.tokenA.address === via || pool.tokenB.address === via
            ) ?? [];
            if (hop1Routes.length === 0) continue;

            const hop2Routes = tokenToDexMap.get(via)?.filter(({ pool }) =>
                pool.tokenA.address === baseAddressToken || pool.tokenB.address === baseAddressToken
            ) ?? [];
            if (hop2Routes.length === 0) continue;

                for (const hop1 of hop1Routes) {
                    for (const hop2 of hop2Routes) {
                        if (hop1.pool.id === hop2.pool.id) continue;
                        const sameDex = hop1.adapter.name === hop2.adapter.name;
                        if (sameDex && !ALLOW_SAME_DEX) continue;

                        if (SKIP_CLMM_TO_CLMM && isClmmPoolType(hop1.pool.type) && isClmmPoolType(hop2.pool.type)) {
                            continue;
                        }

                        if (sameDex) {
                            const type1 = (hop1.pool.type || '').toLowerCase();
                            const type2 = (hop2.pool.type || '').toLowerCase();
                            const samePair = (
                                hop1.pool.tokenA.address === hop2.pool.tokenA.address &&
                                hop1.pool.tokenB.address === hop2.pool.tokenB.address
                            ) || (
                                hop1.pool.tokenA.address === hop2.pool.tokenB.address &&
                                hop1.pool.tokenB.address === hop2.pool.tokenA.address
                            );
                            if (samePair) {
                                const fee1 = Number(hop1.pool.feeRate ?? (hop1.pool as any).feeBps ?? 0);
                                const fee2 = Number(hop2.pool.feeRate ?? (hop2.pool as any).feeBps ?? 0);
                                if (fee1 === fee2 && type1 === type2) continue;
                            } else if (type1 && type1 === type2) {
                                continue;
                            }
                        }

                        const combinedTvl =
                            (hop1.pool.tvl ?? 0) + (hop2.pool.tvl ?? 0);
                        const combinedVolume =
                            (hop1.pool.volume24h ?? 0) + (hop2.pool.volume24h ?? 0);
                    if (MIN_COMBINED_TVL > 0 && combinedTvl < MIN_COMBINED_TVL) continue;
                    if (MIN_COMBINED_VOLUME > 0 && combinedVolume < MIN_COMBINED_VOLUME) continue;

                    const hopOne = buildHop({
                        adapter: hop1.adapter,
                        pool: hop1.pool,
                        inputMint: baseAddressToken,
                        outputMint: via,
                        tokenMeta: tokenMetaByAddress,
                    });
                    const hopTwo = buildHop({
                        adapter: hop2.adapter,
                        pool: hop2.pool,
                        inputMint: via,
                        outputMint: baseAddressToken,
                        tokenMeta: tokenMetaByAddress,
                    });
                    if (!hopOne || !hopTwo) continue;

                    allRoutes.push({
                        hops: [hopOne, hopTwo],
                        fromSymbol: baseSymbol,
                        totalPools: 2,
                    });
                }
            }
        }
    }

    if (HOP_RANGE.min <= 3 && HOP_RANGE.max >= 3) {
        if (!THREE_HOP_ENABLED) {
            return allRoutes;
        }
        const threeHopCandidates: Array<{ route: Route; tvl: number; volume: number }> = [];
        for (const via of candidateTokens) {
            const hop1Routes = tokenToDexMap.get(baseAddressToken)?.filter(({ pool }) =>
                pool.tokenA.address === via || pool.tokenB.address === via
            ) ?? [];
            if (hop1Routes.length === 0) continue;

            for (const mid of candidateTokens) {
                if (mid === via || mid === baseAddressToken) continue;
                const hop2Routes = tokenToDexMap.get(via)?.filter(({ pool }) =>
                    pool.tokenA.address === mid || pool.tokenB.address === mid
                ) ?? [];
                if (hop2Routes.length === 0) continue;

                const hop3Routes = tokenToDexMap.get(mid)?.filter(({ pool }) =>
                    pool.tokenA.address === baseAddressToken || pool.tokenB.address === baseAddressToken
                ) ?? [];
                if (hop3Routes.length === 0) continue;

                if (THREE_HOP_WHITELIST_ONLY && THREE_HOP_TRIANGLES.size > 0) {
                    const viaSymbol = tokenMetaByAddress.get(via)?.symbol?.toUpperCase();
                    const midSymbol = tokenMetaByAddress.get(mid)?.symbol?.toUpperCase();
                    if (!viaSymbol || !midSymbol) continue;
                    if (!THREE_HOP_TRIANGLES.has(formatTriangleKey(viaSymbol, midSymbol))) continue;
                }

                for (const hop1 of hop1Routes) {
                    for (const hop2 of hop2Routes) {
                        if (hop1.pool.id === hop2.pool.id) continue;

                        if (SKIP_CLMM_TO_CLMM && isClmmPoolType(hop1.pool.type) && isClmmPoolType(hop2.pool.type)) {
                            continue;
                        }

                        for (const hop3 of hop3Routes) {
                            if (hop3.pool.id === hop1.pool.id || hop3.pool.id === hop2.pool.id) continue;

                            if (SKIP_CLMM_TO_CLMM && isClmmPoolType(hop2.pool.type) && isClmmPoolType(hop3.pool.type)) {
                                continue;
                            }

                            if (THREE_HOP_MIN_POOL_TVL > 0) {
                                if ((hop1.pool.tvl ?? 0) < THREE_HOP_MIN_POOL_TVL) continue;
                                if ((hop2.pool.tvl ?? 0) < THREE_HOP_MIN_POOL_TVL) continue;
                                if ((hop3.pool.tvl ?? 0) < THREE_HOP_MIN_POOL_TVL) continue;
                            }

                            if (THREE_HOP_FILTER_SAME_TYPE) {
                                const types = new Set([
                                    (hop1.pool.type || '').toLowerCase(),
                                    (hop2.pool.type || '').toLowerCase(),
                                    (hop3.pool.type || '').toLowerCase(),
                                ]);
                                if (types.size <= 1) continue;
                            }

                            const combinedTvl =
                                (hop1.pool.tvl ?? 0) + (hop2.pool.tvl ?? 0) + (hop3.pool.tvl ?? 0);
                            const combinedVolume =
                                (hop1.pool.volume24h ?? 0) + (hop2.pool.volume24h ?? 0) + (hop3.pool.volume24h ?? 0);
                            if (MIN_COMBINED_TVL > 0 && combinedTvl < MIN_COMBINED_TVL) continue;
                            if (MIN_COMBINED_VOLUME > 0 && combinedVolume < MIN_COMBINED_VOLUME) continue;

                            const hopOne = buildHop({
                                adapter: hop1.adapter,
                                pool: hop1.pool,
                                inputMint: baseAddressToken,
                                outputMint: via,
                                tokenMeta: tokenMetaByAddress,
                            });
                            const hopTwo = buildHop({
                                adapter: hop2.adapter,
                                pool: hop2.pool,
                                inputMint: via,
                                outputMint: mid,
                                tokenMeta: tokenMetaByAddress,
                            });
                            const hopThree = buildHop({
                                adapter: hop3.adapter,
                                pool: hop3.pool,
                                inputMint: mid,
                                outputMint: baseAddressToken,
                                tokenMeta: tokenMetaByAddress,
                            });
                            if (!hopOne || !hopTwo || !hopThree) continue;

                            threeHopCandidates.push({
                                route: {
                                    hops: [hopOne, hopTwo, hopThree],
                                    fromSymbol: baseSymbol,
                                    totalPools: 3,
                                },
                                tvl: combinedTvl,
                                volume: combinedVolume,
                            });
                        }
                    }
                }
            }
        }

        if (threeHopCandidates.length > 0) {
            if (THREE_HOP_MAX_ROUTES > 0 && threeHopCandidates.length > THREE_HOP_MAX_ROUTES) {
                threeHopCandidates.sort((a, b) => {
                    if (b.volume !== a.volume) return b.volume - a.volume;
                    return b.tvl - a.tvl;
                });
                threeHopCandidates.length = THREE_HOP_MAX_ROUTES;
            }
            for (const candidate of threeHopCandidates) {
                allRoutes.push(candidate.route);
            }
        }
    }

    return allRoutes;
}
