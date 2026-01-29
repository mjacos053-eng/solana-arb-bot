import { parseBoolEnv, parseNumberEnv } from '../utils/env';

export interface TipCalculationParams {
    profitLamports: number;
    estimatedCU: number;
    isCompetitiveRoute: boolean;
    recentTipFloor?: number;
}

export interface TipConfig {
    minTipLamports: number;
    defaultFloorLamports: number;
    tipPerCuMicroLamports: number;
    profitCapPct: number;
    competitiveMultiplier: number;
    adaptiveEnabled: boolean;
    adaptiveSampleSize: number;
    adaptivePercentile: number;
}

const DEFAULT_CONFIG: TipConfig = {
    minTipLamports: parseNumberEnv(process.env.JITO_MIN_TIP_LAMPORTS, 200000),
    defaultFloorLamports: parseNumberEnv(process.env.JITO_DEFAULT_FLOOR_LAMPORTS, 200000),
    tipPerCuMicroLamports: parseNumberEnv(process.env.JITO_TIP_PER_CU_MICROLAMPORTS, 150),
    profitCapPct: parseNumberEnv(process.env.JITO_PROFIT_CAP_PCT, 50),
    competitiveMultiplier: parseNumberEnv(process.env.JITO_COMPETITIVE_MULTIPLIER, 1.5),
    adaptiveEnabled: parseBoolEnv(process.env.JITO_ADAPTIVE_ENABLED, true),
    adaptiveSampleSize: Math.max(10, parseNumberEnv(process.env.JITO_ADAPTIVE_SAMPLE_SIZE, 100)),
    adaptivePercentile: Math.max(0, Math.min(100, parseNumberEnv(process.env.JITO_ADAPTIVE_PERCENTILE, 75))),
};

export class JitoTipCalculator {
    private config: TipConfig;
    private recentTips: number[] = [];

    constructor(config: Partial<TipConfig> = {}) {
        this.config = { ...DEFAULT_CONFIG, ...config };
    }

    calculateTip(params: TipCalculationParams): number {
        const { profitLamports, estimatedCU, isCompetitiveRoute, recentTipFloor } = params;
        const minTip = Math.max(0, this.config.minTipLamports);
        const floor = Math.max(minTip, recentTipFloor ?? this.config.defaultFloorLamports);

        let tipPerCu = this.config.tipPerCuMicroLamports;
        if (isCompetitiveRoute) {
            tipPerCu *= this.config.competitiveMultiplier;
        }

        const adaptiveTipPerCu = this.getAdaptiveTipPerCu();
        if (adaptiveTipPerCu > 0) {
            tipPerCu = Math.max(tipPerCu, adaptiveTipPerCu);
        }

        const cuBasedTip = estimatedCU > 0
            ? Math.floor((tipPerCu * estimatedCU) / 1_000_000)
            : 0;

        let tip = Math.max(floor, cuBasedTip);

        if (Number.isFinite(profitLamports) && profitLamports > 0) {
            const profitCap = Math.floor(profitLamports * (this.config.profitCapPct / 100));
            tip = Math.min(tip, profitCap, profitLamports);
        }

        tip = Math.max(tip, minTip);
        return tip;
    }

    recordLandedTip(tipLamports: number, computeUnits: number): void {
        if (!this.config.adaptiveEnabled) return;
        if (computeUnits <= 0) return;
        const tipPerCu = (tipLamports * 1_000_000) / computeUnits;
        if (!Number.isFinite(tipPerCu) || tipPerCu <= 0) return;
        this.recentTips.push(tipPerCu);
        if (this.recentTips.length > this.config.adaptiveSampleSize) {
            this.recentTips.shift();
        }
    }

    getTipEfficiency(tipLamports: number, computeUnits: number): number {
        if (computeUnits <= 0) return 0;
        return (tipLamports * 1_000_000) / computeUnits;
    }

    private getAdaptiveTipPerCu(): number {
        if (!this.config.adaptiveEnabled) return 0;
        if (this.recentTips.length < Math.min(10, this.config.adaptiveSampleSize)) return 0;

        const sorted = [...this.recentTips].sort((a, b) => a - b);
        const index = Math.floor((this.config.adaptivePercentile / 100) * sorted.length);
        return sorted[Math.min(index, sorted.length - 1)] ?? 0;
    }
}

let tipCalculator: JitoTipCalculator | null = null;

export function initTipCalculator(config?: Partial<TipConfig>): JitoTipCalculator {
    tipCalculator = new JitoTipCalculator(config);
    return tipCalculator;
}

export function getTipCalculator(): JitoTipCalculator {
    if (!tipCalculator) {
        tipCalculator = new JitoTipCalculator();
    }
    return tipCalculator;
}
