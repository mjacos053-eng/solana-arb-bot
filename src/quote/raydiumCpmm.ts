import BN from 'bn.js';
import Decimal from 'decimal.js';
import { AccountLayout, ACCOUNT_SIZE, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import {
    CpmmConfigInfoLayout,
    CpmmPoolInfoLayout,
    CurveCalculator,
} from '@raydium-io/raydium-sdk-v2';
import { AccountSnapshot } from '../types';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';

const TOKEN_2022_PROGRAM = TOKEN_2022_PROGRAM_ID.toBase58();

function decodeTokenAmount(snapshot: AccountSnapshot | null): BN | null {
    if (!snapshot?.data || snapshot.data.length < ACCOUNT_SIZE) return null;
    const data = snapshot.data.length === ACCOUNT_SIZE
        ? snapshot.data
        : snapshot.data.slice(0, ACCOUNT_SIZE);
    const decoded = AccountLayout.decode(data) as { amount?: bigint };
    if (decoded.amount === undefined) return null;
    return new BN(decoded.amount.toString());
}

function isToken2022Owner(snapshot: AccountSnapshot | null): boolean {
    return snapshot?.owner === TOKEN_2022_PROGRAM;
}

function toBn(value: unknown): BN {
    if (BN.isBN(value)) return value as BN;
    if (typeof value === 'bigint') return new BN(value.toString());
    if (typeof value === 'number') return new BN(value);
    if (typeof value === 'string') return new BN(value, 10);
    return new BN(0);
}

export function createRaydiumCpmmQuoter(): LocalQuoter {
    return {
        name: 'RaydiumCpmmLocal',
        supports: (adapterName: string, poolType: string): boolean => {
            return adapterName === 'Raydium' && poolType === 'Cpmm';
        },
        quote: (request: LocalQuoteRequest): LocalQuoteResult | null => {
            const { poolAccount, inputMint, outputMint, amountIn, getAccountSnapshot, accountMaxAgeMs } = request;
            if (!poolAccount?.data) return null;

            try {
                const poolInfo = CpmmPoolInfoLayout.decode(poolAccount.data);
                const mintA = poolInfo.mintA.toBase58();
                const mintB = poolInfo.mintB.toBase58();

                if (inputMint === outputMint) return null;
                if (inputMint !== mintA && inputMint !== mintB) return null;
                if (outputMint !== mintA && outputMint !== mintB) return null;

                const mintProgramA = poolInfo.mintProgramA?.toBase58?.();
                const mintProgramB = poolInfo.mintProgramB?.toBase58?.();
                if (mintProgramA === TOKEN_2022_PROGRAM || mintProgramB === TOKEN_2022_PROGRAM) {
                    return null;
                }

                const mintASnapshot = getAccountSnapshot(mintA, accountMaxAgeMs);
                const mintBSnapshot = getAccountSnapshot(mintB, accountMaxAgeMs);
                if (isToken2022Owner(mintASnapshot) || isToken2022Owner(mintBSnapshot)) {
                    return null;
                }

                const configSnapshot = getAccountSnapshot(poolInfo.configId.toBase58(), accountMaxAgeMs);
                if (!configSnapshot?.data) return null;
                const config = CpmmConfigInfoLayout.decode(configSnapshot.data);
                const tradeFeeRate = toBn((config as { tradeFeeRate?: unknown }).tradeFeeRate);

                const vaultA = getAccountSnapshot(poolInfo.vaultA.toBase58(), accountMaxAgeMs);
                const vaultB = getAccountSnapshot(poolInfo.vaultB.toBase58(), accountMaxAgeMs);
                if (isToken2022Owner(vaultA) || isToken2022Owner(vaultB)) return null;

                const reserveA = decodeTokenAmount(vaultA);
                const reserveB = decodeTokenAmount(vaultB);
                if (!reserveA || !reserveB) return null;

                const isBaseIn = inputMint === mintA;
                const swapResult = CurveCalculator.swap(
                    amountIn,
                    isBaseIn ? reserveA : reserveB,
                    isBaseIn ? reserveB : reserveA,
                    tradeFeeRate,
                );

                const inputDecimals = Number(isBaseIn ? poolInfo.mintDecimalA : poolInfo.mintDecimalB);
                const outputDecimals = Number(isBaseIn ? poolInfo.mintDecimalB : poolInfo.mintDecimalA);
                const inDecimal = new Decimal(amountIn.toString()).div(new Decimal(10).pow(inputDecimals));
                if (inDecimal.lte(0)) return null;
                const outDecimal = new Decimal(swapResult.destinationAmountSwapped.toString())
                    .div(new Decimal(10).pow(outputDecimals));
                if (outDecimal.lte(0)) return null;
                const executionPrice = new BN(outDecimal.div(inDecimal).mul(1e9).toFixed(0));

                return {
                    expectedOut: swapResult.destinationAmountSwapped,
                    executionPrice,
                    feeAmount: swapResult.tradeFee,
                    hasToken2022: false,
                    hasTransferHook: false,
                };
            } catch {
                return null;
            }
        },
    };
}
