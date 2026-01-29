import fs from 'fs';
import path from 'path';
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { PublicKey, Keypair, TransactionInstruction } from '@solana/web3.js';
// NATIVE_MINT removed - no wrap/unwrap needed, wallet already has WSOL
import { DexAdapter } from '../DexAdapter';
import { PoolInfo, SimulateSwapResult } from '../types';
import { RentAccountRecord, SwapBuildResult } from './types';
import { AtaMode, AtaPlan, getOrCreateAtaPlan } from './tokenAccounts';
import { RaydiumAdapter } from '../raydium/RaydiumAdapter';
import { OrcaAdapter } from '../orca/OrcaAdapter';
import { MeteoraAdapter } from '../meteora/MeteoraAdapter';
import { PhoenixAdapter } from '../phoenix/PhoenixAdapter';
import { OpenbookAdapter } from '../openbook/OpenbookAdapter';
import {
    ClmmInstrument,
    MAX_SQRT_PRICE_X64,
    MIN_SQRT_PRICE_X64,
    PoolUtils,
    makeAMMSwapInstruction,
    CurveCalculator,
    makeSwapCpmmBaseInInstruction,
    getPdaObservationId,
} from '@raydium-io/raydium-sdk-v2';
import { Percentage } from '@orca-so/common-sdk';
import { swapQuoteByInputToken, swapQuoteWithParams } from '@orca-so/whirlpools-sdk';
import { ORCA_WHIRLPOOL_PROGRAM_ID } from '../orca/constants';
import DLMM, {
    MEMO_PROGRAM_ID,
} from '@meteora-ag/dlmm';
import { Side as PhoenixSide } from '@ellipsis-labs/phoenix-sdk';
import { DexInstructions, OpenOrders } from '@project-serum/serum';
import { resolveClmmObservationId } from './raydiumClmm';

const openOrdersCache = new Map<string, PublicKey>();
const OPEN_ORDERS_REGISTRY_FILE = path.resolve(__dirname, '../../data/rent_accounts.json');
let openOrdersRegistryLoaded = false;
const MAX_U64 = new BN('18446744073709551615');
const OPENBOOK_SKIP_TTL_MS = Math.max(1, Number(process.env.OPENBOOK_SKIP_TTL_MINUTES) || 30) * 60 * 1000;
const OPENBOOK_SKIP_ERRORS = [
    'encoding overruns uint8array',
    'max quote quantity overflow',
    'order price lots overflow',
    'order size lots overflow',
    'order lots too small',
    'order size below market min',
    'openbook price unavailable',
    'invalid order price',
];

type OpenbookSkipEntry = {
    until: number;
    reason: string;
    count: number;
};

const openbookSkipCache = new Map<string, OpenbookSkipEntry>();

function loadOpenOrdersRegistryCache(): void {
    if (openOrdersRegistryLoaded) return;
    openOrdersRegistryLoaded = true;
    try {
        if (!fs.existsSync(OPEN_ORDERS_REGISTRY_FILE)) return;
        const raw = JSON.parse(fs.readFileSync(OPEN_ORDERS_REGISTRY_FILE, 'utf-8'));
        if (!Array.isArray(raw)) return;
        for (const entry of raw) {
            if (entry?.type !== 'openorders') continue;
            const market = typeof entry?.market === 'string' ? entry.market : null;
            const address = typeof entry?.address === 'string' ? entry.address : null;
            if (!market || !address) continue;
            if (!openOrdersCache.has(market)) {
                openOrdersCache.set(market, new PublicKey(address));
            }
        }
    } catch {
        // ignore registry errors
    }
}

function shouldAutoSkipOpenbook(reason: string): boolean {
    const normalized = reason.toLowerCase();
    return OPENBOOK_SKIP_ERRORS.some((pattern) => normalized.includes(pattern));
}

function shouldSkipOpenbookMarket(marketId: string): string | null {
    const entry = openbookSkipCache.get(marketId);
    if (!entry) return null;
    if (Date.now() >= entry.until) {
        openbookSkipCache.delete(marketId);
        return null;
    }
    return entry.reason;
}

function markOpenbookSkip(marketId: string, reason: string): void {
    const now = Date.now();
    const entry = openbookSkipCache.get(marketId);
    const until = now + OPENBOOK_SKIP_TTL_MS;
    const count = (entry?.count ?? 0) + 1;
    openbookSkipCache.set(marketId, { until, reason, count });
    if (!entry || entry.until < now || entry.reason !== reason) {
        console.warn(`[Openbook] Marked market ${marketId} as problematic for ${Math.round(OPENBOOK_SKIP_TTL_MS / 60000)}m: ${reason}`);
    }
}

function wrapOpenbookError(message: string, debug: Record<string, unknown>, cause?: unknown): Error {
    const error = new Error(message);
    (error as any).openbookDebug = debug;
    if (cause) {
        (error as any).cause = cause;
    }
    return error;
}

function throwOpenbookError(message: string, debug: Record<string, unknown>): never {
    throw wrapOpenbookError(message, debug);
}

function resolveOutputMint(pool: PoolInfo, inputMint: string): string {
    if (pool.tokenA.address === inputMint) return pool.tokenB.address;
    if (pool.tokenB.address === inputMint) return pool.tokenA.address;
    throw new Error(`Input mint ${inputMint} is not part of pool ${pool.id}`);
}

function toDecimalAmount(amount: BN, decimals: number): Decimal {
    return new Decimal(amount.toString()).div(new Decimal(10).pow(decimals));
}

function toBnAmount(amount: Decimal, decimals: number): BN {
    return new BN(amount.mul(new Decimal(10).pow(decimals)).toFixed(0));
}

function slippageFraction(slippageBps: number): number {
    return slippageBps / 10_000;
}

function buildAtaRecord(plan: AtaPlan, args: { owner: PublicKey; mint: PublicKey; note?: string }): RentAccountRecord {
    return {
        type: 'ata',
        address: plan.address,
        owner: args.owner,
        mint: args.mint,
        programId: plan.tokenProgramId,
        rentLamports: plan.rentLamports || undefined,
        note: args.note ?? (plan.isNew ? 'created' : 'existing'),
    };
}

function buildOpenOrdersRecord(args: {
    address: PublicKey;
    owner: PublicKey;
    market: PublicKey;
    programId: PublicKey;
    note?: string;
}): RentAccountRecord {
    return {
        type: 'openorders',
        address: args.address,
        owner: args.owner,
        market: args.market,
        programId: args.programId,
        note: args.note ?? 'created',
    };
}

async function buildRaydiumSwap(args: {
    adapter: RaydiumAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    accountMode?: AtaMode;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter, pool, inputMint, amountIn, slippageBps, owner, preCalculatedResult } = args;
    const accountMode = args.accountMode ?? 'create';
    const raydium = await adapter.getRaydiumClient();
    const slippage = slippageFraction(slippageBps);

    // Route CPMM pools to dedicated builder
    if (pool.type === 'Cpmm') {
        return buildCpmmSwap(args);
    }

    if (pool.type === 'Concentrated') {
        // CRITICAL: Reuse context from scanner to avoid stale prices
        // If context exists and valid, use it; otherwise fetch fresh data from RPC
        const hasValidContext = args.context && args.context.poolInfo && args.context.tickData;
        const { poolInfo, poolKeys, computePoolInfo, tickData } = hasValidContext
            ? args.context
            : await raydium.clmm.getPoolInfoFromRpc(pool.id);

        // Validate poolInfo was fetched successfully
        if (!poolInfo) {
            throw new Error(`Failed to fetch pool info for ${pool.id}`);
        }

        const epochInfo = args.context?.epochInfo ?? await raydium.connection.getEpochInfo();
        const tickArrayCache = tickData?.[pool.id] ?? tickData?.[poolInfo.id];
        if (!tickArrayCache) {
            throw new Error(`Missing tick arrays for ${pool.id}`);
        }

        // CRITICAL: For Raydium CLMM, we MUST call computeAmountOut to get remainingAccounts (tick arrays)
        // Even with preCalculatedResult, we need the tick array accounts for the transaction
        const quote = PoolUtils.computeAmountOut({
            poolInfo: computePoolInfo,
            tickArrayCache,
            baseMint: new PublicKey(inputMint),
            epochInfo,
            amountIn,
            slippage,
            catchLiquidityInsufficient: true,
        });

        // If we have pre-calculated result, override the amounts but keep remainingAccounts
        if (preCalculatedResult) {
            const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
            const minAmountOut = new BN(new Decimal(preCalculatedResult.expectedOut.toString()).mul(slippageMultiplier).floor().toString());
            quote.amountOut.amount = preCalculatedResult.expectedOut;
            quote.minAmountOut.amount = minAmountOut;
        }

        const mintA = new PublicKey(poolInfo.mintA.address);
        const mintB = new PublicKey(poolInfo.mintB.address);
        const [ataA, ataB] = await Promise.all([
            getOrCreateAtaPlan({ connection: raydium.connection, owner: owner.publicKey, payer: owner.publicKey, mint: mintA, mode: accountMode }),
            getOrCreateAtaPlan({ connection: raydium.connection, owner: owner.publicKey, payer: owner.publicKey, mint: mintB, mode: accountMode }),
        ]);

        const isBaseIn = poolInfo.mintA.address === inputMint;
        const sqrtPriceLimitX64 = isBaseIn
            ? MIN_SQRT_PRICE_X64.add(new BN(1))
            : MAX_SQRT_PRICE_X64.sub(new BN(1));

        const observationId = resolveClmmObservationId(poolKeys, poolInfo);
        const swapIx = ClmmInstrument.makeSwapBaseInInstructions({
            poolInfo,
            poolKeys,
            observationId,
            ownerInfo: {
                wallet: owner.publicKey,
                tokenAccountA: ataA.address,
                tokenAccountB: ataB.address,
            },
            inputMint: new PublicKey(inputMint),
            amountIn,
            amountOutMin: quote.minAmountOut.amount,
            sqrtPriceLimitX64,
            remainingAccounts: quote.remainingAccounts,
        });

        const rentAccounts: RentAccountRecord[] = [
            buildAtaRecord(ataA, { owner: owner.publicKey, mint: mintA }),
            buildAtaRecord(ataB, { owner: owner.publicKey, mint: mintB }),
        ];

        return {
            dex: adapter.name,
            poolId: pool.id,
            inputMint: new PublicKey(inputMint),
            outputMint: new PublicKey(resolveOutputMint(pool, inputMint)),
            amountIn,
            expectedOut: quote.amountOut.amount,
            minOut: quote.minAmountOut.amount,
            preInstructions: [...ataA.instructions, ...ataB.instructions],
            instructions: swapIx.instructions,
            postInstructions: [],
            signers: swapIx.signers,
            lookupTableAddresses: swapIx.lookupTableAddress.map((address) => new PublicKey(address)),
            rentAccounts,
        };
    }

    // CRITICAL: Reuse context from scanner to avoid stale prices
    // If context exists, use it; otherwise fetch fresh data from RPC
    const { poolInfo, poolKeys } = args.context
        ? args.context
        : await raydium.liquidity.getPoolInfoFromRpc({ poolId: pool.id });
    const mintIn = inputMint;
    const mintOut = resolveOutputMint(pool, inputMint);

    // Compute quote - needed for accurate amountOut calculation
    const quote = raydium.liquidity.computeAmountOut({
        poolInfo,
        amountIn,
        mintIn,
        mintOut,
        slippage,
    });

    // If we have pre-calculated result, override the amounts
    if (preCalculatedResult) {
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        const minAmountOut = new BN(new Decimal(preCalculatedResult.expectedOut.toString()).mul(slippageMultiplier).floor().toString());
        quote.amountOut = preCalculatedResult.expectedOut;
        quote.minAmountOut = minAmountOut;
    }

    const [ataIn, ataOut] = await Promise.all([
        getOrCreateAtaPlan({ connection: raydium.connection, owner: owner.publicKey, payer: owner.publicKey, mint: new PublicKey(mintIn), mode: accountMode }),
        getOrCreateAtaPlan({ connection: raydium.connection, owner: owner.publicKey, payer: owner.publicKey, mint: new PublicKey(mintOut), mode: accountMode }),
    ]);

    const swapIx = makeAMMSwapInstruction({
        poolKeys,
        version: poolInfo.version ?? 4,
        userKeys: {
            tokenAccountIn: ataIn.address,
            tokenAccountOut: ataOut.address,
            owner: owner.publicKey,
        },
        amountIn,
        amountOut: quote.minAmountOut,
        fixedSide: 'in',
    });

    const rentAccounts: RentAccountRecord[] = [
        buildAtaRecord(ataIn, { owner: owner.publicKey, mint: new PublicKey(mintIn) }),
        buildAtaRecord(ataOut, { owner: owner.publicKey, mint: new PublicKey(mintOut) }),
    ];

    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint: new PublicKey(inputMint),
        outputMint: new PublicKey(mintOut),
        amountIn,
        expectedOut: quote.amountOut,
        minOut: quote.minAmountOut,
        preInstructions: [...ataIn.instructions, ...ataOut.instructions],
        instructions: [swapIx],
        postInstructions: [],
        signers: [],
        lookupTableAddresses: [],
        rentAccounts,
    };
}

async function buildCpmmSwap(args: {
    adapter: RaydiumAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    accountMode?: AtaMode;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter, pool, inputMint, amountIn, slippageBps, owner, preCalculatedResult } = args;
    const accountMode = args.accountMode ?? 'create';
    const raydium = await adapter.getRaydiumClient();
    const slippage = slippageFraction(slippageBps);

    // Get pool info from context or fetch fresh
    const { poolInfo, poolKeys, rpcData } = args.context
        ? args.context
        : await raydium.cpmm.getPoolInfoFromRpc(pool.id);

    const mintIn = inputMint;
    const mintOut = resolveOutputMint(pool, inputMint);
    const isBaseIn = inputMint === poolInfo.mintA.address;

    // Compute swap output using CurveCalculator
    let expectedOut: BN;
    let minOut: BN;
    let tradeFee: BN;

    if (preCalculatedResult) {
        expectedOut = preCalculatedResult.expectedOut;
        tradeFee = preCalculatedResult.feeAmount;
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        minOut = new BN(new Decimal(expectedOut.toString()).mul(slippageMultiplier).floor().toString());
    } else {
        const swapResult = CurveCalculator.swap(
            amountIn,
            isBaseIn ? rpcData.baseReserve : rpcData.quoteReserve,
            isBaseIn ? rpcData.quoteReserve : rpcData.baseReserve,
            rpcData.configInfo.tradeFeeRate,
        );
        expectedOut = swapResult.destinationAmountSwapped;
        tradeFee = swapResult.tradeFee;
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        minOut = new BN(new Decimal(expectedOut.toString()).mul(slippageMultiplier).floor().toString());
    }

    // Get/create ATAs for both tokens
    const mintA = new PublicKey(poolInfo.mintA.address);
    const mintB = new PublicKey(poolInfo.mintB.address);
    const [ataA, ataB] = await Promise.all([
        getOrCreateAtaPlan({
            connection: raydium.connection,
            owner: owner.publicKey,
            payer: owner.publicKey,
            mint: mintA,
            mode: accountMode,
            tokenProgramId: new PublicKey(poolInfo.mintA.programId),
        }),
        getOrCreateAtaPlan({
            connection: raydium.connection,
            owner: owner.publicKey,
            payer: owner.publicKey,
            mint: mintB,
            mode: accountMode,
            tokenProgramId: new PublicKey(poolInfo.mintB.programId),
        }),
    ]);

    // Build swap instruction
    const programId = new PublicKey(poolInfo.programId);
    const swapIx = makeSwapCpmmBaseInInstruction(
        programId,
        owner.publicKey,
        new PublicKey(poolKeys.authority),
        new PublicKey(poolKeys.config.id),
        new PublicKey(poolInfo.id),
        isBaseIn ? ataA.address : ataB.address,  // userInputAccount
        isBaseIn ? ataB.address : ataA.address,  // userOutputAccount
        new PublicKey(poolKeys.vault[isBaseIn ? 'A' : 'B']),  // inputVault
        new PublicKey(poolKeys.vault[isBaseIn ? 'B' : 'A']),  // outputVault
        new PublicKey(poolInfo.mintA.programId),  // inputTokenProgram
        new PublicKey(poolInfo.mintB.programId),  // outputTokenProgram
        isBaseIn ? mintA : mintB,  // inputMint
        isBaseIn ? mintB : mintA,  // outputMint
        getPdaObservationId(programId, new PublicKey(poolInfo.id)).publicKey,
        amountIn,
        minOut,
    );

    const rentAccounts: RentAccountRecord[] = [
        buildAtaRecord(ataA, { owner: owner.publicKey, mint: mintA }),
        buildAtaRecord(ataB, { owner: owner.publicKey, mint: mintB }),
    ];

    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint: new PublicKey(inputMint),
        outputMint: new PublicKey(mintOut),
        amountIn,
        expectedOut,
        minOut,
        preInstructions: [...ataA.instructions, ...ataB.instructions],
        instructions: [swapIx],
        postInstructions: [],
        signers: [],
        lookupTableAddresses: [],
        rentAccounts,
    };
}

async function buildOrcaSwap(args: {
    adapter: OrcaAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter, pool, inputMint, amountIn, slippageBps, owner, preCalculatedResult } = args;
    let whirlpool = args.context?.whirlpool;
    let slippageTolerance = args.context?.slippageTolerance;
    const params = args.context?.params;
    const client = await adapter.getClient();
    if (!whirlpool) {
        whirlpool = await client.getPool(new PublicKey(pool.id), { maxAge: 0 });
        if (!whirlpool) {
            throw new Error(`Orca pool not found: ${pool.id}`);
        }
    }
    if (!slippageTolerance) {
        slippageTolerance = Percentage.fromFraction(slippageBps, 10_000);
    }

    // CRITICAL: For Orca, we MUST call swapQuote to get correct tick indices and sqrt price
    // Check if params has all required fields (including tickArrays)
    const hasValidParams = params && params.tickArrays && params.tickArrays.length > 0;

    if (params && !hasValidParams) {
        console.warn(`⚠️ [Orca] Context params missing tickArrays, falling back to fresh quote for pool ${pool.id}`);
    }

    const swapQuote = hasValidParams
        ? swapQuoteWithParams({ ...params, tokenAmount: amountIn }, slippageTolerance)
        : await swapQuoteByInputToken(
            whirlpool,
            new PublicKey(inputMint),
            amountIn,
            slippageTolerance,
            ORCA_WHIRLPOOL_PROGRAM_ID,
            client.getFetcher()
        );

    // If we have pre-calculated result, override the amounts but keep tick/price data
    if (preCalculatedResult) {
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        const minAmountOut = new BN(new Decimal(preCalculatedResult.expectedOut.toString()).mul(slippageMultiplier).floor().toString());
        swapQuote.estimatedAmountOut = preCalculatedResult.expectedOut;
        swapQuote.otherAmountThreshold = minAmountOut;
        swapQuote.estimatedFeeAmount = preCalculatedResult.feeAmount;
    }

    const builder = await whirlpool.swap(swapQuote, owner.publicKey);
    const compressed = builder.compressIx(false);

    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint: new PublicKey(inputMint),
        outputMint: new PublicKey(resolveOutputMint(pool, inputMint)),
        amountIn,
        expectedOut: swapQuote.estimatedAmountOut,
        minOut: swapQuote.otherAmountThreshold,
        preInstructions: [],
        instructions: compressed.instructions,
        postInstructions: compressed.cleanupInstructions,
        signers: compressed.signers,
        lookupTableAddresses: [],
        rentAccounts: [],
    };
}

async function buildMeteoraSwap(args: {
    adapter: MeteoraAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    accountMode?: AtaMode;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter, pool, inputMint, amountIn, slippageBps, owner, preCalculatedResult } = args;
    const accountMode = args.accountMode ?? 'create';
    const connection = await adapter.getConnection();
    const dlmm = args.context?.dlmm ?? await DLMM.create(connection, new PublicKey(pool.id));
    if (!args.context?.dlmm) {
        await dlmm.refetchStates();
    }

    const swapForY = args.context?.swapForY ?? (dlmm.tokenX.mint.address.toString() === inputMint);
    const binArrayAccounts = args.context?.binArrays ?? await dlmm.getBinArrayForSwap(swapForY, 8);
    const slippage = args.context?.slippage ?? new BN(slippageBps);

    // CRITICAL: For Meteora, we MUST call swapQuote to get correct binArraysPubkey
    const quote = dlmm.swapQuote(amountIn, swapForY, slippage, binArrayAccounts);

    // If we have pre-calculated result, override the amounts but keep binArraysPubkey
    if (preCalculatedResult) {
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        const minAmountOut = new BN(new Decimal(preCalculatedResult.expectedOut.toString()).mul(slippageMultiplier).floor().toString());
        quote.outAmount = preCalculatedResult.expectedOut;
        quote.minOutAmount = minAmountOut;
        quote.fee = preCalculatedResult.feeAmount;
    }

    const inToken = swapForY ? dlmm.tokenX.publicKey : dlmm.tokenY.publicKey;
    const outToken = swapForY ? dlmm.tokenY.publicKey : dlmm.tokenX.publicKey;
    const [inTokenProgram, outTokenProgram] = inToken.equals(dlmm.lbPair.tokenXMint)
        ? [dlmm.tokenX.owner, dlmm.tokenY.owner]
        : [dlmm.tokenY.owner, dlmm.tokenX.owner];
    const [inAtaPlan, outAtaPlan] = await Promise.all([
        getOrCreateAtaPlan({
            connection,
            owner: owner.publicKey,
            payer: owner.publicKey,
            mint: inToken,
            mode: accountMode,
            tokenProgramId: inTokenProgram,
        }),
        getOrCreateAtaPlan({
            connection,
            owner: owner.publicKey,
            payer: owner.publicKey,
            mint: outToken,
            mode: accountMode,
            tokenProgramId: outTokenProgram,
        }),
    ]);
    const userTokenIn = inAtaPlan.address;
    const userTokenOut = outAtaPlan.address;

    const preInstructions: TransactionInstruction[] = [];
    const postInstructions: TransactionInstruction[] = [];
    preInstructions.push(...inAtaPlan.instructions, ...outAtaPlan.instructions);

    const transferHookData = (dlmm as any).getPotentialToken2022IxDataAndAccounts
        ? (dlmm as any).getPotentialToken2022IxDataAndAccounts(0)
        : { slices: [], accounts: [] };
    const slices = transferHookData?.slices ?? [];
    const transferHookAccounts = (transferHookData?.accounts ?? []) as TransactionInstruction['keys'];

    const binArrayMetas = quote.binArraysPubkey.map((pubkey: PublicKey) => ({
        isSigner: false,
        isWritable: true,
        pubkey,
    }));

    const swapIx = await dlmm.program.methods.swap2(amountIn, quote.minOutAmount, { slices }).accounts({
        lbPair: dlmm.pubkey,
        reserveX: dlmm.lbPair.reserveX,
        reserveY: dlmm.lbPair.reserveY,
        tokenXMint: dlmm.lbPair.tokenXMint,
        tokenYMint: dlmm.lbPair.tokenYMint,
        tokenXProgram: dlmm.tokenX.owner,
        tokenYProgram: dlmm.tokenY.owner,
        user: owner.publicKey,
        userTokenIn,
        userTokenOut,
        binArrayBitmapExtension: dlmm.binArrayBitmapExtension ? dlmm.binArrayBitmapExtension.publicKey : null,
        oracle: dlmm.lbPair.oracle,
        hostFeeIn: null,
        memoProgram: MEMO_PROGRAM_ID,
    }).remainingAccounts(transferHookAccounts).remainingAccounts(binArrayMetas).instruction();

    const rentAccounts: RentAccountRecord[] = [
        buildAtaRecord(inAtaPlan, { owner: owner.publicKey, mint: inToken }),
        buildAtaRecord(outAtaPlan, { owner: owner.publicKey, mint: outToken }),
    ];

    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint: new PublicKey(inputMint),
        outputMint: new PublicKey(resolveOutputMint(pool, inputMint)),
        amountIn,
        expectedOut: quote.outAmount,
        minOut: quote.minOutAmount,
        preInstructions,
        instructions: [swapIx],
        postInstructions,
        signers: [],
        lookupTableAddresses: [],
        rentAccounts,
    };
}

async function buildPhoenixSwap(args: {
    adapter: PhoenixAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    accountMode?: AtaMode;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter, pool, inputMint, amountIn, slippageBps, owner, preCalculatedResult } = args;
    const accountMode = args.accountMode ?? 'create';
    const connection = adapter.getConnection();
    const marketState = args.context?.marketState ?? await adapter.getMarketState(pool.id);

    const isBaseIn = inputMint === pool.tokenA.address;
    const side = isBaseIn ? PhoenixSide.Ask : PhoenixSide.Bid;
    const inputDecimals = isBaseIn ? pool.tokenA.decimals : pool.tokenB.decimals;
    const outputDecimals = isBaseIn ? pool.tokenB.decimals : pool.tokenA.decimals;

    const inputUi = toDecimalAmount(amountIn, inputDecimals);
    const inputUiNumber = Number(inputUi.toString());

    // Use pre-calculated result if available, otherwise compute
    let expectedOut: BN;
    let minOut: BN;
    if (preCalculatedResult) {
        expectedOut = preCalculatedResult.expectedOut;
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        minOut = new BN(new Decimal(expectedOut.toString()).mul(slippageMultiplier).floor().toString());
    } else {
        const expectedOutUi = marketState.getExpectedOutAmount({
            side,
            inAmount: inputUiNumber,
            slot: 0,
            unixTimestamp: 0,
        });

        expectedOut = toBnAmount(new Decimal(expectedOutUi), outputDecimals);
        minOut = toBnAmount(
            new Decimal(expectedOutUi).mul(new Decimal(1).minus(slippageFraction(slippageBps))),
            outputDecimals
        );
    }

    const baseMint = new PublicKey(pool.tokenA.address);
    const quoteMint = new PublicKey(pool.tokenB.address);
    const [baseAta, quoteAta] = await Promise.all([
        getOrCreateAtaPlan({ connection, owner: owner.publicKey, payer: owner.publicKey, mint: baseMint, mode: accountMode }),
        getOrCreateAtaPlan({ connection, owner: owner.publicKey, payer: owner.publicKey, mint: quoteMint, mode: accountMode }),
    ]);

    const orderPacket = marketState.getSwapOrderPacket({
        side,
        inAmount: inputUiNumber,
        slippage: slippageFraction(slippageBps),
    });
    const swapIx = marketState.createSwapInstruction(orderPacket, owner.publicKey);

    const rentAccounts: RentAccountRecord[] = [
        buildAtaRecord(baseAta, { owner: owner.publicKey, mint: baseMint }),
        buildAtaRecord(quoteAta, { owner: owner.publicKey, mint: quoteMint }),
    ];

    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint: new PublicKey(inputMint),
        outputMint: new PublicKey(resolveOutputMint(pool, inputMint)),
        amountIn,
        expectedOut,
        minOut,
        preInstructions: [...baseAta.instructions, ...quoteAta.instructions],
        instructions: [swapIx],
        postInstructions: [],
        signers: [],
        lookupTableAddresses: [],
        rentAccounts,
    };
}

async function buildOpenbookSwap(args: {
    adapter: OpenbookAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    accountMode?: AtaMode;
    openOrdersMode?: AtaMode;
    quiet?: boolean;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter, pool, inputMint, amountIn, slippageBps, owner } = args;
    const accountMode = args.accountMode ?? 'create';
    const openOrdersMode = args.openOrdersMode ?? accountMode;
    const connection = adapter.getConnection();
    const programId = pool.programId || process.env.OPENBOOK_PROGRAM_ID;
    const debug: Record<string, unknown> = {
        marketId: pool.id,
        programId: programId ?? null,
        side: null,
        inputMint,
        amountIn: amountIn.toString(),
        slippageBps,
        baseMint: pool.tokenA.address,
        quoteMint: pool.tokenB.address,
        baseDecimals: pool.tokenA.decimals,
        quoteDecimals: pool.tokenB.decimals,
    };

    if (!programId) {
        throwOpenbookError('Openbook program id is missing', debug);
    }

    const market = args.context?.market ?? await adapter.getMarket(pool.id, programId);
    const context = args.context ?? await adapter.prepareSwapContext({
        poolId: pool.id,
        inputMint,
        amountIn,
        typePool: pool.type,
    });

    const marketBaseMint = market.baseMintAddress.toBase58();
    const marketQuoteMint = market.quoteMintAddress.toBase58();
    debug.marketBaseMint = marketBaseMint;
    debug.marketQuoteMint = marketQuoteMint;

    const poolTokenA = pool.tokenA.address;
    const poolTokenB = pool.tokenB.address;
    debug.poolTokenA = poolTokenA;
    debug.poolTokenB = poolTokenB;

    const poolMatchesMarket =
        (poolTokenA === marketBaseMint && poolTokenB === marketQuoteMint) ||
        (poolTokenB === marketBaseMint && poolTokenA === marketQuoteMint);
    debug.poolMatchesMarket = poolMatchesMarket;
    if (!poolMatchesMarket) {
        throwOpenbookError('Openbook pool tokens do not match market mints', debug);
    }

    const baseToken = poolTokenA === marketBaseMint ? pool.tokenA : pool.tokenB;
    const quoteToken = poolTokenA === marketBaseMint ? pool.tokenB : pool.tokenA;
    debug.baseMint = baseToken.address;
    debug.quoteMint = quoteToken.address;
    debug.baseDecimals = baseToken.decimals;
    debug.quoteDecimals = quoteToken.decimals;
    const isBaseIn = inputMint === marketBaseMint;
    const side: 'buy' | 'sell' = isBaseIn ? 'sell' : 'buy';
    debug.side = side;
    const minOrderSize = market.minOrderSize;
    debug.minOrderSize = minOrderSize;
    const bestBid = context?.bid ?? null;
    const bestAsk = context?.ask ?? null;
    debug.bestBid = bestBid;
    debug.bestAsk = bestAsk;
    const basePrice = side === 'buy' ? bestAsk ?? pool.price : bestBid ?? pool.price;
    if (!basePrice || basePrice <= 0) {
        throwOpenbookError(`Openbook price unavailable for ${pool.id}`, debug);
    }
    debug.basePrice = basePrice;

    const slippage = slippageFraction(slippageBps);
    const priceForOrder = side === 'buy' ? basePrice * (1 + slippage) : basePrice * (1 - slippage);
    if (!priceForOrder || priceForOrder <= 0) {
        throwOpenbookError(`Invalid order price for ${pool.id}`, debug);
    }
    debug.priceForOrder = priceForOrder;

    const inputDecimals = isBaseIn ? baseToken.decimals : quoteToken.decimals;
    const outputDecimals = isBaseIn ? quoteToken.decimals : baseToken.decimals;
    debug.inputDecimals = inputDecimals;
    debug.outputDecimals = outputDecimals;

    // Use pre-calculated result if available, otherwise compute
    let expectedOut: BN;
    let minOut: BN;
    let expectedOutUi: Decimal;

    if (args.preCalculatedResult) {
        expectedOut = args.preCalculatedResult.expectedOut;
        const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
        minOut = new BN(new Decimal(expectedOut.toString()).mul(slippageMultiplier).floor().toString());
        expectedOutUi = toDecimalAmount(expectedOut, outputDecimals);
    } else {
        const inputUi = toDecimalAmount(amountIn, inputDecimals);
        const expectedOutUiRaw = side === 'buy'
            ? inputUi.div(basePrice)
            : inputUi.mul(basePrice);
        const feeMultiplier = new Decimal(1).minus(pool.feeRate ?? 0);
        expectedOutUi = expectedOutUiRaw.mul(feeMultiplier);
        const minOutUi = expectedOutUi.mul(new Decimal(1).minus(slippage));
        debug.inputUi = inputUi.toString();
        debug.expectedOutUi = expectedOutUi.toString();
        debug.minOutUi = minOutUi.toString();
        debug.feeRate = pool.feeRate ?? null;

        expectedOut = toBnAmount(expectedOutUi, outputDecimals);
        minOut = toBnAmount(minOutUi, outputDecimals);
    }

    const inputUi = toDecimalAmount(amountIn, inputDecimals);
    const minOrderSizeDecimal = new Decimal(minOrderSize);
    const feeMultiplier = new Decimal(1).minus(pool.feeRate ?? 0);
    const requiredInputUi = side === 'buy'
        ? minOrderSizeDecimal.div(feeMultiplier).mul(priceForOrder)
        : minOrderSizeDecimal;
    debug.requiredInputUi = requiredInputUi.toString();

    const orderSizeUi = side === 'buy'
        ? inputUi.div(priceForOrder).mul(feeMultiplier)
        : inputUi;
    debug.orderSizeUi = orderSizeUi.toString();
    const orderSizeNumber = orderSizeUi.toNumber();
    debug.orderSizeNumber = orderSizeNumber;
    if (orderSizeUi.lt(minOrderSizeDecimal)) {
        throwOpenbookError('Order size below market min', debug);
    }
    if (!Number.isFinite(orderSizeNumber) || orderSizeNumber <= 0) {
        throwOpenbookError('Order size too small', debug);
    }

    const orderPriceLots = market.priceNumberToLots(priceForOrder);
    const orderSizeLots = market.baseSizeNumberToLots(orderSizeNumber);
    debug.orderPriceLots = orderPriceLots.toString();
    debug.orderSizeLots = orderSizeLots.toString();
    if (orderPriceLots.gt(MAX_U64)) {
        throwOpenbookError('Order price lots overflow u64', debug);
    }
    if (orderSizeLots.gt(MAX_U64)) {
        throwOpenbookError('Order size lots overflow u64', debug);
    }
    const maxQuoteQuantity = market.decoded.quoteLotSize.mul(orderSizeLots.mul(orderPriceLots));
    debug.maxQuoteQuantity = maxQuoteQuantity.toString();
    if (maxQuoteQuantity.gt(MAX_U64)) {
        throwOpenbookError('Max quote quantity overflow u64', debug);
    }
    if (orderPriceLots.isZero() || orderSizeLots.isZero()) {
        throwOpenbookError('Order lots too small', debug);
    }

    const baseMint = new PublicKey(marketBaseMint);
    const quoteMint = new PublicKey(marketQuoteMint);
    const [baseAta, quoteAta] = await Promise.all([
        getOrCreateAtaPlan({ connection, owner: owner.publicKey, payer: owner.publicKey, mint: baseMint, mode: accountMode }),
        getOrCreateAtaPlan({ connection, owner: owner.publicKey, payer: owner.publicKey, mint: quoteMint, mode: accountMode }),
    ]);
    debug.baseAta = baseAta.address.toBase58();
    debug.quoteAta = quoteAta.address.toBase58();

    if (openOrdersMode !== 'create') {
        loadOpenOrdersRegistryCache();
    }

    let openOrders = openOrdersCache.get(pool.id);
    if (openOrders && openOrdersMode !== 'assume') {
        try {
            const loaded = await OpenOrders.load(connection, openOrders, market.programId);
            const ooOwner = (loaded as any).owner as PublicKey | undefined;
            const ooMarket = (loaded as any).market as PublicKey | undefined;
            if ((ooOwner && !ooOwner.equals(owner.publicKey)) || (ooMarket && !ooMarket.equals(market.address))) {
                throw new Error('OpenOrders owner/market mismatch');
            }
        } catch {
            openOrdersCache.delete(pool.id);
            openOrders = undefined;
        }
    }
    const signers: Keypair[] = [];
    const preInstructions = [...baseAta.instructions, ...quoteAta.instructions];
    const rentAccounts: RentAccountRecord[] = [
        buildAtaRecord(baseAta, { owner: owner.publicKey, mint: baseMint }),
        buildAtaRecord(quoteAta, { owner: owner.publicKey, mint: quoteMint }),
    ];

    if (!openOrders) {
        if (openOrdersMode === 'assume') {
            throwOpenbookError('Openbook open orders missing (assume mode)', debug);
        }

        try {
            const existing = await market.findOpenOrdersAccountsForOwner(connection, owner.publicKey);
                if (existing.length) {
                openOrders = existing[0].address;
                rentAccounts.push(buildOpenOrdersRecord({
                    address: openOrders!,
                    owner: owner.publicKey,
                    market: market.address,
                    programId: market.programId,
                    note: 'existing',
                }));
            } else if (openOrdersMode === 'create') {
                const openOrdersAccount = Keypair.generate();
                const createOpenOrdersIx = await OpenOrders.makeCreateAccountTransaction(
                    connection,
                    market.address,
                    owner.publicKey,
                    openOrdersAccount.publicKey,
                    market.programId
                );
                preInstructions.push(createOpenOrdersIx);
                signers.push(openOrdersAccount);
                openOrders = openOrdersAccount.publicKey;
                rentAccounts.push(buildOpenOrdersRecord({
                    address: openOrdersAccount.publicKey,
                    owner: owner.publicKey,
                    market: market.address,
                    programId: market.programId,
                    note: 'created',
                }));
            } else {
                throwOpenbookError('Openbook open orders missing (require mode)', debug);
            }
        } catch (error: any) {
            throw wrapOpenbookError(`Openbook open orders setup failed: ${error.message}`, debug, error);
        }
        openOrdersCache.set(pool.id, openOrders!);
    } else if (openOrdersMode === 'assume') {
        rentAccounts.push(buildOpenOrdersRecord({
            address: openOrders!,
            owner: owner.publicKey,
            market: market.address,
            programId: market.programId,
            note: 'assumed',
        }));
    }
    if (!openOrders) {
        throwOpenbookError('Openbook open orders missing after setup', debug);
    }
    debug.openOrders = openOrders.toBase58();

    let placeOrderIx;
    try {
        placeOrderIx = market.makePlaceOrderInstruction(connection, {
            owner: owner.publicKey,
            payer: side === 'buy' ? quoteAta.address : baseAta.address,
            side,
            price: priceForOrder,
            size: orderSizeNumber,
            orderType: 'ioc',
            openOrdersAddressKey: openOrders,
        });
    } catch (error: any) {
        throw wrapOpenbookError(`Openbook place order build failed: ${error.message}`, debug, error);
    }

    const decoded = market.decoded;
    let vaultSigner: PublicKey;
    try {
        vaultSigner = await PublicKey.createProgramAddress(
            [market.address.toBuffer(), decoded.vaultSignerNonce.toArrayLike(Buffer, 'le', 8)],
            market.programId
        );
    } catch (error: any) {
        throw wrapOpenbookError(`Openbook vault signer derivation failed: ${error.message}`, debug, error);
    }

    let settleIx;
    try {
        settleIx = DexInstructions.settleFunds({
            market: market.address,
            openOrders,
            owner: owner.publicKey,
            baseVault: decoded.baseVault,
            quoteVault: decoded.quoteVault,
            baseWallet: baseAta.address,
            quoteWallet: quoteAta.address,
            vaultSigner,
            programId: market.programId,
            referrerQuoteWallet: null,
        });
    } catch (error: any) {
        throw wrapOpenbookError(`Openbook settle funds build failed: ${error.message}`, debug, error);
    }

    return {
        dex: adapter.name,
        poolId: pool.id,
        inputMint: new PublicKey(inputMint),
        outputMint: new PublicKey(resolveOutputMint(pool, inputMint)),
        amountIn,
        expectedOut,
        minOut,
        preInstructions,
        instructions: [placeOrderIx, settleIx],
        postInstructions: [],
        signers,
        lookupTableAddresses: [],
        rentAccounts,
    };
}

export async function buildSwapForAdapter(args: {
    adapter: DexAdapter;
    pool: PoolInfo;
    inputMint: string;
    amountIn: BN;
    slippageBps: number;
    owner: Keypair;
    context?: any;
    accountMode?: AtaMode;
    openOrdersMode?: AtaMode;
    quiet?: boolean;
    preCalculatedResult?: SimulateSwapResult;
}): Promise<SwapBuildResult> {
    const { adapter } = args;
    if (adapter instanceof RaydiumAdapter) {
        return await buildRaydiumSwap({ ...args, adapter });
    }
    if (adapter instanceof OrcaAdapter) {
        return await buildOrcaSwap({ ...args, adapter });
    }
    if (adapter instanceof MeteoraAdapter) {
        return await buildMeteoraSwap({ ...args, adapter });
    }
    if (adapter instanceof PhoenixAdapter) {
        return await buildPhoenixSwap({ ...args, adapter });
    }
    if (adapter instanceof OpenbookAdapter) {
        const skipReason = shouldSkipOpenbookMarket(args.pool.id);
        if (skipReason) {
            const error = new Error(`Openbook market temporarily skipped: ${skipReason}`);
            (error as any).openbookDebug = { marketId: args.pool.id, skipReason };
            throw error;
        }
        try {
            return await buildOpenbookSwap({ ...args, adapter });
        } catch (error: any) {
            const message = error?.message || 'unknown error';
            if (!args.quiet) {
                console.warn(`[Openbook] Swap build failed for ${args.pool.id}: ${message}`);
                if (error?.openbookDebug) {
                    console.warn('[Openbook] Debug context:', error.openbookDebug);
                }
            }
            if (shouldAutoSkipOpenbook(message)) {
                markOpenbookSkip(args.pool.id, message);
            }
            throw error;
        }
    }
    throw new Error(`No swap builder available for ${adapter.name}`);
}
