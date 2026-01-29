import { Connection, PublicKey } from '@solana/web3.js';
import { parseNumberEnv } from '../utils/env';

export interface PriorityFeeConfig {
    targetPercentile: number;
    minMicroLamports: number;
    maxMicroLamports: number;
    cacheTtlMs: number;
    maxAccountsPerQuery: number;
}

const DEFAULT_CONFIG: PriorityFeeConfig = {
    targetPercentile: parseNumberEnv(process.env.PRIORITY_FEE_TARGET_PERCENTILE, 75),
    minMicroLamports: parseNumberEnv(process.env.PRIORITY_FEE_MIN_MICROLAMPORTS, 1000),
    maxMicroLamports: parseNumberEnv(process.env.PRIORITY_FEE_MAX_MICROLAMPORTS, 100000),
    cacheTtlMs: parseNumberEnv(process.env.PRIORITY_FEE_CACHE_TTL_MS, 2000),
    maxAccountsPerQuery: parseNumberEnv(process.env.PRIORITY_FEE_MAX_ACCOUNTS_PER_QUERY, 128),
};

type FeeCacheEntry = {
    fees: number[];
    fetchedAt: number;
};

export class PriorityFeeCalculator {
    private config: PriorityFeeConfig;
    private connection: Connection;
    private cache: Map<string, FeeCacheEntry> = new Map();

    constructor(connection: Connection, config: Partial<PriorityFeeConfig> = {}) {
        this.connection = connection;
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    async getPriorityFee(writableAccounts: PublicKey[]): Promise<number> {
        const fees = await this.getFeeSamples(writableAccounts);
        if (fees.length === 0) {
            return this.config.minMicroLamports;
        }
        const fee = this.calculatePercentile(fees, this.config.targetPercentile);
        return this.applyBounds(fee);
    }

    async getPriorityFeeWithCap(writableAccounts: PublicKey[]): Promise<{ fee: number; p50: number; p75: number; p90: number; p99: number }> {
        const fees = await this.getFeeSamples(writableAccounts);
        if (fees.length === 0) {
            const fallback = this.config.minMicroLamports;
            return { fee: fallback, p50: fallback, p75: fallback, p90: fallback, p99: fallback };
        }

        const p50 = this.calculatePercentile(fees, 50);
        const p75 = this.calculatePercentile(fees, 75);
        const p90 = this.calculatePercentile(fees, 90);
        const p99 = this.calculatePercentile(fees, 99);
        let targetFee = this.calculatePercentile(fees, this.config.targetPercentile);
        targetFee = Math.min(targetFee, p99);

        return {
            fee: this.applyBounds(targetFee),
            p50,
            p75,
            p90,
            p99,
        };
    }

    clearCache(): void {
        this.cache.clear();
    }

    getCacheStats(): { size: number } {
        return { size: this.cache.size };
    }

    private async getFeeSamples(writableAccounts: PublicKey[]): Promise<number[]> {
        if (!writableAccounts.length) return [];
        const accounts = writableAccounts.slice(0, this.config.maxAccountsPerQuery);
        const key = this.hashAccounts(accounts);
        const now = Date.now();
        const cached = this.cache.get(key);
        if (cached && now - cached.fetchedAt < this.config.cacheTtlMs) {
            return cached.fees;
        }

        try {
            const response = await this.connection.getRecentPrioritizationFees({
                lockedWritableAccounts: accounts,
            });
            const fees = response
                .map((entry) => entry.prioritizationFee)
                .filter((fee) => Number.isFinite(fee) && fee > 0);
            this.cache.set(key, { fees, fetchedAt: now });
            return fees;
        } catch (error: any) {
            console.warn(`⚠️ [PriorityFee] Account fee fetch failed: ${error?.message || String(error)}`);
            return [];
        }
    }

    private calculatePercentile(values: number[], percentile: number): number {
        if (!values.length) return 0;
        const sorted = [...values].sort((a, b) => a - b);
        const index = Math.floor((percentile / 100) * sorted.length);
        return sorted[Math.min(index, sorted.length - 1)];
    }

    private hashAccounts(accounts: PublicKey[]): string {
        return accounts
            .map((account) => account.toBase58())
            .sort()
            .join(',')
            .slice(0, 256);
    }

    private applyBounds(value: number): number {
        const minValue = Math.max(0, this.config.minMicroLamports);
        const maxValue = Math.max(minValue, this.config.maxMicroLamports);
        if (!Number.isFinite(value)) return minValue;
        return Math.max(minValue, Math.min(Math.ceil(value), maxValue));
    }
}

const calculators = new Map<string, PriorityFeeCalculator>();

export function getPriorityFeeCalculator(connection: Connection, config?: Partial<PriorityFeeConfig>): PriorityFeeCalculator {
    const key = connection.rpcEndpoint;
    const existing = calculators.get(key);
    if (existing) return existing;
    const calculator = new PriorityFeeCalculator(connection, config);
    calculators.set(key, calculator);
    return calculator;
}
