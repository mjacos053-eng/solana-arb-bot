import BN from 'bn.js';
import Decimal from 'decimal.js';
import { BorshAccountsCoder } from '@coral-xyz/anchor';
import {
    AccountLayout,
    TOKEN_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID,
    unpackMint,
} from '@solana/spl-token';
import { AccountInfo, AccountMeta, PublicKey, SYSVAR_CLOCK_PUBKEY } from '@solana/web3.js';
import DLMM, {
    BinArrayAccount,
    BinArrayBitmapExtensionAccount,
    ClockLayout,
    IDL,
    TokenReserve,
    binIdToBinArrayIndex,
    deriveBinArray,
    deriveBinArrayBitmapExtension,
    getBinArrayLowerUpperBinId,
} from '@meteora-ag/dlmm';
import { AccountSnapshot } from '../types';
import { parseNumberEnv } from '../utils/env';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';
import { getClockCache, initClockCache } from '../cache/clockCache';
import { calculateFeeWithMargin, isPoolVolatile } from './feeMargin';

const ACCOUNT_LAYOUT_SIZE = AccountLayout.span;
const METEORA_POOL_TYPE = 'dlmm';
const ACCOUNTS_CODER = new BorshAccountsCoder(IDL as any);

const DLMM_INITIAL_BIN_ARRAYS = Math.max(1, parseNumberEnv(process.env.DLMM_INITIAL_BIN_ARRAYS, 5));
const DLMM_MAX_COVERAGE_ITERATIONS = Math.max(0, parseNumberEnv(process.env.DLMM_MAX_COVERAGE_ITERATIONS, 3));
const DLMM_INCOMPLETE_QUOTE_MARGIN_BPS = Math.max(0, parseNumberEnv(process.env.DLMM_INCOMPLETE_QUOTE_MARGIN_BPS, 50));
const DLMM_INCOMPLETE_LOG_EVERY_MS = Math.max(0, parseNumberEnv(process.env.DLMM_INCOMPLETE_LOG_EVERY_MS, 60000));
const DLMM_PREFETCH_DEBOUNCE_MS = Math.max(0, parseNumberEnv(process.env.DLMM_PREFETCH_DEBOUNCE_MS, 200));
const DLMM_PREFETCH_COOLDOWN_MS = Math.max(0, parseNumberEnv(process.env.DLMM_PREFETCH_COOLDOWN_MS, 1000));
const CLOCK_CACHE_TTL_MS = Math.max(0, parseNumberEnv(process.env.CLOCK_CACHE_TTL_MS, 400));
const DEFAULT_CLOCK_AGE_SEC = CLOCK_CACHE_TTL_MS > 0 ? CLOCK_CACHE_TTL_MS / 1000 : 0;

const incompleteLogAt = new Map<string, number>();
const pendingPrefetch = new Set<string>();
const prefetchCooldown = new Map<string, number>();
let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
let pendingPrefetchCallback: ((accounts: string[]) => void | Promise<void>) | null = null;

type BinArrayCache = {
    binArrays: Map<number, BinArrayAccount>;
    bitmapExtension: BinArrayBitmapExtensionAccount | null;
};

type CoverageResult = {
    complete: boolean;
    missingBinArrayIndex?: number;
    binArraysUsed: number;
    binArraysTouched: number;
    binsCrossed: number;
};

type QuoteWithCoverage = LocalQuoteResult & {
    coverageComplete: boolean;
    binArraysUsed: number;
};

function decodeAccount<T>(name: string, snapshot: AccountSnapshot | null): T | null {
    if (!snapshot?.data) return null;
    try {
        return ACCOUNTS_CODER.decode(name, snapshot.data) as T;
    } catch {
        return null;
    }
}

function decodeTokenAccountAmount(snapshot: AccountSnapshot | null): bigint | null {
    if (!snapshot?.data || snapshot.data.length < ACCOUNT_LAYOUT_SIZE) return null;
    const data = snapshot.data.length === ACCOUNT_LAYOUT_SIZE
        ? snapshot.data
        : snapshot.data.slice(0, ACCOUNT_LAYOUT_SIZE);
    const decoded = AccountLayout.decode(data) as { amount?: bigint };
    return decoded.amount ?? null;
}

function snapshotToAccountInfo(snapshot: AccountSnapshot, owner: PublicKey): AccountInfo<Buffer> {
    return {
        data: snapshot.data,
        executable: Boolean(snapshot.executable),
        lamports: snapshot.lamports ?? 0,
        owner,
    };
}

function decodeMint(snapshot: AccountSnapshot | null, mintKey: PublicKey): ReturnType<typeof unpackMint> | null {
    if (!snapshot?.data) return null;
    try {
        const owner = snapshot.owner ? new PublicKey(snapshot.owner) : TOKEN_PROGRAM_ID;
        const info = snapshotToAccountInfo(snapshot, owner);
        return unpackMint(mintKey, info, owner);
    } catch {
        return null;
    }
}

function buildTokenReserve(args: {
    mint: PublicKey;
    reserve: PublicKey;
    mintSnapshot: AccountSnapshot | null;
    reserveSnapshot: AccountSnapshot | null;
}): TokenReserve | null {
    const { mint, reserve, mintSnapshot, reserveSnapshot } = args;
    const mintInfo = decodeMint(mintSnapshot, mint);
    const reserveAmount = decodeTokenAccountAmount(reserveSnapshot);
    if (!mintInfo || reserveAmount === null) return null;
    const owner = mintSnapshot?.owner ? new PublicKey(mintSnapshot.owner) : TOKEN_PROGRAM_ID;
    const transferHookAccountMetas: AccountMeta[] = [];
    return {
        publicKey: mint,
        reserve,
        mint: mintInfo,
        amount: reserveAmount,
        owner,
        transferHookAccountMetas,
    };
}

function isDlmmPoolType(poolType: string): boolean {
    return poolType.toLowerCase() === METEORA_POOL_TYPE;
}

function toBn(value: unknown): BN {
    if (BN.isBN(value)) return value as BN;
    if (typeof value === 'bigint') return new BN(value.toString());
    if (typeof value === 'number') return new BN(value);
    if (typeof value === 'string') return new BN(value, 10);
    if (value && typeof (value as { toString?: () => string }).toString === 'function') {
        return new BN((value as { toString: () => string }).toString());
    }
    return new BN(0);
}

function toNumber(value: unknown, fallback = 0): number {
    if (typeof value === 'number') return value;
    if (typeof value === 'bigint') return Number(value);
    if (BN.isBN(value)) return (value as BN).toNumber();
    if (typeof value === 'string') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    }
    return fallback;
}

function shouldLogIncomplete(poolId: string): boolean {
    if (DLMM_INCOMPLETE_LOG_EVERY_MS <= 0) return false;
    const now = Date.now();
    const last = incompleteLogAt.get(poolId) ?? 0;
    if (now - last < DLMM_INCOMPLETE_LOG_EVERY_MS) return false;
    incompleteLogAt.set(poolId, now);
    return true;
}

function queuePrefetch(request: LocalQuoteRequest, accounts: string[]): void {
    const callback = request.prefetchAccounts;
    if (!callback || accounts.length === 0) return;

    const now = Date.now();
    let queued = false;
    for (const account of accounts) {
        const last = prefetchCooldown.get(account) ?? 0;
        if (DLMM_PREFETCH_COOLDOWN_MS > 0 && now - last < DLMM_PREFETCH_COOLDOWN_MS) continue;
        prefetchCooldown.set(account, now);
        pendingPrefetch.add(account);
        queued = true;
    }
    if (!queued) return;

    pendingPrefetchCallback = callback;

    const flush = () => {
        prefetchTimer = null;
        const batch = Array.from(pendingPrefetch);
        pendingPrefetch.clear();
        const cb = pendingPrefetchCallback;
        pendingPrefetchCallback = null;
        if (!cb || batch.length === 0) return;
        try {
            void Promise.resolve(cb(batch));
        } catch {
            // Ignore prefetch errors
        }
    };

    if (DLMM_PREFETCH_DEBOUNCE_MS <= 0) {
        flush();
        return;
    }

    if (prefetchTimer) return;
    prefetchTimer = setTimeout(flush, DLMM_PREFETCH_DEBOUNCE_MS);
}

function getBinArrayIndex(binId: number): number {
    return binIdToBinArrayIndex(new BN(binId)).toNumber();
}

function getBinArrayIndexFromAccount(binArray: any): number | null {
    if (!binArray) return null;
    const rawIndex = binArray.index ?? binArray.binArrayIndex;
    if (rawIndex === undefined || rawIndex === null) return null;
    if (BN.isBN(rawIndex)) return rawIndex.toNumber();
    if (typeof rawIndex === 'number') return rawIndex;
    if (typeof rawIndex === 'bigint') return Number(rawIndex);
    if (typeof rawIndex === 'string') {
        const parsed = Number(rawIndex);
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function deriveBinArrayPda(
    lbPairKey: PublicKey,
    binArrayIndex: number,
    programId: PublicKey,
): PublicKey {
    return deriveBinArray(lbPairKey, new BN(binArrayIndex), programId)[0];
}

function applyMargin(amount: BN, marginBps: number): BN {
    if (marginBps <= 0) return amount;
    const safeBps = Math.min(10000, Math.max(0, marginBps));
    return amount.mul(new BN(10000 - safeBps)).div(new BN(10000));
}

function getBinLiquidity(args: {
    binArray: BinArrayAccount;
    binArrayIndex: number;
    binId: number;
    isInputX: boolean;
}): BN {
    const { binArray, binArrayIndex, binId, isInputX } = args;
    const [lowerBinId] = getBinArrayLowerUpperBinId(new BN(binArrayIndex));
    const localIndex = binId - lowerBinId.toNumber();
    if (localIndex < 0 || localIndex >= binArray.account.bins.length) {
        return new BN(0);
    }
    const bin = binArray.account.bins[localIndex];
    return isInputX ? toBn(bin.amountX) : toBn(bin.amountY);
}

function simulateSwapCoverage(args: {
    amountIn: BN;
    activeBinId: number;
    direction: number;
    cache: BinArrayCache;
    lbPair: any;
    isInputX: boolean;
}): CoverageResult {
    const { amountIn, activeBinId, direction, cache, lbPair, isInputX } = args;
    let currentBinId = activeBinId;
    let remainingAmount = amountIn.clone();
    const touchedArrays = new Set<number>();
    let binsCrossed = 0;

    const minBinId = toNumber(lbPair?.parameters?.minBinId ?? lbPair?.minBinId, -Number.MAX_SAFE_INTEGER);
    const maxBinId = toNumber(lbPair?.parameters?.maxBinId ?? lbPair?.maxBinId, Number.MAX_SAFE_INTEGER);
    const zero = new BN(0);

    while (remainingAmount.gt(zero)) {
        const binArrayIndex = getBinArrayIndex(currentBinId);
        const binArray = cache.binArrays.get(binArrayIndex);
        if (!binArray) {
            return {
                complete: false,
                missingBinArrayIndex: binArrayIndex,
                binArraysUsed: touchedArrays.size,
                binArraysTouched: touchedArrays.size,
                binsCrossed,
            };
        }

        touchedArrays.add(binArrayIndex);
        const binLiquidity = getBinLiquidity({
            binArray,
            binArrayIndex,
            binId: currentBinId,
            isInputX,
        });

        if (binLiquidity.isZero()) {
            currentBinId += direction;
            binsCrossed += 1;
            if (currentBinId < minBinId || currentBinId > maxBinId) {
                break;
            }
            continue;
        }

        const consumed = remainingAmount.lt(binLiquidity) ? remainingAmount : binLiquidity;
        remainingAmount = remainingAmount.sub(consumed);

        if (remainingAmount.gt(zero)) {
            currentBinId += direction;
            binsCrossed += 1;
            if (currentBinId < minBinId || currentBinId > maxBinId) {
                break;
            }
        }
    }

    return {
        complete: true,
        binArraysUsed: touchedArrays.size,
        binArraysTouched: touchedArrays.size,
        binsCrossed,
    };
}

function buildInitialCache(args: {
    request: LocalQuoteRequest;
    lbPair: any;
    swapForY: boolean;
}): BinArrayCache {
    const { request, lbPair, swapForY } = args;
    const cache: BinArrayCache = {
        binArrays: new Map(),
        bitmapExtension: null,
    };

    const poolKey = new PublicKey(request.pool.id);
    const programId = new PublicKey(request.pool.programId);

    if (request.dependencyAccounts?.length) {
        for (const accountKey of request.dependencyAccounts) {
            const snapshot = request.getAccountSnapshot(accountKey, request.accountMaxAgeMs);
            if (!snapshot?.data) continue;

            const binArray = decodeAccount<any>('binArray', snapshot);
            if (binArray) {
                if (binArray.lbPair && !binArray.lbPair.equals(poolKey)) {
                    continue;
                }
                const index = getBinArrayIndexFromAccount(binArray);
                if (index !== null) {
                    cache.binArrays.set(index, {
                        publicKey: new PublicKey(accountKey),
                        account: binArray,
                    } as BinArrayAccount);
                }
                continue;
            }

            const bitmap = decodeAccount<any>('binArrayBitmapExtension', snapshot);
            if (bitmap) {
                if (bitmap.lbPair && !bitmap.lbPair.equals(poolKey)) {
                    continue;
                }
                cache.bitmapExtension = {
                    publicKey: new PublicKey(accountKey),
                    account: bitmap,
                } as BinArrayBitmapExtensionAccount;
            }
        }
    }

    if (!cache.bitmapExtension) {
        const bitmapKey = deriveBinArrayBitmapExtension(poolKey, programId)[0];
        const bitmapSnapshot = request.getAccountSnapshot(bitmapKey.toBase58(), request.accountMaxAgeMs);
        const bitmap = decodeAccount<any>('binArrayBitmapExtension', bitmapSnapshot);
        if (bitmap && (!bitmap.lbPair || bitmap.lbPair.equals(poolKey))) {
            cache.bitmapExtension = {
                publicKey: bitmapKey,
                account: bitmap,
            } as BinArrayBitmapExtensionAccount;
        } else {
            queuePrefetch(request, [bitmapKey.toBase58()]);
        }
    }

    const activeBinId = toNumber(lbPair?.activeId ?? lbPair?.activeId?.toNumber?.(), 0);
    const activeIndex = getBinArrayIndex(activeBinId);
    const direction = swapForY ? 1 : -1;

    const missing: string[] = [];
    for (let offset = 0; offset < DLMM_INITIAL_BIN_ARRAYS; offset += 1) {
        const index = activeIndex + offset * direction;
        if (cache.binArrays.has(index)) continue;
        const binArrayKey = deriveBinArrayPda(poolKey, index, programId);
        const snapshot = request.getAccountSnapshot(binArrayKey.toBase58(), request.accountMaxAgeMs);
        const binArray = decodeAccount<any>('binArray', snapshot);
        if (!binArray) {
            missing.push(binArrayKey.toBase58());
            continue;
        }
        if (binArray.lbPair && !binArray.lbPair.equals(poolKey)) continue;
        cache.binArrays.set(index, {
            publicKey: binArrayKey,
            account: binArray,
        } as BinArrayAccount);
    }

    if (missing.length > 0) {
        queuePrefetch(request, missing);
    }

    return cache;
}

async function quoteWithCoverage(args: {
    request: LocalQuoteRequest;
    lbPair: any;
    tokenX: TokenReserve;
    tokenY: TokenReserve;
    swapForY: boolean;
    cache: BinArrayCache;
}): Promise<QuoteWithCoverage | null> {
    const { request, lbPair, tokenX, tokenY, swapForY, cache } = args;
    const poolKey = new PublicKey(request.pool.id);
    const programId = new PublicKey(request.pool.programId);
    const activeBinId = toNumber(lbPair?.activeId ?? lbPair?.activeId?.toNumber?.(), 0);
    const direction = swapForY ? 1 : -1;
    const isInputX = swapForY;

    let coverage: CoverageResult = {
        complete: true,
        binArraysUsed: cache.binArrays.size,
        binArraysTouched: cache.binArrays.size,
        binsCrossed: 0,
    };

    for (let iteration = 0; iteration <= DLMM_MAX_COVERAGE_ITERATIONS; iteration += 1) {
        coverage = simulateSwapCoverage({
            amountIn: request.amountIn,
            activeBinId,
            direction,
            cache,
            lbPair,
            isInputX,
        });

        if (coverage.complete) break;
        if (coverage.missingBinArrayIndex === undefined) break;
        if (iteration >= DLMM_MAX_COVERAGE_ITERATIONS) break;

        const missingKey = deriveBinArrayPda(poolKey, coverage.missingBinArrayIndex, programId);
        queuePrefetch(request, [missingKey.toBase58()]);
        const snapshot = request.getAccountSnapshot(missingKey.toBase58(), request.accountMaxAgeMs);
        const binArray = decodeAccount<any>('binArray', snapshot);
        if (!binArray || (binArray.lbPair && !binArray.lbPair.equals(poolKey))) {
            break;
        }
        const index = getBinArrayIndexFromAccount(binArray);
        if (index !== null) {
            cache.binArrays.set(index, {
                publicKey: missingKey,
                account: binArray,
            } as BinArrayAccount);
        } else {
            break;
        }
    }

    const binArrayAccounts = Array.from(cache.binArrays.entries())
        .sort((a, b) => a[0] - b[0])
        .map((entry) => entry[1]);
    if (binArrayAccounts.length === 0) return null;

    const cachedClock = getClockCache() ?? initClockCache(request.getAccountSnapshot);
    let clock: any = cachedClock?.getClock() ?? null;
    let clockAgeSec = 0;
    const cachedClockAgeMs = cachedClock?.getClockAgeMs();
    if (typeof cachedClockAgeMs === 'number' && cachedClockAgeMs >= 0) {
        clockAgeSec = cachedClockAgeMs / 1000;
    }
    if (!clock) {
        const clockKey = SYSVAR_CLOCK_PUBKEY.toBase58();
        const clockSnapshot = request.getAccountSnapshot(clockKey, request.accountMaxAgeMs);
        if (clockSnapshot?.data) {
            try {
                clock = ClockLayout.decode(clockSnapshot.data);
                if (typeof clockSnapshot.updatedAt === 'number') {
                    clockAgeSec = Math.max(0, (Date.now() - clockSnapshot.updatedAt) / 1000);
                }
            } catch {
                clock = null;
            }
        } else {
            queuePrefetch(request, [clockKey]);
        }
    }
    if (!clock) {
        const nowSec = Math.floor(Date.now() / 1000);
        const cachedSlot = typeof (cachedClock as any)?.getCurrentSlot === 'function'
            ? (cachedClock as any).getCurrentSlot()
            : 0;
        clock = {
            slot: BigInt(Math.max(0, cachedSlot)),
            epochStartTimestamp: 0n,
            epoch: 0n,
            leaderScheduleEpoch: 0n,
            unixTimestamp: BigInt(nowSec),
        };
        if (!clockAgeSec) {
            clockAgeSec = DEFAULT_CLOCK_AGE_SEC;
        }
    }

    try {
        const dummyProgram = { programId } as any;
        const dlmm = new DLMM(
            poolKey,
            dummyProgram,
            lbPair,
            cache.bitmapExtension,
            tokenX,
            tokenY,
            [null, null],
            clock,
            { programId },
        );

        const slippage = new BN(0);
        const quote = dlmm.swapQuote(request.amountIn, swapForY, slippage, binArrayAccounts, false);
        if (!quote?.outAmount || quote.outAmount.isZero()) return null;

        const isInputXMint = request.inputMint === tokenX.publicKey.toBase58();
        const inputDecimals = isInputXMint ? tokenX.mint.decimals : tokenY.mint.decimals;
        const outputDecimals = isInputXMint ? tokenY.mint.decimals : tokenX.mint.decimals;
        const amountInDecimal = new Decimal(request.amountIn.toString())
            .div(new Decimal(10).pow(inputDecimals));
        if (amountInDecimal.lte(0)) return null;

        const coverageComplete = coverage.complete;
        const adjustedOut = coverageComplete
            ? quote.outAmount
            : applyMargin(quote.outAmount, DLMM_INCOMPLETE_QUOTE_MARGIN_BPS);
        if (adjustedOut.isZero()) return null;

        const amountOutDecimal = new Decimal(adjustedOut.toString())
            .div(new Decimal(10).pow(outputDecimals));
        if (amountOutDecimal.lte(0)) return null;
        const executionPrice = new BN(amountOutDecimal.div(amountInDecimal).mul(1e9).toFixed(0));

        const currentTimestamp = toNumber(clock?.unixTimestamp ?? 0, 0);
        const lastUpdateTimestamp = toNumber(lbPair?.vParameters?.lastUpdateTimestamp ?? 0, 0);
        const filterPeriodSec = toNumber(lbPair?.parameters?.filterPeriod ?? lbPair?.filterPeriod ?? 0, 0);
        const volatilePool = isPoolVolatile({
            lastUpdateTimestamp,
            currentTimestamp,
            filterPeriodSec,
        });
        const feeWithMargin = calculateFeeWithMargin({
            baseFee: quote.fee,
            variableFee: new BN(0),
            clockAgeSec,
            isVolatilePool: volatilePool,
        });

        return {
            expectedOut: adjustedOut,
            executionPrice,
            feeAmount: feeWithMargin,
            coverageComplete,
            binArraysUsed: coverage.binArraysUsed,
            binArraysTouched: coverage.binArraysTouched,
            binsCrossed: coverage.binsCrossed,
        };
    } catch {
        return null;
    }
}

export function createMeteoraDlmmQuoter(): LocalQuoter {
    return {
        name: 'MeteoraDlmmLocal',
        supports: (adapterName: string, poolType: string): boolean => {
            return adapterName === 'Meteora' && isDlmmPoolType(poolType);
        },
        quote: async (request: LocalQuoteRequest): Promise<LocalQuoteResult | null> => {
            const {
                pool,
                poolAccount,
                inputMint,
                outputMint,
                amountIn,
                getAccountSnapshot,
                accountMaxAgeMs,
            } = request;

            const poolKey = new PublicKey(pool.id);
            const poolSnapshot = poolAccount ?? getAccountSnapshot(pool.id, accountMaxAgeMs);
            const lbPair = decodeAccount<any>('lbPair', poolSnapshot);
            if (!lbPair) return null;
            const activeBinId = toNumber(lbPair?.activeId ?? lbPair?.activeId?.toNumber?.(), 0);

            const tokenXMint = new PublicKey(lbPair.tokenXMint);
            const tokenYMint = new PublicKey(lbPair.tokenYMint);
            const tokenXMintKey = tokenXMint.toBase58();
            const tokenYMintKey = tokenYMint.toBase58();

            if (inputMint === outputMint) return null;
            if (inputMint !== tokenXMintKey && inputMint !== tokenYMintKey) return null;
            if (outputMint !== tokenXMintKey && outputMint !== tokenYMintKey) return null;

            const swapForY = inputMint === tokenXMintKey;
            const cache = buildInitialCache({ request, lbPair, swapForY });
            if (cache.binArrays.size === 0) return null;

            const mintXSnapshot = getAccountSnapshot(tokenXMintKey, accountMaxAgeMs);
            const mintYSnapshot = getAccountSnapshot(tokenYMintKey, accountMaxAgeMs);
            const reserveXSnapshot = getAccountSnapshot(lbPair.reserveX.toBase58(), accountMaxAgeMs);
            const reserveYSnapshot = getAccountSnapshot(lbPair.reserveY.toBase58(), accountMaxAgeMs);
            const token2022Program = TOKEN_2022_PROGRAM_ID.toBase58();
            const hasToken2022 = mintXSnapshot?.owner === token2022Program || mintYSnapshot?.owner === token2022Program;

            const tokenX = buildTokenReserve({
                mint: tokenXMint,
                reserve: new PublicKey(lbPair.reserveX),
                mintSnapshot: mintXSnapshot,
                reserveSnapshot: reserveXSnapshot,
            });
            const tokenY = buildTokenReserve({
                mint: tokenYMint,
                reserve: new PublicKey(lbPair.reserveY),
                mintSnapshot: mintYSnapshot,
                reserveSnapshot: reserveYSnapshot,
            });
            if (!tokenX || !tokenY) return null;

            const result = await quoteWithCoverage({
                request: {
                    ...request,
                    amountIn,
                },
                lbPair,
                tokenX,
                tokenY,
                swapForY,
                cache,
            });
            if (!result) return null;

            if (!result.coverageComplete && shouldLogIncomplete(pool.id)) {
                console.warn(
                    `[MeteoraDlmmLocal] Incomplete coverage for ${pool.id}: ` +
                    `${result.binArraysUsed} binArrays (margin ${DLMM_INCOMPLETE_QUOTE_MARGIN_BPS} bps)`,
                );
            }

            return {
                ...result,
                hasToken2022,
                hasTransferHook: false,
                activeBinId,
            };
        },
    };
}
