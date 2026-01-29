import BN from 'bn.js';
import Decimal from 'decimal.js';
import { PublicKey } from '@solana/web3.js';
import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { simulateSwap } from '@orca-so/whirlpools-sdk/dist/quotes/swap/swap-quote-impl';
import {
    ParsableOracle,
    ParsableTickArray,
    ParsableWhirlpool,
} from '@orca-so/whirlpools-sdk/dist/network/public/parsing';
import { SwapUtils } from '@orca-so/whirlpools-sdk/dist/utils/public/swap-utils';
import { PoolUtil } from '@orca-so/whirlpools-sdk/dist/utils/public/pool-utils';
import { PDAUtil } from '@orca-so/whirlpools-sdk/dist/utils/public/pda-utils';
import { SwapDirection } from '@orca-so/whirlpools-sdk/dist/utils/public/types';
import { NO_TOKEN_EXTENSION_CONTEXT } from '@orca-so/whirlpools-sdk/dist/utils/public/token-extension-util';
import { getTickArrayPublicKeysWithStartTickIndex } from '@orca-so/whirlpools-sdk/dist/utils/swap-utils';
import { AccountSnapshot } from '../types';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';

const TOKEN_2022_PROGRAM = TOKEN_2022_PROGRAM_ID.toBase58();

function isToken2022Mint(snapshot: AccountSnapshot | null): boolean {
    return snapshot?.owner === TOKEN_2022_PROGRAM;
}

function buildTickArrays(args: {
    poolId: PublicKey;
    programId: PublicKey;
    tickCurrentIndex: number;
    tickSpacing: number;
    aToB: boolean;
    getAccountSnapshot: (account: string, maxAgeMs?: number) => AccountSnapshot | null;
    accountMaxAgeMs?: number;
    prefetchAccounts?: (accounts: string[]) => void | Promise<void>;
}) {
    const tickArrayInfos = getTickArrayPublicKeysWithStartTickIndex(
        args.tickCurrentIndex,
        args.tickSpacing,
        args.aToB,
        args.programId,
        args.poolId,
    );

    if (tickArrayInfos.length === 0) return null;

    const missing: string[] = [];
    let hasPrimary = false;
    const tickArrays = tickArrayInfos.map((entry, index) => {
        const snapshot = args.getAccountSnapshot(entry.pubkey.toBase58(), args.accountMaxAgeMs);
        if (!snapshot?.data) {
            missing.push(entry.pubkey.toBase58());
            return { address: entry.pubkey, startTickIndex: entry.startTickIndex, data: null };
        }
        const accountInfo = {
            data: snapshot.data,
            executable: false,
            owner: args.programId,
            lamports: snapshot.lamports ?? 0,
        };
        const parsed = ParsableTickArray.parse(entry.pubkey, accountInfo);
        if (!parsed || parsed.whirlpool.toBase58() !== args.poolId.toBase58()) {
            return { address: entry.pubkey, startTickIndex: entry.startTickIndex, data: null };
        }
        if (index === 0) {
            hasPrimary = true;
        }
        return { address: entry.pubkey, startTickIndex: entry.startTickIndex, data: parsed };
    });

    if (missing.length > 0 && args.prefetchAccounts) {
        try {
            void Promise.resolve(args.prefetchAccounts(missing));
        } catch {
            // Ignore prefetch errors
        }
    }

    if (!hasPrimary) return null;
    return tickArrays;
}

export function createOrcaWhirlpoolQuoter(): LocalQuoter {
    return {
        name: 'OrcaWhirlpoolLocal',
        supports: (adapterName: string, poolType: string): boolean => {
            if (adapterName !== 'Orca') return false;
            const normalized = poolType.toLowerCase();
            return normalized === 'concentrated' || normalized === 'whirlpool';
        },
        quote: (request: LocalQuoteRequest): LocalQuoteResult | null => {
            const {
                pool,
                poolAccount,
                inputMint,
                outputMint,
                amountIn,
                getAccountSnapshot,
                accountMaxAgeMs,
            } = request;
            if (!poolAccount?.data) return null;

            try {
                const poolId = new PublicKey(pool.id);
                const programId = new PublicKey(pool.programId);
                const accountInfo = {
                    data: poolAccount.data,
                    executable: false,
                    owner: programId,
                    lamports: poolAccount.lamports ?? 0,
                };

                const whirlpoolData = ParsableWhirlpool.parse(poolId, accountInfo);
                if (!whirlpoolData) return null;

                const mintA = whirlpoolData.tokenMintA.toBase58();
                const mintB = whirlpoolData.tokenMintB.toBase58();
                if (inputMint === outputMint) return null;
                if (inputMint !== mintA && inputMint !== mintB) return null;
                if (outputMint !== mintA && outputMint !== mintB) return null;

                const mintASnapshot = getAccountSnapshot(mintA, accountMaxAgeMs);
                const mintBSnapshot = getAccountSnapshot(mintB, accountMaxAgeMs);
                if (!mintASnapshot || !mintBSnapshot) return null;
                if (isToken2022Mint(mintASnapshot) || isToken2022Mint(mintBSnapshot)) return null;

                const swapDirection = SwapUtils.getSwapDirection(
                    whirlpoolData,
                    new PublicKey(inputMint),
                    true,
                );
                if (!swapDirection) return null;
                const aToB = swapDirection === SwapDirection.AtoB;

                const tickArrays = buildTickArrays({
                    poolId,
                    programId,
                    tickCurrentIndex: whirlpoolData.tickCurrentIndex,
                    tickSpacing: whirlpoolData.tickSpacing,
                    aToB,
                    getAccountSnapshot,
                    accountMaxAgeMs,
                    prefetchAccounts: request.prefetchAccounts,
                });
                if (!tickArrays) return null;
                const tickArraysTouched = tickArrays.length;

                let oracleData = null;
                if (PoolUtil.isInitializedWithAdaptiveFee(whirlpoolData)) {
                    const oracleAddress = PDAUtil.getOracle(programId, poolId).publicKey;
                    const oracleSnapshot = getAccountSnapshot(oracleAddress.toBase58(), accountMaxAgeMs);
                    if (!oracleSnapshot?.data) {
                        if (request.prefetchAccounts) {
                            try {
                                void Promise.resolve(request.prefetchAccounts([oracleAddress.toBase58()]));
                            } catch {
                                // Ignore prefetch errors
                            }
                        }
                        return null;
                    }
                    const oracleInfo = {
                        data: oracleSnapshot.data,
                        executable: false,
                        owner: programId,
                        lamports: oracleSnapshot.lamports ?? 0,
                    };
                    oracleData = ParsableOracle.parse(oracleAddress, oracleInfo);
                    if (!oracleData) return null;
                }

                const quote = simulateSwap({
                    whirlpoolData,
                    tokenAmount: amountIn,
                    aToB,
                    amountSpecifiedIsInput: true,
                    sqrtPriceLimit: SwapUtils.getDefaultSqrtPriceLimit(aToB),
                    otherAmountThreshold: SwapUtils.getDefaultOtherAmountThreshold(true),
                    tickArrays: SwapUtils.interpolateUninitializedTickArrays(poolId, tickArrays),
                    oracleData,
                    tokenExtensionCtx: NO_TOKEN_EXTENSION_CONTEXT,
                });

                if (quote.estimatedAmountOut.lte(new BN(0))) return null;

                const isInputA = inputMint === mintA;
                const inputDecimals = isInputA ? pool.tokenA.decimals : pool.tokenB.decimals;
                const outputDecimals = isInputA ? pool.tokenB.decimals : pool.tokenA.decimals;
                const amountInDecimal = new Decimal(quote.estimatedAmountIn.toString())
                    .div(new Decimal(10).pow(inputDecimals));
                const amountOutDecimal = new Decimal(quote.estimatedAmountOut.toString())
                    .div(new Decimal(10).pow(outputDecimals));
                if (amountInDecimal.lte(0) || amountOutDecimal.lte(0)) return null;
                const rawPrice = amountOutDecimal.div(amountInDecimal);
                const executionPriceDecimal = isInputA ? rawPrice : new Decimal(1).div(rawPrice);
                const executionPrice = new BN(executionPriceDecimal.mul(1e9).toFixed(0));

                return {
                    expectedOut: quote.estimatedAmountOut,
                    executionPrice,
                    feeAmount: quote.estimatedFeeAmount,
                    sqrtPrice: whirlpoolData.sqrtPrice,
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
