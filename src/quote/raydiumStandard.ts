import BN from 'bn.js';
import Decimal from 'decimal.js';
import { AccountLayout, ACCOUNT_SIZE, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import {
    liquidityStateV4Layout,
    liquidityStateV5Layout,
} from '@raydium-io/raydium-sdk-v2';
import { AccountSnapshot } from '../types';
import { LocalQuoteRequest, LocalQuoteResult, LocalQuoter } from './types';

const TOKEN_2022_PROGRAM = TOKEN_2022_PROGRAM_ID.toBase58();
const DEFAULT_FEE_BPS = 25; // 0.25%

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

function toNumber(value: unknown, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (BN.isBN(value)) return (value as BN).toNumber();
    const maybe = value as { toNumber?: () => number; toString?: () => string };
    if (typeof maybe?.toNumber === 'function') return maybe.toNumber();
    if (typeof maybe?.toString === 'function') {
        const parsed = Number(maybe.toString());
        return Number.isFinite(parsed) ? parsed : fallback;
    }
    return fallback;
}

export function createRaydiumStandardQuoter(): LocalQuoter {
    return {
        name: 'RaydiumStandardLocal',
        supports: (adapterName: string, poolType: string): boolean => {
            return adapterName === 'Raydium' && poolType === 'Standard';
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
                const layout = poolAccount.data.length === liquidityStateV5Layout.span
                    ? liquidityStateV5Layout
                    : poolAccount.data.length === liquidityStateV4Layout.span
                        ? liquidityStateV4Layout
                        : null;
                if (!layout) return null;

                const decoded = layout.decode(poolAccount.data) as any;

                const baseMint = decoded?.baseMint?.toBase58?.() ?? String(decoded?.baseMint ?? '');
                const quoteMint = decoded?.quoteMint?.toBase58?.() ?? String(decoded?.quoteMint ?? '');

                if (inputMint === outputMint) return null;
                if (inputMint !== baseMint && inputMint !== quoteMint) return null;
                if (outputMint !== baseMint && outputMint !== quoteMint) return null;

                const baseDecimals = toNumber(decoded.baseDecimal, pool.tokenA.decimals);
                const quoteDecimals = toNumber(decoded.quoteDecimal, pool.tokenB.decimals);

                const baseVaultKey = decoded.baseVault?.toBase58?.();
                const quoteVaultKey = decoded.quoteVault?.toBase58?.();
                if (!baseVaultKey || !quoteVaultKey) return null;

                const baseVaultSnap = getAccountSnapshot(baseVaultKey, accountMaxAgeMs);
                const quoteVaultSnap = getAccountSnapshot(quoteVaultKey, accountMaxAgeMs);
                if (isToken2022Owner(baseVaultSnap) || isToken2022Owner(quoteVaultSnap)) return null;

                const baseReserve = decodeTokenAmount(baseVaultSnap);
                const quoteReserve = decodeTokenAmount(quoteVaultSnap);
                if (!baseReserve || !quoteReserve) return null;

                const isBaseIn = inputMint === baseMint;
                const reserveIn = isBaseIn ? baseReserve : quoteReserve;
                const reserveOut = isBaseIn ? quoteReserve : baseReserve;

                const inDecimals = isBaseIn ? baseDecimals : quoteDecimals;
                const outDecimals = isBaseIn ? quoteDecimals : baseDecimals;
                const amountInDecimal = new Decimal(amountIn.toString()).div(new Decimal(10).pow(inDecimals));
                if (amountInDecimal.lte(0)) return null;

                const reserveInDec = new Decimal(reserveIn.toString()).div(new Decimal(10).pow(inDecimals));
                const reserveOutDec = new Decimal(reserveOut.toString()).div(new Decimal(10).pow(outDecimals));
                if (reserveInDec.lte(0) || reserveOutDec.lte(0)) return null;

                const feeRate = typeof pool.feeRate === 'number' && pool.feeRate > 0 && pool.feeRate < 1
                    ? pool.feeRate
                    : DEFAULT_FEE_BPS / 10000;
                const amountInAfterFee = amountInDecimal.mul(new Decimal(1).minus(feeRate));
                if (amountInAfterFee.lte(0)) return null;

                const outDecimal = reserveOutDec.mul(amountInAfterFee).div(reserveInDec.add(amountInAfterFee));
                if (outDecimal.lte(0)) return null;

                const expectedOut = new BN(outDecimal.mul(new Decimal(10).pow(outDecimals)).toFixed(0));
                const feeAmount = new BN(amountInDecimal.mul(feeRate).mul(new Decimal(10).pow(inDecimals)).toFixed(0));

                const executionPriceDecimal = outDecimal.div(amountInDecimal);
                const executionPrice = new BN(executionPriceDecimal.mul(1e9).toFixed(0));

                return {
                    expectedOut,
                    executionPrice,
                    feeAmount,
                    hasToken2022: false,
                    hasTransferHook: false,
                };
            } catch {
                return null;
            }
        },
    };
}
