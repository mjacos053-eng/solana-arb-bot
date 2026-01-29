import { AMM_V4, AMM_STABLE, DEVNET_PROGRAM_ID, CREATE_CPMM_POOL_PROGRAM } from '@raydium-io/raydium-sdk-v2'
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { SimulateSwapResult, Token } from './types';
export function logMemoryUsage() {
    const used = process.memoryUsage();
    const toMB = (bytes: number) => (bytes / 1024 / 1024).toFixed(2);

    console.log(`🧠 Память:
  RSS: ${toMB(used.rss)} MB
  Heap Total: ${toMB(used.heapTotal)} MB
  Heap Used: ${toMB(used.heapUsed)} MB
  External: ${toMB(used.external)} MB
  Array Buffers: ${toMB(used.arrayBuffers)} MB
`);
}

export function shuffleArray<T>(array: T[]): T[] {
    const shuffled = [...array]; // не мутируем оригинал
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
}

export function sleep(ms: number) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

export function isExecutionQuiet(): boolean {
    const value = process.env.EXECUTION_QUIET;
    if (!value) return false;
    const normalized = value.trim().toLowerCase();
    return ['1', 'true', 'yes', 'y', 'on'].includes(normalized);
}

const VALID_PROGRAM_ID = new Set([
    AMM_V4.toBase58(),
    AMM_STABLE.toBase58(),
    DEVNET_PROGRAM_ID.AmmV4.toBase58(),
    DEVNET_PROGRAM_ID.AmmStable.toBase58(),
    CREATE_CPMM_POOL_PROGRAM.toBase58(), // CPMM (Constant Product AMM)
])

export const isValidAmm = (id: string) => VALID_PROGRAM_ID.has(id)

export function calculateExecutionPriceRelativeTo(
    amountIn: BN,
    amountOut: BN,
    inputDecimals: number,
    outputDecimals: number,
    inputMint: string,
    outputMint: string,
    referenceMint: string // напр. WSOL
): BN {
    const inDecimal = new Decimal(amountIn.toString()).div(new Decimal(10).pow(inputDecimals));
    const outDecimal = new Decimal(amountOut.toString()).div(new Decimal(10).pow(outputDecimals));
    let price = outDecimal.div(inDecimal); // по умолчанию: out / in

    // 🧭 Если WSOL был в output — инвертируем
    if (outputMint === referenceMint) {
        price = new Decimal(1).div(price);
    }

    return new BN(price.mul(1e9).toFixed(0));
}

export function simulateSwapByPrice(args: {
    amountIn: BN;
    inputMint: string;
    tokenA: Token;
    tokenB: Token;
    price: number;
    feeBps: number;
}): SimulateSwapResult {
    const { amountIn, inputMint, tokenA, tokenB, price, feeBps } = args;
    if (!price || price <= 0) {
        return {
            expectedOut: new BN(0),
            executionPrice: new BN(0),
            feeAmount: new BN(0),
        };
    }

    const feeRate = new Decimal(feeBps).div(10000);
    const isInputA = inputMint === tokenA.address;

    const inputDecimals = isInputA ? tokenA.decimals : tokenB.decimals;
    const outputDecimals = isInputA ? tokenB.decimals : tokenA.decimals;

    const amountInDecimal = new Decimal(amountIn.toString()).div(new Decimal(10).pow(inputDecimals));
    const priceDecimal = new Decimal(price);

    const rawOutDecimal = isInputA
        ? amountInDecimal.mul(priceDecimal)
        : amountInDecimal.div(priceDecimal);

    const outDecimal = rawOutDecimal.mul(new Decimal(1).minus(feeRate));
    const outAmount = new BN(outDecimal.mul(new Decimal(10).pow(outputDecimals)).toFixed(0));

    const feeAmount = new BN(amountInDecimal.mul(feeRate).mul(new Decimal(10).pow(inputDecimals)).toFixed(0));
    const executionPriceDecimal = isInputA ? priceDecimal : new Decimal(1).div(priceDecimal);
    const executionPrice = new BN(executionPriceDecimal.mul(1e9).toFixed(0));

    return {
        expectedOut: outAmount,
        executionPrice,
        feeAmount,
    };
}

type OrderbookLevel = { price: number; size: number };

export function simulateSwapByOrderbook(args: {
    amountIn: BN;
    inputMint: string;
    tokenA: Token;
    tokenB: Token;
    bids: OrderbookLevel[];
    asks: OrderbookLevel[];
    feeBps: number;
}): SimulateSwapResult {
    const { amountIn, inputMint, tokenA, tokenB, bids, asks, feeBps } = args;
    const feeRate = new Decimal(feeBps).div(10000);
    const isInputA = inputMint === tokenA.address;

    const inputDecimals = isInputA ? tokenA.decimals : tokenB.decimals;
    const outputDecimals = isInputA ? tokenB.decimals : tokenA.decimals;
    const amountInDecimal = new Decimal(amountIn.toString()).div(new Decimal(10).pow(inputDecimals));

    if (!amountInDecimal || amountInDecimal.lte(0)) {
        return { expectedOut: new BN(0), executionPrice: new BN(0), feeAmount: new BN(0) };
    }

    const levels = isInputA ? bids : asks;
    if (!levels || levels.length === 0) {
        return { expectedOut: new BN(0), executionPrice: new BN(0), feeAmount: new BN(0) };
    }

    let remaining = amountInDecimal;
    let outDecimal = new Decimal(0);

    for (const level of levels) {
        const price = new Decimal(level.price);
        const size = new Decimal(level.size);
        if (price.lte(0) || size.lte(0)) continue;

        if (isInputA) {
            const baseToSell = Decimal.min(size, remaining);
            outDecimal = outDecimal.add(baseToSell.mul(price));
            remaining = remaining.sub(baseToSell);
        } else {
            const costForLevel = size.mul(price);
            if (remaining.gte(costForLevel)) {
                outDecimal = outDecimal.add(size);
                remaining = remaining.sub(costForLevel);
            } else {
                outDecimal = outDecimal.add(remaining.div(price));
                remaining = new Decimal(0);
                break;
            }
        }

        if (remaining.lte(0)) break;
    }

    const minRemaining = new Decimal('0.000000000001');
    if (remaining.gt(minRemaining)) {
        return { expectedOut: new BN(0), executionPrice: new BN(0), feeAmount: new BN(0) };
    }

    const outAfterFee = outDecimal.mul(new Decimal(1).minus(feeRate));
    const outAmount = new BN(outAfterFee.mul(new Decimal(10).pow(outputDecimals)).floor().toFixed(0));

    const executionPriceDecimal = outDecimal.div(amountInDecimal);
    const executionPrice = new BN(executionPriceDecimal.mul(1e9).floor().toFixed(0));

    const feeAmount = new BN(
        amountInDecimal.mul(feeRate).mul(new Decimal(10).pow(inputDecimals)).floor().toFixed(0)
    );

    return {
        expectedOut: outAmount,
        executionPrice,
        feeAmount,
    };
}
