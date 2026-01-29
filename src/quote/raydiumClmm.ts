import BN from 'bn.js';
import Decimal from 'decimal.js';
import { PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import {
    ClmmConfigLayout,
    EXTENSION_TICKARRAY_BITMAP_SIZE,
    PoolInfoLayout,
    SwapMath,
    SqrtPriceMath,
    TickArrayBitmapExtensionLayout,
    TickArrayLayout,
    TickUtils,
    getPdaExBitmapAccount,
    getPdaTickArrayAddress,
} from '@raydium-io/raydium-sdk-v2';
import { TickArray, TickArrayBitmapExtensionType } from '@raydium-io/raydium-sdk-v2';
import { AccountSnapshot } from '../types';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';

const TOKEN_2022_PROGRAM = TOKEN_2022_PROGRAM_ID.toBase58();

function isToken2022Owner(snapshot: AccountSnapshot | null): boolean {
    return snapshot?.owner === TOKEN_2022_PROGRAM;
}

function toNumber(value: unknown): number {
    if (typeof value === 'number') return value;
    if (BN.isBN(value)) return value.toNumber();
    if (typeof value === 'bigint') return Number(value);
    if (typeof value === 'string') return Number(value);
    return 0;
}

function toBn(value: unknown): BN {
    if (BN.isBN(value)) return value as BN;
    if (typeof value === 'bigint') return new BN(value.toString());
    if (typeof value === 'number') return new BN(value);
    if (typeof value === 'string') return new BN(value, 10);
    return new BN(0);
}

function buildEmptyBitmap(): BN[][] {
    const row = Array.from({ length: 8 }, () => new BN(0));
    return Array.from({ length: EXTENSION_TICKARRAY_BITMAP_SIZE }, () => row.map((item) => item));
}

function buildTickArrayCache(args: {
    poolId: string;
    dependencyAccounts?: string[];
    getAccountSnapshot: (account: string, maxAgeMs?: number) => AccountSnapshot | null;
    accountMaxAgeMs?: number;
}): Record<number, TickArray> {
    const tickArrayCache: Record<number, TickArray> = {};
    if (!args.dependencyAccounts) return tickArrayCache;

    for (const account of args.dependencyAccounts) {
        const snapshot = args.getAccountSnapshot(account, args.accountMaxAgeMs);
        if (!snapshot?.data) continue;
        if (snapshot.data.length !== TickArrayLayout.span) continue;
        try {
            const decoded = TickArrayLayout.decode(snapshot.data);
            const poolId = decoded.poolId.toBase58();
            if (poolId !== args.poolId) continue;
            tickArrayCache[decoded.startTickIndex] = {
                address: new PublicKey(account),
                poolId: decoded.poolId,
                startTickIndex: decoded.startTickIndex,
                ticks: decoded.ticks,
                initializedTickCount: decoded.initializedTickCount,
            };
        } catch {
            continue;
        }
    }

    return tickArrayCache;
}

function getExBitmapInfo(args: {
    programId: PublicKey;
    poolId: PublicKey;
    getAccountSnapshot: (account: string, maxAgeMs?: number) => AccountSnapshot | null;
    accountMaxAgeMs?: number;
}): TickArrayBitmapExtensionType {
    const emptyPositive = buildEmptyBitmap();
    const emptyNegative = buildEmptyBitmap();
    const fallback: TickArrayBitmapExtensionType = {
        poolId: args.poolId,
        positiveTickArrayBitmap: emptyPositive,
        negativeTickArrayBitmap: emptyNegative,
    };

    try {
        const pda = getPdaExBitmapAccount(args.programId, args.poolId);
        const snapshot = args.getAccountSnapshot(pda.publicKey.toBase58(), args.accountMaxAgeMs);
        if (!snapshot?.data || snapshot.data.length !== TickArrayBitmapExtensionLayout.span) return fallback;
        const decoded = TickArrayBitmapExtensionLayout.decode(snapshot.data) as TickArrayBitmapExtensionType;
        if (decoded.poolId?.toBase58?.() !== args.poolId.toBase58()) return fallback;
        return decoded;
    } catch {
        return fallback;
    }
}

function queueTickArrayPrefetch(args: {
    request: LocalQuoteRequest;
    programId: PublicKey;
    poolId: PublicKey;
    startIndexes: number[];
}): void {
    const { request, programId, poolId, startIndexes } = args;
    const callback = request.prefetchAccounts;
    if (!callback || startIndexes.length === 0) return;

    const addresses = Array.from(new Set(startIndexes))
        .filter((start) => Number.isFinite(start))
        .map((start) => getPdaTickArrayAddress(programId, poolId, start).publicKey.toBase58());

    if (addresses.length === 0) return;
    try {
        void Promise.resolve(callback(addresses));
    } catch {
        // Ignore prefetch errors
    }
}

export function createRaydiumClmmQuoter(): LocalQuoter {
    return {
        name: 'RaydiumClmmLocal',
        supports: (adapterName: string, poolType: string): boolean => {
            return adapterName === 'Raydium' && poolType === 'Concentrated';
        },
        quote: (request: LocalQuoteRequest): LocalQuoteResult | null => {
            const { poolAccount, inputMint, outputMint, amountIn, getAccountSnapshot, accountMaxAgeMs } = request;
            if (!poolAccount?.data) return null;

            try {
                const poolInfo = PoolInfoLayout.decode(poolAccount.data);
                const mintA = poolInfo.mintA.toBase58();
                const mintB = poolInfo.mintB.toBase58();

                if (inputMint === outputMint) return null;
                if (inputMint !== mintA && inputMint !== mintB) return null;
                if (outputMint !== mintA && outputMint !== mintB) return null;

                const mintASnapshot = getAccountSnapshot(mintA, accountMaxAgeMs);
                const mintBSnapshot = getAccountSnapshot(mintB, accountMaxAgeMs);
                if (!mintASnapshot || !mintBSnapshot) return null;
                if (isToken2022Owner(mintASnapshot) || isToken2022Owner(mintBSnapshot)) return null;

                const configSnapshot = getAccountSnapshot(poolInfo.ammConfig.toBase58(), accountMaxAgeMs);
                if (!configSnapshot?.data) return null;
                const config = ClmmConfigLayout.decode(configSnapshot.data);
                const tradeFeeRate = toNumber((config as { tradeFeeRate?: unknown }).tradeFeeRate);

                const tickArrayCache = buildTickArrayCache({
                    poolId: request.pool.id,
                    dependencyAccounts: request.dependencyAccounts,
                    getAccountSnapshot,
                    accountMaxAgeMs,
                });
                const tickArraysTouched = Object.keys(tickArrayCache).length;

                const lastSavedTickArrayStartIndex = TickUtils.getTickArrayStartIndexByTick(
                    poolInfo.tickCurrent,
                    poolInfo.tickSpacing,
                );

                if (!tickArrayCache[lastSavedTickArrayStartIndex]) {
                    queueTickArrayPrefetch({
                        request,
                        programId: new PublicKey(request.pool.programId),
                        poolId: new PublicKey(request.pool.id),
                        startIndexes: [lastSavedTickArrayStartIndex],
                    });
                    return null;
                }

                const tickArrayBitmap = (poolInfo.tickArrayBitmap || []).map((item: unknown) => toBn(item));

                const programId = new PublicKey(request.pool.programId);
                const poolId = new PublicKey(request.pool.id);
                const exBitmapInfo = getExBitmapInfo({
                    programId,
                    poolId,
                    getAccountSnapshot,
                    accountMaxAgeMs,
                });

                const zeroForOne = inputMint === mintA;
                let result;
                try {
                    result = SwapMath.swapCompute(
                        programId,
                        poolId,
                        tickArrayCache,
                        tickArrayBitmap,
                        exBitmapInfo,
                        zeroForOne,
                        tradeFeeRate,
                        toBn(poolInfo.liquidity),
                        poolInfo.tickCurrent,
                        poolInfo.tickSpacing,
                        toBn(poolInfo.sqrtPriceX64),
                        amountIn,
                        lastSavedTickArrayStartIndex,
                        undefined,
                        true,
                    );
                } catch (error: any) {
                    const message = error?.message ? String(error.message) : String(error);
                    const match = message.match(/reading '(-?\d+)'/);
                    const parsed = match ? Number(match[1]) : NaN;
                    if (Number.isFinite(parsed)) {
                        const missingStart = TickUtils.getTickArrayStartIndexByTick(parsed, poolInfo.tickSpacing);
                        queueTickArrayPrefetch({
                            request,
                            programId,
                            poolId,
                            startIndexes: [missingStart],
                        });
                    }
                    return null;
                }

                if (!result.allTrade) return null;

                const expectedOut = result.amountCalculated.isNeg()
                    ? result.amountCalculated.abs()
                    : result.amountCalculated;

                if (expectedOut.isZero()) return null;

                const decimalsA = Number(poolInfo.mintDecimalsA ?? request.pool.tokenA.decimals);
                const decimalsB = Number(poolInfo.mintDecimalsB ?? request.pool.tokenB.decimals);
                const priceAtoB = SqrtPriceMath.sqrtPriceX64ToPrice(result.sqrtPriceX64, decimalsA, decimalsB);
                const executionPriceDecimal = zeroForOne ? priceAtoB : new Decimal(1).div(priceAtoB);
                const executionPrice = new BN(executionPriceDecimal.mul(1e9).toFixed(0));
                const sqrtPriceX64 = poolInfo.sqrtPriceX64 !== undefined && poolInfo.sqrtPriceX64 !== null
                    ? toBn(poolInfo.sqrtPriceX64)
                    : undefined;

                return {
                    expectedOut,
                    executionPrice,
                    feeAmount: result.feeAmount,
                    sqrtPriceX64,
                    tickArraysTouched,
                    hasToken2022: false,
                    hasTransferHook: false,
                };
            } catch {
                return null;
            }
        },
    };
}
