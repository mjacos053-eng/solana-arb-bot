import BN from 'bn.js';
import Decimal from 'decimal.js';
import { AccountMeta, Connection, PublicKey, TransactionInstruction } from '@solana/web3.js';
import { getAccount, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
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
import {
    SwapUtils,
    TokenExtensionUtil,
    swapQuoteByInputToken,
} from '@orca-so/whirlpools-sdk';
import { swapIx as orcaSwapIx } from '@orca-so/whirlpools-sdk/dist/instructions/swap-ix';
import { swapV2Ix as orcaSwapV2Ix } from '@orca-so/whirlpools-sdk/dist/instructions/v2/swap-ix';
import DLMM, { MEMO_PROGRAM_ID } from '@meteora-ag/dlmm';
import { DexAdapter } from '../DexAdapter';
import { PoolInfo } from '../types';
import { RaydiumAdapter } from '../raydium/RaydiumAdapter';
import { OrcaAdapter } from '../orca/OrcaAdapter';
import { MeteoraAdapter } from '../meteora/MeteoraAdapter';
import { getTokenProgramId } from './tokenAccounts';
import {
    DexType,
    MeteoraAccountsType,
    MeteoraRemainingAccountsSlice,
    RouterHop,
} from './arbRouter';
import { ORCA_WHIRLPOOL_PROGRAM_ID } from '../orca/constants';
import { parseBoolEnv } from '../utils/env';
import { resolveClmmObservationId } from './raydiumClmm';

export type RouterHopPlan = {
    hop: RouterHop;
    accounts: AccountMeta[];
    inputMint: PublicKey;
    outputMint: PublicKey;
    expectedOut: BN;
    minOut: BN;
    dex: string;
    poolId: string;
};

type HopBuildArgs = {
    adapter: DexAdapter;
    pool: PoolInfo;
    context?: any;
    inputMint: string;
    amountIn: BN;
    hopAmountIn?: BN;
    slippageBps: number;
    authority: PublicKey;
    quiet?: boolean;
};

function resolveOutputMint(pool: PoolInfo, inputMint: string): string {
    if (pool.tokenA.address === inputMint) return pool.tokenB.address;
    if (pool.tokenB.address === inputMint) return pool.tokenA.address;
    throw new Error(`Input mint ${inputMint} is not part of pool ${pool.id}`);
}

function slippageFraction(slippageBps: number): number {
    return slippageBps / 10_000;
}

function toMinOut(expectedOut: BN, slippageBps: number): BN {
    const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
    return new BN(new Decimal(expectedOut.toString()).mul(slippageMultiplier).floor().toString());
}

type ClmmPoolInfoForIx = {
    id: string;
    programId: string;
    mintA: { address: string };
    mintB: { address: string };
    config: { id: string };
};

function buildRaydiumClmmPoolInfoForIx(pool: PoolInfo): ClmmPoolInfoForIx | null {
    const anyPool = pool as PoolInfo & { mintA?: { address?: string }; mintB?: { address?: string }; config?: { id?: string } };
    const configId = anyPool.config?.id;
    if (!configId || !anyPool.mintA?.address || !anyPool.mintB?.address) return null;
    return {
        id: pool.id,
        programId: pool.programId,
        mintA: { address: anyPool.mintA.address },
        mintB: { address: anyPool.mintB.address },
        config: { id: configId },
    };
}

function normalizeAccountsForRouter(keys: AccountMeta[], signer: PublicKey): AccountMeta[] {
    const normalized = keys.map((key) => ({
        ...key,
        isSigner: key.pubkey.equals(signer) ? false : key.isSigner,
    }));
    const unexpected = normalized.filter((key) => key.isSigner && !key.pubkey.equals(signer));
    if (unexpected.length > 0) {
        const sample = unexpected[0].pubkey.toBase58();
        throw new Error(`Router hop includes unsupported signer: ${sample}`);
    }
    return normalized;
}

function ensureSingleInstruction(instructions: TransactionInstruction[], label: string): TransactionInstruction {
    if (instructions.length !== 1) {
        throw new Error(`${label} produced ${instructions.length} instructions (expected 1)`);
    }
    return instructions[0];
}

function findAccountIndex(accounts: AccountMeta[], pubkey: PublicKey, label: string): number {
    const index = accounts.findIndex((account) => account.pubkey.equals(pubkey));
    if (index < 0) {
        throw new Error(`Missing ${label} in swap instruction`);
    }
    return index;
}

function mapMeteoraSlices(raw: any[]): MeteoraRemainingAccountsSlice[] {
    return raw.map((slice) => {
        const accountsType = slice?.accountsType || {};
        if (accountsType.transferHookX !== undefined) {
            return { accountsType: MeteoraAccountsType.TransferHookX, length: slice.length };
        }
        if (accountsType.transferHookY !== undefined) {
            return { accountsType: MeteoraAccountsType.TransferHookY, length: slice.length };
        }
        if (accountsType.transferHookReward !== undefined) {
            return { accountsType: MeteoraAccountsType.TransferHookReward, length: slice.length };
        }
        throw new Error('Unknown Meteora accountsType in transfer hook slice');
    });
}

const DEBUG_ORCA_ACCOUNTS = parseBoolEnv(process.env.DEBUG_ORCA_ACCOUNTS, false);

async function debugOrcaAccounts(args: {
    connection: Connection;
    authority: PublicKey;
    inputMint: PublicKey;
    outputMint: PublicKey;
    inputAta: PublicKey;
    outputAta: PublicKey;
    inputTokenProgram: PublicKey;
    outputTokenProgram: PublicKey;
}): Promise<void> {
    if (!DEBUG_ORCA_ACCOUNTS) return;
    try {
        const inputAccount = await getAccount(args.connection, args.inputAta, undefined, args.inputTokenProgram);
        const outputAccount = await getAccount(args.connection, args.outputAta, undefined, args.outputTokenProgram);
        console.log(
            `[Orca Debug] authority=${args.authority.toBase58()} ` +
            `inputMint=${args.inputMint.toBase58()} inputAta=${args.inputAta.toBase58()} inputOwner=${inputAccount.owner.toBase58()} ` +
            `outputMint=${args.outputMint.toBase58()} outputAta=${args.outputAta.toBase58()} outputOwner=${outputAccount.owner.toBase58()}`
        );
    } catch (error: any) {
        const message = error?.message ? String(error.message) : String(error);
        console.warn(`[Orca Debug] ATA inspection failed: ${message}`);
    }
}

async function buildRaydiumAmmHop(args: HopBuildArgs): Promise<RouterHopPlan> {
    const adapter = args.adapter as RaydiumAdapter;
    const context = args.context as any | undefined;
    const raydium = context?.raydium ?? await adapter.getRaydiumClient();
    let poolInfo = context?.poolInfo;
    let poolKeys = context?.poolKeys;
    if (!poolInfo || !poolKeys) {
        const rpcInfo = await raydium.liquidity.getPoolInfoFromRpc({ poolId: args.pool.id });
        poolInfo = rpcInfo.poolInfo;
        poolKeys = rpcInfo.poolKeys;
    }
    const mintIn = args.inputMint;
    const mintOut = resolveOutputMint(args.pool, args.inputMint);
    const slippage = slippageFraction(args.slippageBps);

    const quote = raydium.liquidity.computeAmountOut({
        poolInfo,
        amountIn: args.amountIn,
        mintIn,
        mintOut,
        slippage,
    });

    const ataIn = getAssociatedTokenAddressSync(new PublicKey(mintIn), args.authority, true, TOKEN_PROGRAM_ID);
    const ataOut = getAssociatedTokenAddressSync(new PublicKey(mintOut), args.authority, true, TOKEN_PROGRAM_ID);

    const swapIx = makeAMMSwapInstruction({
        poolKeys,
        version: poolInfo.version ?? 4,
        userKeys: {
            tokenAccountIn: ataIn,
            tokenAccountOut: ataOut,
            owner: args.authority,
        },
        amountIn: args.amountIn,
        amountOut: quote.minAmountOut,
        fixedSide: 'in',
    });

    // Add program ID as first account for CPI invoke_signed
    const programId = swapIx.programId;
    const programAccount: AccountMeta = { pubkey: programId, isSigner: false, isWritable: false };
    const baseAccounts = normalizeAccountsForRouter(swapIx.keys, args.authority);
    const accounts = [programAccount, ...baseAccounts];
    // Input account index is +1 because we prepended the program ID
    const inputAccountIndex = findAccountIndex(baseAccounts, ataIn, 'Raydium AMM input') + 1;
    const hop: RouterHop = {
        dex: DexType.RaydiumAmm,
        amountIn: args.hopAmountIn ?? args.amountIn,
        minOut: quote.minAmountOut,
        sqrtPriceLimit: new BN(0),
        aToB: false,
        ammVersion: poolInfo.version ?? 4,
        orcaIsV2: false,
        meteoraHasBitmap: false,
        meteoraHasHostFee: false,
        meteoraSlices: [],
        accountCount: accounts.length,
        inputAccountIndex,
    };

    return {
        hop,
        accounts,
        inputMint: new PublicKey(mintIn),
        outputMint: new PublicKey(mintOut),
        expectedOut: quote.amountOut,
        minOut: quote.minAmountOut,
        dex: args.adapter.name,
        poolId: args.pool.id,
    };
}

async function buildRaydiumCpmmHop(args: HopBuildArgs): Promise<RouterHopPlan> {
    const adapter = args.adapter as RaydiumAdapter;
    const context = args.context as any | undefined;
    const raydium = context?.raydium ?? await adapter.getRaydiumClient();
    let poolInfo = context?.poolInfo;
    let poolKeys = context?.poolKeys;
    let rpcData = context?.rpcData;
    if (!poolInfo || !poolKeys || !rpcData) {
        const rpcInfo = await raydium.cpmm.getPoolInfoFromRpc(args.pool.id);
        poolInfo = rpcInfo.poolInfo;
        poolKeys = rpcInfo.poolKeys;
        rpcData = rpcInfo.rpcData;
    }
    const configInfo = rpcData.configInfo;
    if (!configInfo) {
        throw new Error(`Missing CPMM config info for ${args.pool.id}`);
    }

    const mintIn = args.inputMint;
    const mintOut = resolveOutputMint(args.pool, args.inputMint);
    const isBaseIn = context?.isBaseIn ?? (mintIn === poolInfo.mintA.address);

    const swapResult = CurveCalculator.swap(
        args.amountIn,
        isBaseIn ? rpcData.baseReserve : rpcData.quoteReserve,
        isBaseIn ? rpcData.quoteReserve : rpcData.baseReserve,
        configInfo.tradeFeeRate,
    );
    const expectedOut = swapResult.destinationAmountSwapped;
    const minOut = toMinOut(expectedOut, args.slippageBps);

    const mintA = new PublicKey(poolInfo.mintA.address);
    const mintB = new PublicKey(poolInfo.mintB.address);
    const tokenProgramA = new PublicKey(poolInfo.mintA.programId);
    const tokenProgramB = new PublicKey(poolInfo.mintB.programId);

    const ataA = getAssociatedTokenAddressSync(mintA, args.authority, true, tokenProgramA);
    const ataB = getAssociatedTokenAddressSync(mintB, args.authority, true, tokenProgramB);

    const programId = new PublicKey(poolInfo.programId);
    const swapIx = makeSwapCpmmBaseInInstruction(
        programId,
        args.authority,
        new PublicKey(poolKeys.authority),
        new PublicKey(poolKeys.config.id),
        new PublicKey(poolInfo.id),
        isBaseIn ? ataA : ataB,
        isBaseIn ? ataB : ataA,
        new PublicKey(poolKeys.vault[isBaseIn ? 'A' : 'B']),
        new PublicKey(poolKeys.vault[isBaseIn ? 'B' : 'A']),
        tokenProgramA,
        tokenProgramB,
        isBaseIn ? mintA : mintB,
        isBaseIn ? mintB : mintA,
        getPdaObservationId(programId, new PublicKey(poolInfo.id)).publicKey,
        args.amountIn,
        minOut,
    );

    // Add program ID as first account for CPI invoke_signed
    const programAccount: AccountMeta = { pubkey: programId, isSigner: false, isWritable: false };
    const baseAccounts = normalizeAccountsForRouter(swapIx.keys, args.authority);
    const accounts = [programAccount, ...baseAccounts];
    const inputAccount = isBaseIn ? ataA : ataB;
    // Input account index is +1 because we prepended the program ID
    const inputAccountIndex = findAccountIndex(baseAccounts, inputAccount, 'Raydium CPMM input') + 1;
    const hop: RouterHop = {
        dex: DexType.RaydiumCpmm,
        amountIn: args.hopAmountIn ?? args.amountIn,
        minOut,
        sqrtPriceLimit: new BN(0),
        aToB: false,
        ammVersion: 0,
        orcaIsV2: false,
        meteoraHasBitmap: false,
        meteoraHasHostFee: false,
        meteoraSlices: [],
        accountCount: accounts.length,
        inputAccountIndex,
    };

    return {
        hop,
        accounts,
        inputMint: new PublicKey(mintIn),
        outputMint: new PublicKey(mintOut),
        expectedOut,
        minOut,
        dex: args.adapter.name,
        poolId: args.pool.id,
    };
}

async function buildRaydiumClmmHop(args: HopBuildArgs): Promise<RouterHopPlan> {
    const adapter = args.adapter as RaydiumAdapter;
    const context = args.context as any | undefined;
    const raydium = context?.raydium ?? await adapter.getRaydiumClient();
    const raydiumRpc = await adapter.getRaydiumClient(true);
    let poolKeys = context?.poolKeys;
    let computePoolInfo = context?.poolInfo;
    let tickArrayCache = context?.tickArrayCache;
    let poolInfoForIx = buildRaydiumClmmPoolInfoForIx(args.pool);

    if (!computePoolInfo || !tickArrayCache || !poolKeys || !poolInfoForIx) {
        try {
            const rpcResult = await raydiumRpc.clmm.getPoolInfoFromRpc(args.pool.id);
            computePoolInfo = computePoolInfo ?? rpcResult.computePoolInfo;
            tickArrayCache = tickArrayCache ?? rpcResult.tickData?.[rpcResult.poolInfo.id] ?? rpcResult.tickData?.[args.pool.id];
            poolKeys = poolKeys ?? rpcResult.poolKeys;
            poolInfoForIx = poolInfoForIx ?? {
                id: rpcResult.poolInfo.id,
                programId: rpcResult.poolInfo.programId,
                mintA: { address: rpcResult.poolInfo.mintA.address },
                mintB: { address: rpcResult.poolInfo.mintB.address },
                config: { id: rpcResult.poolInfo.config.id },
            };
        } catch (error: any) {
            if (!poolInfoForIx) {
                throw error;
            }
        }
    }

    if (!poolKeys) {
        poolKeys = await raydiumRpc.clmm.getClmmPoolKeys(args.pool.id);
    }

    const epochInfo = context?.epochInfo ?? await raydiumRpc.connection.getEpochInfo();
    if (!tickArrayCache) {
        throw new Error(`Missing tick arrays for ${args.pool.id}`);
    }
    if (!computePoolInfo) {
        throw new Error(`Missing CLMM compute info for ${args.pool.id}`);
    }
    if (!poolInfoForIx) {
        throw new Error(`Missing CLMM pool config for ${args.pool.id}`);
    }

    const quote = PoolUtils.computeAmountOut({
        poolInfo: computePoolInfo,
        tickArrayCache,
        baseMint: new PublicKey(args.inputMint),
        epochInfo,
        amountIn: args.amountIn,
        slippage: slippageFraction(args.slippageBps),
        catchLiquidityInsufficient: true,
    });

    const mintA = new PublicKey(poolInfoForIx.mintA.address);
    const mintB = new PublicKey(poolInfoForIx.mintB.address);
    const tokenProgramA = await getTokenProgramId(raydium.connection, mintA);
    const tokenProgramB = await getTokenProgramId(raydium.connection, mintB);
    const ataA = getAssociatedTokenAddressSync(mintA, args.authority, true, tokenProgramA);
    const ataB = getAssociatedTokenAddressSync(mintB, args.authority, true, tokenProgramB);

    const isBaseIn = poolInfoForIx.mintA.address === args.inputMint;
    const sqrtPriceLimitX64 = isBaseIn
        ? MIN_SQRT_PRICE_X64.add(new BN(1))
        : MAX_SQRT_PRICE_X64.sub(new BN(1));

    const observationId = resolveClmmObservationId(poolKeys, {
        id: poolInfoForIx.id ?? args.pool.id,
        programId: poolInfoForIx.programId ?? args.pool.programId,
    });
    const swapIxBundle = ClmmInstrument.makeSwapBaseInInstructions({
        poolInfo: poolInfoForIx as any,
        poolKeys,
        observationId,
        ownerInfo: {
            wallet: args.authority,
            tokenAccountA: ataA,
            tokenAccountB: ataB,
        },
        inputMint: new PublicKey(args.inputMint),
        amountIn: args.amountIn,
        amountOutMin: quote.minAmountOut.amount,
        sqrtPriceLimitX64,
        remainingAccounts: quote.remainingAccounts,
    });

    const swapIx = ensureSingleInstruction(swapIxBundle.instructions, 'Raydium CLMM swap');
    // Add program ID as first account for CPI invoke_signed
    const programId = swapIx.programId;
    const programAccount: AccountMeta = { pubkey: programId, isSigner: false, isWritable: false };
    const baseAccounts = normalizeAccountsForRouter(swapIx.keys, args.authority);
    const accounts = [programAccount, ...baseAccounts];
    const inputAccount = isBaseIn ? ataA : ataB;
    // Input account index is +1 because we prepended the program ID
    const inputAccountIndex = findAccountIndex(baseAccounts, inputAccount, 'Raydium CLMM input') + 1;

    const hop: RouterHop = {
        dex: DexType.RaydiumClmm,
        amountIn: args.hopAmountIn ?? args.amountIn,
        minOut: quote.minAmountOut.amount,
        sqrtPriceLimit: sqrtPriceLimitX64,
        aToB: false,
        ammVersion: 0,
        orcaIsV2: false,
        meteoraHasBitmap: false,
        meteoraHasHostFee: false,
        meteoraSlices: [],
        accountCount: accounts.length,
        inputAccountIndex,
    };

    return {
        hop,
        accounts,
        inputMint: new PublicKey(args.inputMint),
        outputMint: new PublicKey(resolveOutputMint(args.pool, args.inputMint)),
        expectedOut: quote.amountOut.amount,
        minOut: quote.minAmountOut.amount,
        dex: args.adapter.name,
        poolId: args.pool.id,
    };
}

async function buildOrcaHop(args: HopBuildArgs): Promise<RouterHopPlan> {
    const adapter = args.adapter as OrcaAdapter;
    const client = await adapter.getClient();
    const ctx = client.getContext();
    const whirlpool = await client.getPool(new PublicKey(args.pool.id), { maxAge: 0 });
    if (!whirlpool) {
        throw new Error(`Orca pool not found: ${args.pool.id}`);
    }

    const slippageTolerance = Percentage.fromFraction(args.slippageBps, 10_000);
    const swapQuote = await swapQuoteByInputToken(
        whirlpool,
        new PublicKey(args.inputMint),
        args.amountIn,
        slippageTolerance,
        ORCA_WHIRLPOOL_PROGRAM_ID,
        client.getFetcher()
    );

    const mintA = whirlpool.getTokenAInfo().mint;
    const mintB = whirlpool.getTokenBInfo().mint;
    const tokenProgramA = await getTokenProgramId(ctx.connection, mintA);
    const tokenProgramB = await getTokenProgramId(ctx.connection, mintB);

    const inputMint = new PublicKey(args.inputMint);
    if (!inputMint.equals(mintA) && !inputMint.equals(mintB)) {
        throw new Error(`Input mint ${args.inputMint} not found in Orca pool ${args.pool.id}`);
    }
    const outputMint = inputMint.equals(mintA) ? mintB : mintA;
    const inputTokenProgram = inputMint.equals(mintA) ? tokenProgramA : tokenProgramB;
    const outputTokenProgram = inputMint.equals(mintA) ? tokenProgramB : tokenProgramA;

    const inputAta = getAssociatedTokenAddressSync(inputMint, args.authority, true, inputTokenProgram);
    const outputAta = getAssociatedTokenAddressSync(outputMint, args.authority, true, outputTokenProgram);
    if (DEBUG_ORCA_ACCOUNTS && !args.quiet) {
        await debugOrcaAccounts({
            connection: ctx.connection,
            authority: args.authority,
            inputMint,
            outputMint,
            inputAta,
            outputAta,
            inputTokenProgram,
            outputTokenProgram,
        });
    }

    const baseParams = SwapUtils.getSwapParamsFromQuote(
        swapQuote,
        ctx,
        whirlpool,
        inputAta,
        outputAta,
        args.authority,
    );

    const tokenExtensionCtx = await TokenExtensionUtil.buildTokenExtensionContext(ctx.fetcher, whirlpool.getData());
    const useV2 = TokenExtensionUtil.isV2IxRequiredPool(tokenExtensionCtx) || !!swapQuote.supplementalTickArrays;
    let swapIxBundle;
    if (!useV2) {
        swapIxBundle = orcaSwapIx(ctx.program, baseParams);
    } else {
        const extraAccounts = await TokenExtensionUtil.getExtraAccountMetasForTransferHookForPool(
            ctx.connection,
            tokenExtensionCtx,
            baseParams.aToB ? baseParams.tokenOwnerAccountA : baseParams.tokenVaultA,
            baseParams.aToB ? baseParams.tokenVaultA : baseParams.tokenOwnerAccountA,
            baseParams.aToB ? baseParams.tokenAuthority : baseParams.whirlpool,
            baseParams.aToB ? baseParams.tokenVaultB : baseParams.tokenOwnerAccountB,
            baseParams.aToB ? baseParams.tokenOwnerAccountB : baseParams.tokenVaultB,
            baseParams.aToB ? baseParams.whirlpool : baseParams.tokenAuthority,
        );
        swapIxBundle = orcaSwapV2Ix(ctx.program, {
            ...baseParams,
            tokenMintA: tokenExtensionCtx.tokenMintWithProgramA.address,
            tokenMintB: tokenExtensionCtx.tokenMintWithProgramB.address,
            tokenProgramA: tokenExtensionCtx.tokenMintWithProgramA.tokenProgram,
            tokenProgramB: tokenExtensionCtx.tokenMintWithProgramB.tokenProgram,
            ...extraAccounts,
            supplementalTickArrays: swapQuote.supplementalTickArrays,
        });
    }

    const swapInstruction = ensureSingleInstruction(swapIxBundle.instructions, 'Orca swap');
    // Add program ID as first account for CPI invoke_signed
    const programId = swapInstruction.programId;
    const programAccount: AccountMeta = { pubkey: programId, isSigner: false, isWritable: false };
    const baseAccounts = normalizeAccountsForRouter(swapInstruction.keys, args.authority);
    const accounts = [programAccount, ...baseAccounts];
    const inputAccount = inputAta;
    // Input account index is +1 because we prepended the program ID
    const inputAccountIndex = findAccountIndex(baseAccounts, inputAccount, 'Orca input') + 1;

    const hop: RouterHop = {
        dex: DexType.OrcaWhirlpool,
        amountIn: args.hopAmountIn ?? args.amountIn,
        minOut: swapQuote.otherAmountThreshold,
        sqrtPriceLimit: swapQuote.sqrtPriceLimit,
        aToB: swapQuote.aToB,
        ammVersion: 0,
        orcaIsV2: useV2,
        meteoraHasBitmap: false,
        meteoraHasHostFee: false,
        meteoraSlices: [],
        accountCount: accounts.length,
        inputAccountIndex,
    };

    return {
        hop,
        accounts,
        inputMint,
        outputMint,
        expectedOut: swapQuote.estimatedAmountOut,
        minOut: swapQuote.otherAmountThreshold,
        dex: args.adapter.name,
        poolId: args.pool.id,
    };
}

async function buildMeteoraHop(args: HopBuildArgs): Promise<RouterHopPlan> {
    const adapter = args.adapter as MeteoraAdapter;
    const context = args.context as any | undefined;
    let dlmm = context?.dlmm;
    if (!dlmm) {
        const connection = await adapter.getConnection();
        dlmm = await DLMM.create(connection, new PublicKey(args.pool.id));
        await dlmm.refetchStates();
    }

    const swapForY = context?.swapForY ?? (dlmm.tokenX.mint.address.toString() === args.inputMint);
    const binArrayAccounts = context?.binArrays ?? await dlmm.getBinArrayForSwap(swapForY, 8);
    const slippage = new BN(args.slippageBps);
    const quote = dlmm.swapQuote(args.amountIn, swapForY, slippage, binArrayAccounts);

    const inToken = swapForY ? dlmm.tokenX.publicKey : dlmm.tokenY.publicKey;
    const outToken = swapForY ? dlmm.tokenY.publicKey : dlmm.tokenX.publicKey;
    const [inTokenProgram, outTokenProgram] = inToken.equals(dlmm.lbPair.tokenXMint)
        ? [dlmm.tokenX.owner, dlmm.tokenY.owner]
        : [dlmm.tokenY.owner, dlmm.tokenX.owner];

    const userTokenIn = getAssociatedTokenAddressSync(inToken, args.authority, true, inTokenProgram);
    const userTokenOut = getAssociatedTokenAddressSync(outToken, args.authority, true, outTokenProgram);

    const transferHookData = (dlmm as any).getPotentialToken2022IxDataAndAccounts
        ? (dlmm as any).getPotentialToken2022IxDataAndAccounts(0)
        : { slices: [], accounts: [] };
    const slices = transferHookData?.slices ?? [];
    const transferHookAccounts = (transferHookData?.accounts ?? []) as TransactionInstruction['keys'];
    const meteoraSlices = mapMeteoraSlices(slices);

    const binArrayMetas = quote.binArraysPubkey.map((pubkey: PublicKey) => ({
        isSigner: false,
        isWritable: true,
        pubkey,
    }));

    const swapIx = await dlmm.program.methods.swap2(args.amountIn, quote.minOutAmount, { slices }).accounts({
        lbPair: dlmm.pubkey,
        reserveX: dlmm.lbPair.reserveX,
        reserveY: dlmm.lbPair.reserveY,
        tokenXMint: dlmm.lbPair.tokenXMint,
        tokenYMint: dlmm.lbPair.tokenYMint,
        tokenXProgram: dlmm.tokenX.owner,
        tokenYProgram: dlmm.tokenY.owner,
        user: args.authority,
        userTokenIn,
        userTokenOut,
        binArrayBitmapExtension: dlmm.binArrayBitmapExtension ? dlmm.binArrayBitmapExtension.publicKey : null,
        oracle: dlmm.lbPair.oracle,
        hostFeeIn: null,
        memoProgram: MEMO_PROGRAM_ID,
    }).remainingAccounts(transferHookAccounts).remainingAccounts(binArrayMetas).instruction();

    // Add program ID as first account for CPI invoke_signed
    const programId = swapIx.programId;
    const programAccount: AccountMeta = { pubkey: programId, isSigner: false, isWritable: false };
    const baseAccounts = normalizeAccountsForRouter(swapIx.keys, args.authority);
    const accounts = [programAccount, ...baseAccounts];
    const hasBitmap = !!dlmm.binArrayBitmapExtension;
    // Input account index is +1 because we prepended the program ID
    const inputAccountIndex = findAccountIndex(baseAccounts, userTokenIn, 'Meteora input') + 1;

    const hop: RouterHop = {
        dex: DexType.MeteoraDlmm,
        amountIn: args.hopAmountIn ?? args.amountIn,
        minOut: quote.minOutAmount,
        sqrtPriceLimit: new BN(0),
        aToB: false,
        ammVersion: 0,
        orcaIsV2: false,
        meteoraHasBitmap: hasBitmap,
        meteoraHasHostFee: false,
        meteoraSlices,
        accountCount: accounts.length,
        inputAccountIndex,
    };

    return {
        hop,
        accounts,
        inputMint: new PublicKey(args.inputMint),
        outputMint: new PublicKey(resolveOutputMint(args.pool, args.inputMint)),
        expectedOut: quote.outAmount,
        minOut: quote.minOutAmount,
        dex: args.adapter.name,
        poolId: args.pool.id,
    };
}

export async function buildRouterHopPlan(args: HopBuildArgs): Promise<RouterHopPlan> {
    if (args.adapter instanceof RaydiumAdapter) {
        if (args.pool.type === 'Concentrated') {
            return buildRaydiumClmmHop(args);
        }
        if (args.pool.type === 'Cpmm') {
            return buildRaydiumCpmmHop(args);
        }
        return buildRaydiumAmmHop(args);
    }
    if (args.adapter instanceof OrcaAdapter) {
        return buildOrcaHop(args);
    }
    if (args.adapter instanceof MeteoraAdapter) {
        return buildMeteoraHop(args);
    }
    throw new Error(`Unsupported adapter for router: ${args.adapter.name}`);
}
