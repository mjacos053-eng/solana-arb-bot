import { parseBoolEnv } from '../utils/env';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';
import { createRaydiumCpmmQuoter } from './raydiumCpmm';
import { createRaydiumClmmQuoter } from './raydiumClmm';
import { createOrcaWhirlpoolQuoter } from './orcaWhirlpool';
import { createRaydiumStandardQuoter } from './raydiumStandard';
import { createMeteoraDlmmQuoter } from './meteoraDlmm';

export type LocalQuoteEngine = {
    enabled: boolean;
    fallbackToSdk: boolean;
    quote: (request: LocalQuoteRequest) => Promise<LocalQuoteResult | null>;
};

const LOCAL_QUOTE_ENABLED = parseBoolEnv(process.env.LOCAL_QUOTE_ENABLED, false);
const LOCAL_QUOTE_FALLBACK = parseBoolEnv(process.env.LOCAL_QUOTE_FALLBACK, true);
const LOCAL_QUOTE_POOL_TYPES = parsePoolTypeList(process.env.LOCAL_QUOTE_POOL_TYPES);

function parsePoolTypeList(value: string | undefined): Set<string> {
    if (!value) return new Set();
    const entries = value
        .split(/[,\s]+/)
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
    return new Set(entries);
}

function isPoolTypeAllowed(poolType: string, allowList: Set<string>): boolean {
    if (allowList.size === 0) return true;
    for (const entry of allowList) {
        if (entry.toLowerCase() === 'all') return true;
        if (entry.toLowerCase() === poolType.toLowerCase()) return true;
    }
    return false;
}

export function createLocalQuoteEngine(): LocalQuoteEngine {
    const quoters: LocalQuoter[] = [
        createRaydiumCpmmQuoter(),
        createRaydiumClmmQuoter(),
        createRaydiumStandardQuoter(),
        createMeteoraDlmmQuoter(),
        createOrcaWhirlpoolQuoter(),
    ];

    return {
        enabled: LOCAL_QUOTE_ENABLED,
        fallbackToSdk: LOCAL_QUOTE_FALLBACK,
        quote: async (request: LocalQuoteRequest): Promise<LocalQuoteResult | null> => {
            if (!LOCAL_QUOTE_ENABLED) return null;
            if (!isPoolTypeAllowed(request.pool.type, LOCAL_QUOTE_POOL_TYPES)) return null;

            for (const quoter of quoters) {
                if (!quoter.supports(request.adapterName, request.pool.type)) continue;
                const result = await quoter.quote(request);
                if (result) return result;
            }

            return null;
        },
    };
}
