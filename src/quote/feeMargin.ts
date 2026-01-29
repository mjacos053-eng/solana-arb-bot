import BN from 'bn.js';
import { parseNumberEnv } from '../utils/env';

interface FeeMarginParams {
    baseFee: BN;
    variableFee: BN;
    clockAgeSec: number;
    isVolatilePool: boolean;
}

const CLOCK_STALE_THRESHOLD_SEC = parseNumberEnv(process.env.CLOCK_STALE_THRESHOLD_SEC, 0.5);
const STALE_CLOCK_FEE_MARGIN_BPS = parseNumberEnv(process.env.CLOCK_STALE_FEE_MARGIN_BPS, 5);
const VOLATILE_FEE_MARGIN_BPS = parseNumberEnv(process.env.CLOCK_VOLATILE_FEE_MARGIN_BPS, 10);

export function calculateFeeWithMargin(params: FeeMarginParams): BN {
    const { baseFee, variableFee, clockAgeSec, isVolatilePool } = params;
    let totalFee = baseFee.add(variableFee);

    if (clockAgeSec > CLOCK_STALE_THRESHOLD_SEC) {
        const margin = totalFee.muln(STALE_CLOCK_FEE_MARGIN_BPS).divn(10000);
        totalFee = totalFee.add(margin);
    }

    if (isVolatilePool) {
        const margin = totalFee.muln(VOLATILE_FEE_MARGIN_BPS).divn(10000);
        totalFee = totalFee.add(margin);
    }

    return totalFee;
}

export function isPoolVolatile(args: {
    lastUpdateTimestamp: number;
    currentTimestamp: number;
    filterPeriodSec: number;
}): boolean {
    const { lastUpdateTimestamp, currentTimestamp, filterPeriodSec } = args;
    if (!Number.isFinite(lastUpdateTimestamp) || !Number.isFinite(currentTimestamp)) return false;
    if (!Number.isFinite(filterPeriodSec) || filterPeriodSec <= 0) return false;
    return currentTimestamp - lastUpdateTimestamp < filterPeriodSec;
}
