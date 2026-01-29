import BN from 'bn.js';
import Decimal from 'decimal.js';
import { AccountLayout, ACCOUNT_SIZE } from '@solana/spl-token';
import { PublicKey } from '@solana/web3.js';
import { ParsableWhirlpool } from '@orca-so/whirlpools-sdk/dist/network/public/parsing';
import {
    CpmmPoolInfoLayout,
    PoolInfoLayout,
    liquidityStateV4Layout,
    liquidityStateV5Layout,
} from '@raydium-io/raydium-sdk-v2';
import { ORCA_WHIRLPOOL_PROGRAM_PUBKEY } from '../orca/constants';
import { AccountSnapshot, PoolAccountSnapshot, PoolInfo } from '../types';

const Q64 = new Decimal(2).pow(64);

export type AccountSnapshotGetter = (account: string, maxAgeMs?: number) => AccountSnapshot | null;

export function getImpliedPriceFromSqrtPriceX64(
    sqrtPriceX64: BN,
    decimalsA: number,
    decimalsB: number,
): Decimal {
    const sqrtPrice = new Decimal(sqrtPriceX64.toString()).div(Q64);
    const rawPrice = sqrtPrice.mul(sqrtPrice);
    const decimalShift = decimalsA - decimalsB;
    if (decimalShift === 0) return rawPrice;
    return rawPrice.mul(new Decimal(10).pow(decimalShift));
}

function decodeTokenAccountAmount(snapshot: AccountSnapshot | null): Decimal | null {
    if (!snapshot?.data || snapshot.data.length < ACCOUNT_SIZE) return null;
    const data = snapshot.data.length === ACCOUNT_SIZE
        ? snapshot.data
        : snapshot.data.slice(0, ACCOUNT_SIZE);
    const decoded = AccountLayout.decode(data) as { amount?: bigint };
    if (!decoded?.amount && decoded?.amount !== 0n) return null;
    return new Decimal(decoded.amount.toString());
}

function asDecimal(value: BN | number | string): Decimal {
    if (BN.isBN(value)) return new Decimal(value.toString());
    return new Decimal(value);
}

function getPriceFromVaults(args: {
    mintA: string;
    mintB: string;
    vaultA: PublicKey;
    vaultB: PublicKey;
    decimalsA: number;
    decimalsB: number;
    getAccountSnapshot: AccountSnapshotGetter;
    accountMaxAgeMs?: number;
}): Decimal | null {
    const vaultASnap = args.getAccountSnapshot(args.vaultA.toBase58(), args.accountMaxAgeMs);
    const vaultBSnap = args.getAccountSnapshot(args.vaultB.toBase58(), args.accountMaxAgeMs);
    const reserveA = decodeTokenAccountAmount(vaultASnap);
    const reserveB = decodeTokenAccountAmount(vaultBSnap);
    if (!reserveA || !reserveB) return null;

    if (reserveA.lte(0) || reserveB.lte(0)) return null;
    const amountA = reserveA.div(new Decimal(10).pow(args.decimalsA));
    const amountB = reserveB.div(new Decimal(10).pow(args.decimalsB));
    if (amountA.lte(0) || amountB.lte(0)) return null;
    return amountB.div(amountA);
}

function priceForHop(args: {
    inputMint: string;
    outputMint: string;
    mintA: string;
    mintB: string;
    priceAtoB: Decimal;
}): Decimal | null {
    const { inputMint, outputMint, mintA, mintB, priceAtoB } = args;
    if (inputMint === mintA && outputMint === mintB) {
        return priceAtoB;
    }
    if (inputMint === mintB && outputMint === mintA) {
        if (priceAtoB.lte(0)) return null;
        return new Decimal(1).div(priceAtoB);
    }
    return null;
}

function getRaydiumClmmPrice(args: {
    pool: PoolInfo;
    poolAccount: PoolAccountSnapshot;
    inputMint: string;
    outputMint: string;
}): Decimal | null {
    try {
        const decoded = PoolInfoLayout.decode(args.poolAccount.data);
        const mintA = decoded.mintA.toBase58();
        const mintB = decoded.mintB.toBase58();
        const decimalsA = Number(decoded.mintDecimalsA ?? args.pool.tokenA.decimals);
        const decimalsB = Number(decoded.mintDecimalsB ?? args.pool.tokenB.decimals);
        const priceAtoB = getImpliedPriceFromSqrtPriceX64(decoded.sqrtPriceX64, decimalsA, decimalsB);
        return priceForHop({
            inputMint: args.inputMint,
            outputMint: args.outputMint,
            mintA,
            mintB,
            priceAtoB,
        });
    } catch {
        return null;
    }
}

function getOrcaPrice(args: {
    pool: PoolInfo;
    poolAccount: PoolAccountSnapshot;
    inputMint: string;
    outputMint: string;
}): Decimal | null {
    try {
        const accountInfo = {
            data: args.poolAccount.data,
            executable: false,
            owner: ORCA_WHIRLPOOL_PROGRAM_PUBKEY,
            lamports: 0,
        };
        const whirlpoolData = ParsableWhirlpool.parse(new PublicKey(args.pool.id), accountInfo);
        if (!whirlpoolData) return null;

        const mintA = whirlpoolData.tokenMintA.toBase58();
        const mintB = whirlpoolData.tokenMintB.toBase58();
        const decimalsA = args.pool.tokenA.decimals;
        const decimalsB = args.pool.tokenB.decimals;
        const priceAtoB = getImpliedPriceFromSqrtPriceX64(whirlpoolData.sqrtPrice, decimalsA, decimalsB);
        return priceForHop({
            inputMint: args.inputMint,
            outputMint: args.outputMint,
            mintA,
            mintB,
            priceAtoB,
        });
    } catch {
        return null;
    }
}

function getRaydiumCpmmPrice(args: {
    pool: PoolInfo;
    poolAccount: PoolAccountSnapshot;
    inputMint: string;
    outputMint: string;
    getAccountSnapshot: AccountSnapshotGetter;
    accountMaxAgeMs?: number;
}): Decimal | null {
    try {
        const decoded = CpmmPoolInfoLayout.decode(args.poolAccount.data);
        const mintA = decoded.mintA.toBase58();
        const mintB = decoded.mintB.toBase58();
        const decimalsA = Number(decoded.mintDecimalA ?? args.pool.tokenA.decimals);
        const decimalsB = Number(decoded.mintDecimalB ?? args.pool.tokenB.decimals);
        const priceAtoB = getPriceFromVaults({
            mintA,
            mintB,
            vaultA: decoded.vaultA,
            vaultB: decoded.vaultB,
            decimalsA,
            decimalsB,
            getAccountSnapshot: args.getAccountSnapshot,
            accountMaxAgeMs: args.accountMaxAgeMs,
        });
        if (!priceAtoB) return null;
        return priceForHop({
            inputMint: args.inputMint,
            outputMint: args.outputMint,
            mintA,
            mintB,
            priceAtoB,
        });
    } catch {
        return null;
    }
}

function getRaydiumStandardPrice(args: {
    pool: PoolInfo;
    poolAccount: PoolAccountSnapshot;
    inputMint: string;
    outputMint: string;
    getAccountSnapshot: AccountSnapshotGetter;
    accountMaxAgeMs?: number;
}): Decimal | null {
    try {
        const layout = args.poolAccount.data.length === liquidityStateV5Layout.span
            ? liquidityStateV5Layout
            : args.poolAccount.data.length === liquidityStateV4Layout.span
                ? liquidityStateV4Layout
                : null;
        if (!layout) return null;
        const decoded = layout.decode(args.poolAccount.data) as {
            baseMint: PublicKey;
            quoteMint: PublicKey;
            baseVault: PublicKey;
            quoteVault: PublicKey;
            baseDecimal: BN;
            quoteDecimal: BN;
        };
        const mintA = decoded.baseMint.toBase58();
        const mintB = decoded.quoteMint.toBase58();
        const baseDecimals = Number(asDecimal(decoded.baseDecimal).toString());
        const quoteDecimals = Number(asDecimal(decoded.quoteDecimal).toString());
        const decimalsA = Number.isFinite(baseDecimals) ? baseDecimals : args.pool.tokenA.decimals;
        const decimalsB = Number.isFinite(quoteDecimals) ? quoteDecimals : args.pool.tokenB.decimals;
        const priceAtoB = getPriceFromVaults({
            mintA,
            mintB,
            vaultA: decoded.baseVault,
            vaultB: decoded.quoteVault,
            decimalsA,
            decimalsB,
            getAccountSnapshot: args.getAccountSnapshot,
            accountMaxAgeMs: args.accountMaxAgeMs,
        });
        if (!priceAtoB) return null;
        return priceForHop({
            inputMint: args.inputMint,
            outputMint: args.outputMint,
            mintA,
            mintB,
            priceAtoB,
        });
    } catch {
        return null;
    }
}

export function getPoolImpliedPrice(args: {
    adapterName: string;
    pool: PoolInfo;
    poolAccount: PoolAccountSnapshot | null;
    inputMint: string;
    outputMint: string;
    getAccountSnapshot: AccountSnapshotGetter;
    accountMaxAgeMs?: number;
}): Decimal | null {
    if (!args.poolAccount) return null;
    const poolAccount = args.poolAccount;

    if (args.adapterName === 'Raydium') {
        if (args.pool.type === 'Concentrated') {
            return getRaydiumClmmPrice({ ...args, poolAccount });
        }
        if (args.pool.type === 'Cpmm') {
            return getRaydiumCpmmPrice({ ...args, poolAccount });
        }
        return getRaydiumStandardPrice({ ...args, poolAccount });
    }

    if (args.adapterName === 'Orca') {
        return getOrcaPrice({ ...args, poolAccount });
    }

    return null;
}

export function calculateTheoreticalEdge(prices: Decimal[]): Decimal {
    let impliedReturn = new Decimal(1);
    for (const price of prices) {
        impliedReturn = impliedReturn.mul(price);
    }
    return impliedReturn.sub(1);
}
