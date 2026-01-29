import { parseNumberEnv } from '../utils/env';

export type DexCuType = 'dlmm' | 'whirlpool' | 'raydium_clmm' | 'raydium_cpmm' | 'raydium_amm';

export interface SwapCharacteristics {
    dexType: DexCuType;
    binsCrossed: number;
    binArraysTouched: number;
    tickArraysTouched: number;
    hasToken2022: boolean;
    hasTransferHook: boolean;
}

export interface CuModelCoefficients {
    base: number;
    perBin: number;
    perBinArray: number;
    perTickArray: number;
    token2022Overhead: number;
    transferHookOverhead: number;
}

const CU_TOKEN2022_OVERHEAD = parseNumberEnv(process.env.CU_TOKEN2022_OVERHEAD, 20000);
const CU_TRANSFER_HOOK_OVERHEAD = parseNumberEnv(process.env.CU_TRANSFER_HOOK_OVERHEAD, 50000);

const DEFAULT_COEFFICIENTS: Record<DexCuType, CuModelCoefficients> = {
    dlmm: {
        base: parseNumberEnv(process.env.CU_DLMM_BASE, 80000),
        perBin: parseNumberEnv(process.env.CU_DLMM_PER_BIN, 3000),
        perBinArray: parseNumberEnv(process.env.CU_DLMM_PER_BINARRAY, 15000),
        perTickArray: parseNumberEnv(process.env.CU_DLMM_PER_TICKARRAY, 0),
        token2022Overhead: CU_TOKEN2022_OVERHEAD,
        transferHookOverhead: CU_TRANSFER_HOOK_OVERHEAD,
    },
    whirlpool: {
        base: parseNumberEnv(process.env.CU_WHIRLPOOL_BASE, 70000),
        perBin: parseNumberEnv(process.env.CU_WHIRLPOOL_PER_BIN, 2500),
        perBinArray: parseNumberEnv(process.env.CU_WHIRLPOOL_PER_BINARRAY, 0),
        perTickArray: parseNumberEnv(process.env.CU_WHIRLPOOL_PER_TICKARRAY, 12000),
        token2022Overhead: CU_TOKEN2022_OVERHEAD,
        transferHookOverhead: CU_TRANSFER_HOOK_OVERHEAD,
    },
    raydium_clmm: {
        base: parseNumberEnv(process.env.CU_RAYDIUM_CLMM_BASE, 75000),
        perBin: parseNumberEnv(process.env.CU_RAYDIUM_CLMM_PER_BIN, 2500),
        perBinArray: parseNumberEnv(process.env.CU_RAYDIUM_CLMM_PER_BINARRAY, 0),
        perTickArray: parseNumberEnv(process.env.CU_RAYDIUM_CLMM_PER_TICKARRAY, 12000),
        token2022Overhead: CU_TOKEN2022_OVERHEAD,
        transferHookOverhead: CU_TRANSFER_HOOK_OVERHEAD,
    },
    raydium_cpmm: {
        base: parseNumberEnv(process.env.CU_RAYDIUM_CPMM_BASE, 60000),
        perBin: parseNumberEnv(process.env.CU_RAYDIUM_CPMM_PER_BIN, 0),
        perBinArray: parseNumberEnv(process.env.CU_RAYDIUM_CPMM_PER_BINARRAY, 0),
        perTickArray: parseNumberEnv(process.env.CU_RAYDIUM_CPMM_PER_TICKARRAY, 0),
        token2022Overhead: CU_TOKEN2022_OVERHEAD,
        transferHookOverhead: CU_TRANSFER_HOOK_OVERHEAD,
    },
    raydium_amm: {
        base: parseNumberEnv(process.env.CU_RAYDIUM_AMM_BASE, 55000),
        perBin: parseNumberEnv(process.env.CU_RAYDIUM_AMM_PER_BIN, 0),
        perBinArray: parseNumberEnv(process.env.CU_RAYDIUM_AMM_PER_BINARRAY, 0),
        perTickArray: parseNumberEnv(process.env.CU_RAYDIUM_AMM_PER_TICKARRAY, 0),
        token2022Overhead: parseNumberEnv(process.env.CU_RAYDIUM_AMM_TOKEN2022_OVERHEAD, 0),
        transferHookOverhead: parseNumberEnv(process.env.CU_RAYDIUM_AMM_TRANSFER_HOOK_OVERHEAD, 0),
    },
};

const BUFFER_LOW_VARIANCE = parseNumberEnv(process.env.CU_BUFFER_LOW, 1.10);
const BUFFER_MEDIUM_VARIANCE = parseNumberEnv(process.env.CU_BUFFER_MEDIUM, 1.15);
const BUFFER_HIGH_VARIANCE = parseNumberEnv(process.env.CU_BUFFER_HIGH, 1.25);

const LOW_VARIANCE_THRESHOLD = parseNumberEnv(process.env.CU_VARIANCE_LOW_THRESHOLD, 0.10);
const HIGH_VARIANCE_THRESHOLD = parseNumberEnv(process.env.CU_VARIANCE_HIGH_THRESHOLD, 0.25);
const DEFAULT_VARIANCE = parseNumberEnv(process.env.CU_VARIANCE_DEFAULT, 0.15);

const ROUTE_BASE_OVERHEAD = 5000;
const ROUTE_HOP_OVERHEAD = 5000;
const THREE_HOP_CU_MULTIPLIER = Math.max(
    1,
    parseNumberEnv(process.env.CU_THREE_HOP_MULTIPLIER, 1),
);

export class CuEstimator {
    private coefficients: Map<DexCuType, CuModelCoefficients>;
    private history: Map<DexCuType, { estimated: number; actual: number }[]>;
    private readonly maxHistorySize: number;

    constructor(maxHistorySize = 100) {
        this.coefficients = new Map(Object.entries(DEFAULT_COEFFICIENTS) as [DexCuType, CuModelCoefficients][]);
        this.history = new Map();
        this.maxHistorySize = Math.max(10, maxHistorySize);
    }

    estimateSwapCU(characteristics: SwapCharacteristics): number {
        const coef = this.coefficients.get(characteristics.dexType);
        if (!coef) {
            console.warn(`[CU] Unknown DEX type: ${characteristics.dexType}, using fallback`);
            return 150000;
        }

        let cu = coef.base;
        cu += coef.perBin * Math.max(0, characteristics.binsCrossed || 0);
        cu += coef.perBinArray * Math.max(0, characteristics.binArraysTouched || 0);
        cu += coef.perTickArray * Math.max(0, characteristics.tickArraysTouched || 0);

        if (characteristics.hasToken2022) {
            cu += coef.token2022Overhead;
        }
        if (characteristics.hasTransferHook) {
            cu += coef.transferHookOverhead;
        }

        return Math.ceil(cu);
    }

    estimateRouteCU(hops: SwapCharacteristics[]): number {
        let totalCU = ROUTE_BASE_OVERHEAD;
        for (const hop of hops) {
            totalCU += this.estimateSwapCU(hop);
        }
        if (hops.length > 1) {
            totalCU += ROUTE_HOP_OVERHEAD * (hops.length - 1);
        }
        return totalCU;
    }

    estimateWithBuffer(hops: SwapCharacteristics[]): {
        estimate: number;
        withBuffer: number;
        bufferMultiplier: number;
    } {
        const estimate = this.estimateRouteCU(hops);
        let bufferMultiplier = this.getAdaptiveBuffer(hops);
        if (hops.length >= 3 && THREE_HOP_CU_MULTIPLIER > 1) {
            bufferMultiplier *= THREE_HOP_CU_MULTIPLIER;
        }
        const withBuffer = Math.ceil(estimate * bufferMultiplier);
        return { estimate, withBuffer, bufferMultiplier };
    }

    recordActualCU(dexType: DexCuType, characteristics: SwapCharacteristics, actualCU: number): void {
        const estimated = this.estimateSwapCU(characteristics);
        if (!this.history.has(dexType)) {
            this.history.set(dexType, []);
        }
        const history = this.history.get(dexType)!;
        history.push({ estimated, actual: actualCU });
        if (history.length > this.maxHistorySize) {
            history.shift();
        }
    }

    getStats(): Record<string, { variance: number; sampleSize: number }> {
        const stats: Record<string, { variance: number; sampleSize: number }> = {};
        for (const [dexType, history] of this.history) {
            stats[dexType] = {
                variance: this.getVarianceForDex(dexType),
                sampleSize: history.length,
            };
        }
        return stats;
    }

    setCoefficients(dexType: DexCuType, coef: CuModelCoefficients): void {
        this.coefficients.set(dexType, coef);
    }

    getCoefficients(dexType: DexCuType): CuModelCoefficients | undefined {
        return this.coefficients.get(dexType);
    }

    private getAdaptiveBuffer(hops: SwapCharacteristics[]): number {
        let maxVariance = 0;
        for (const hop of hops) {
            maxVariance = Math.max(maxVariance, this.getVarianceForDex(hop.dexType));
        }

        if (maxVariance <= LOW_VARIANCE_THRESHOLD) {
            return BUFFER_LOW_VARIANCE;
        }
        if (maxVariance > HIGH_VARIANCE_THRESHOLD) {
            return BUFFER_HIGH_VARIANCE;
        }
        return BUFFER_MEDIUM_VARIANCE;
    }

    private getVarianceForDex(dexType: DexCuType): number {
        const history = this.history.get(dexType);
        if (!history || history.length < 10) {
            return DEFAULT_VARIANCE;
        }

        const errors = history.map((entry) => Math.abs(entry.actual - entry.estimated) / entry.estimated);
        const meanError = errors.reduce((sum, value) => sum + value, 0) / errors.length;
        return meanError;
    }
}

let cuEstimator: CuEstimator | null = null;

export function initCuEstimator(maxHistorySize?: number): CuEstimator {
    cuEstimator = new CuEstimator(maxHistorySize);
    return cuEstimator;
}

export function getCuEstimator(): CuEstimator {
    if (!cuEstimator) {
        cuEstimator = new CuEstimator();
    }
    return cuEstimator;
}
