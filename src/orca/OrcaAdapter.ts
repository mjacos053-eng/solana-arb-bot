import { DexAdapter } from "../DexAdapter"
import BN from 'bn.js';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from "../types";
import { isExecutionQuiet } from '../utils';
import { loadOrcaPools } from "./orcaPoolsLoader";
import invariant from "tiny-invariant";
import {
    swapQuoteByInputToken,
    WhirlpoolClient,
    WhirlpoolAccountFetcherInterface,
    buildDefaultAccountFetcher,
    buildWhirlpoolClient,
    WhirlpoolContext,
    WhirlpoolAccountFetcher,
    swapQuoteWithParams,
    UseFallbackTickArray,
    Whirlpool,
    WhirlpoolAccountFetchOptions,
    SwapQuoteParam,
    PoolUtil,
    SwapDirection,
    SwapUtils,
    TokenExtensionUtil,
    IGNORE_CACHE,
    NO_TOKEN_EXTENSION_CONTEXT,
    OracleData,
    TickArray,
    TICK_ARRAY_SIZE
} from '@orca-so/whirlpools-sdk';
import { ParsableWhirlpool } from '@orca-so/whirlpools-sdk/dist/network/public/parsing';
import { AccountInfo, Connection, Keypair, PublicKey, Transaction, VersionedTransaction, TransactionInstruction } from '@solana/web3.js';
import { Address, AddressUtil, Percentage } from '@orca-so/common-sdk';
import Decimal from "decimal.js";
import { ORCA_WHIRLPOOL_PROGRAM_ID, ORCA_WHIRLPOOL_PROGRAM_PUBKEY } from './constants';
import { parseNumberEnv } from '../utils/env';
import { createCachedConnection } from '../rpc/cachedConnection';

const POOL_ACCOUNT_CACHE_TTL_MS = parseNumberEnv(
    process.env.POOL_ACCOUNT_CACHE_TTL_MS,
    parseNumberEnv(process.env.POOL_STREAM_TTL_MS, 1000)
);

export class OrcaAdapter extends DexAdapter {
    public name = 'Orca'
    private connection: Connection | null = null;
    private cachedConnection: Connection | null = null;
    private prefetchConnection: Connection | null = null;
    private pools: PoolInfo[] = []
    private client?: WhirlpoolClient;
    private prefetchClient?: WhirlpoolClient;
    private initializedPromise: Promise<void> | null = null;

    constructor() {
        super();
    }

    public async init(apiUrl: string): Promise<void> {
        const connection = new Connection(apiUrl, 'processed');
        if (this.initializedPromise) {
            return this.initializedPromise;
        }

        this.initializedPromise = (async () => {
            try {
                this.connection = connection;
                this.cachedConnection = createCachedConnection(connection, { fallbackToRpc: false });
                this.prefetchConnection = createCachedConnection(connection, { fallbackToRpc: true });

                const dummyWallet = {
                    publicKey: Keypair.generate().publicKey,
                    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T): Promise<T> => tx,
                    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> => txs,
                };

                const fetcher: WhirlpoolAccountFetcher = await buildDefaultAccountFetcher(this.cachedConnection);
                const prefetchFetcher: WhirlpoolAccountFetcher = await buildDefaultAccountFetcher(this.prefetchConnection);

                const ctx = WhirlpoolContext.from(this.cachedConnection, dummyWallet, ORCA_WHIRLPOOL_PROGRAM_PUBKEY, fetcher);
                const prefetchCtx = WhirlpoolContext.from(this.prefetchConnection, dummyWallet, ORCA_WHIRLPOOL_PROGRAM_PUBKEY, prefetchFetcher);
                this.client = buildWhirlpoolClient(ctx);
                this.prefetchClient = buildWhirlpoolClient(prefetchCtx);
                console.log('Orca Whirlpool client initialized successfully.');
            } catch (error) {
                console.error('Failed to initialize Orca Whirlpool client:', error);
                this.initializedPromise = null;
                throw error;
            }
        })();

        return this.initializedPromise;
    }

    public async getClient(allowRpc = false): Promise<WhirlpoolClient> {
        if (!this.connection || !this.client || !this.initializedPromise) {
            throw new Error('Orca client has not been initialized. Call init() first with a Connection object.');
        }
        await this.initializedPromise;
        if (allowRpc && this.prefetchClient) {
            return this.prefetchClient;
        }
        return this.client;
    }

    public async loadAllPools() {
        this.pools = await loadOrcaPools();
    }

    public getAllPools() {
        return this.pools
    }

    public async prepareSwapContext(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
        poolAccount?: PoolAccountSnapshot | null;
        allowRpc?: boolean;
    }): Promise<any> {
        try {
            const poolAddress = new PublicKey(args.poolId);
            const client = await this.getClient(!!args.allowRpc);

            const fetcher: WhirlpoolAccountFetcherInterface = client.getFetcher();
            if (args.poolAccount?.data && typeof (fetcher as any).populateCache === 'function') {
                const accountInfo: AccountInfo<Buffer> = {
                    data: args.poolAccount.data,
                    executable: false,
                    owner: ORCA_WHIRLPOOL_PROGRAM_PUBKEY,
                    lamports: 0,
                };
                const parsed = ParsableWhirlpool.parse(poolAddress, accountInfo);
                if (parsed) {
                    const cacheMap = new Map<string, typeof parsed>([[poolAddress.toBase58(), parsed]]);
                    (fetcher as any).populateCache(cacheMap, ParsableWhirlpool, args.poolAccount.updatedAt ?? Date.now());
                }
            }

            const maxAge = args.poolAccount ? POOL_ACCOUNT_CACHE_TTL_MS : 0;
            const whirlpool = await client.getPool(poolAddress, { maxAge });

            if (!whirlpool) {
                // Pool not found - skip silently (common for inactive pools)
                return null;
            }

            const inputTokenMint = new PublicKey(args.inputMint);

            const params = await this.swapQuoteByToken(
                whirlpool,
                inputTokenMint,
                args.amountIn,
                true,
                UseFallbackTickArray.Never,
                ORCA_WHIRLPOOL_PROGRAM_ID,
                fetcher,
            );

            return {
                params,
                whirlpool,
                fetcher,
                slippageTolerance: Percentage.fromFraction(1, 100),
            };
        } catch (e: any) {
            const msg = e.message || String(e);

            // Only log if it's not a common "account not found" error
            if (!isExecutionQuiet() &&
                !msg.includes('Unable to fetch') &&
                !msg.includes('not found')) {
                console.warn(`❌ prepareSwapContext error (Orca) for pool ${args.poolId}: ${msg}`);
            }
            return null;
        }
    }

    public simulateWithContext(
        context: any,
        poolId: string,
        inputMint: string,
        amountIn: BN,
        typePool?: string,
    ): SimulateSwapResult {
        try {

            const { params, whirlpool, slippageTolerance } = context;
            params.tokenAmount = amountIn;
            const needsTokenExtensionFallback = !params.tokenExtensionCtx?.tokenMintWithProgramA ||
                !params.tokenExtensionCtx?.tokenMintWithProgramB ||
                params.tokenExtensionCtx?.tokenMintWithProgramA?.tlvData == null ||
                params.tokenExtensionCtx?.tokenMintWithProgramB?.tlvData == null;
            if (needsTokenExtensionFallback) {
                params.tokenExtensionCtx = NO_TOKEN_EXTENSION_CONTEXT;
            }

            let swapQuote;
            try {
                swapQuote = swapQuoteWithParams(params, slippageTolerance);
            } catch (error: any) {
                const msg = error?.message || String(error);
                if (msg.includes('tlvData')) {
                    if (!isExecutionQuiet()) {
                        console.warn('⚠️ Orca token extension context invalid; retrying with fallback');
                    }
                    params.tokenExtensionCtx = NO_TOKEN_EXTENSION_CONTEXT;
                    swapQuote = swapQuoteWithParams(params, slippageTolerance);
                } else {
                    throw error;
                }
            }

            const tokenA = whirlpool.getTokenAInfo();
            const tokenB = whirlpool.getTokenBInfo();
            const isInputA = tokenA.mint.equals(new PublicKey(inputMint));

            const inputDecimals = isInputA ? tokenA.decimals : tokenB.decimals;
            const outputDecimals = isInputA ? tokenB.decimals : tokenA.decimals;

            const amountInDecimal = new Decimal(swapQuote.estimatedAmountIn.toString()).div(new Decimal(10).pow(inputDecimals));
            const amountOutDecimal = new Decimal(swapQuote.estimatedAmountOut.toString()).div(new Decimal(10).pow(outputDecimals));
            const rawPrice = amountOutDecimal.div(amountInDecimal);

            const executionPriceDecimal = isInputA
                ? rawPrice
                : new Decimal(1).div(rawPrice);

            const multiplied = executionPriceDecimal.mul(1e9);
            const fixed = multiplied.toFixed(0);

            const executionPriceBN = new BN(fixed);
            const sqrtPrice = whirlpool.getData().sqrtPrice;

            return {
                expectedOut: swapQuote.estimatedAmountOut,
                executionPrice: executionPriceBN,
                feeAmount: swapQuote.estimatedFeeAmount,
                sqrtPrice,
            };
        } catch (e: any) {
            const msg = e.message || String(e);
            // Log for debugging (skip common tick array errors)
            if (!isExecutionQuiet() &&
                !msg.includes('traversed too many arrays') &&
                !msg.includes('Out of bounds')) {
                console.warn(`⚠️ simulateWithContext error (Orca): ${msg.slice(0, 100)}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }

    public async simulateSwap(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
    }): Promise<SimulateSwapResult> {
        try {
            const poolAddress = new PublicKey(args.poolId);
            const client = await this.getClient();
            const whirlpool = await client.getPool(poolAddress, { maxAge: 0 });
            if (!whirlpool) throw new Error('Pool not found');

            const fetcher: WhirlpoolAccountFetcherInterface = client.getFetcher();

            const swapQuote = await swapQuoteByInputToken(
                whirlpool,
                new PublicKey(args.inputMint),
                args.amountIn,
                Percentage.fromFraction(1, 100),
                ORCA_WHIRLPOOL_PROGRAM_ID,
                fetcher
            );

            const tokenA = whirlpool.getTokenAInfo();
            const tokenB = whirlpool.getTokenBInfo();
            const isInputA = tokenA.mint.equals(new PublicKey(args.inputMint));

            const inputDecimals = isInputA ? tokenA.decimals : tokenB.decimals;
            const outputDecimals = isInputA ? tokenB.decimals : tokenA.decimals;

            const amountInDecimal = new Decimal(swapQuote.estimatedAmountIn.toString()).div(new Decimal(10).pow(inputDecimals));
            const amountOutDecimal = new Decimal(swapQuote.estimatedAmountOut.toString()).div(new Decimal(10).pow(outputDecimals));

            const rawPrice = amountOutDecimal.div(amountInDecimal);

            const executionPriceDecimal = isInputA
                ? rawPrice
                : new Decimal(1).div(rawPrice);

            const executionPriceBN = new BN(executionPriceDecimal.mul(1e9).toFixed(0));
            const sqrtPrice = whirlpool.getData().sqrtPrice;

            return {
                expectedOut: swapQuote.estimatedAmountOut,
                executionPrice: executionPriceBN,
                feeAmount: swapQuote.estimatedFeeAmount,
                sqrtPrice,
            };

        } catch (e: any) {
            if (!isExecutionQuiet()) {
                console.warn(`❌ simulateSwap error (Orca): ${e.message}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }

    private async swapQuoteByToken(
        whirlpool: Whirlpool,
        inputTokenMint: Address,
        tokenAmount: BN,
        amountSpecifiedIsInput: boolean,
        useFallbackTickArray: UseFallbackTickArray,
        programId: Address,
        fetcher: WhirlpoolAccountFetcherInterface,
        opts?: WhirlpoolAccountFetchOptions,
        timestampInSeconds?: BN,
    ): Promise<SwapQuoteParam> {
        // If we use whirlpool.getData() here, quote will not be the latest even if opts is IGNORE_CACHE
        const whirlpoolData = await fetcher.getPool(whirlpool.getAddress(), opts);
        invariant(!!whirlpoolData, "Whirlpool data not found");

        const swapMintKey = AddressUtil.toPubKey(inputTokenMint);
        const swapTokenType = PoolUtil.getTokenType(whirlpoolData, swapMintKey);
        invariant(
            !!swapTokenType,
            "swapTokenMint does not match any tokens on this pool",
        );

        const aToB =
            SwapUtils.getSwapDirection(
                whirlpoolData,
                swapMintKey,
                amountSpecifiedIsInput,
            ) === SwapDirection.AtoB;

        const tokenExtensionPromise = TokenExtensionUtil.buildTokenExtensionContext(
            fetcher,
            whirlpoolData,
            IGNORE_CACHE,
        ).catch((error: any) => {
            if (!isExecutionQuiet()) {
                console.warn(`⚠️ token extension context error (Orca): ${error?.message || String(error)}`);
            }
            return NO_TOKEN_EXTENSION_CONTEXT;
        });

        const [tickArrays, tokenExtensionCtxRaw, oracleData] = await Promise.all([
            SwapUtils.getTickArrays(
                whirlpoolData.tickCurrentIndex,
                whirlpoolData.tickSpacing,
                aToB,
                AddressUtil.toPubKey(programId),
                whirlpool.getAddress(),
                fetcher,
                opts,
            ),
            tokenExtensionPromise,
            this.getOracleData(whirlpool, programId, fetcher, opts),
        ]);

        const needsTokenExtensionFallback = !tokenExtensionCtxRaw?.tokenMintWithProgramA ||
            !tokenExtensionCtxRaw?.tokenMintWithProgramB ||
            tokenExtensionCtxRaw?.tokenMintWithProgramA?.tlvData == null ||
            tokenExtensionCtxRaw?.tokenMintWithProgramB?.tlvData == null;

        const tokenExtensionCtx = needsTokenExtensionFallback
            ? {
                ...NO_TOKEN_EXTENSION_CONTEXT,
                currentEpoch: tokenExtensionCtxRaw?.currentEpoch ?? NO_TOKEN_EXTENSION_CONTEXT.currentEpoch,
            }
            : tokenExtensionCtxRaw;

        const fallbackTickArray = this.getFallbackTickArray(
            useFallbackTickArray,
            tickArrays,
            aToB,
            whirlpool,
            programId,
        );

        return {
            whirlpoolData,
            tokenAmount,
            aToB,
            amountSpecifiedIsInput,
            sqrtPriceLimit: SwapUtils.getDefaultSqrtPriceLimit(aToB),
            otherAmountThreshold: SwapUtils.getDefaultOtherAmountThreshold(
                amountSpecifiedIsInput,
            ),
            tickArrays,
            tokenExtensionCtx,
            fallbackTickArray,
            timestampInSeconds,
            oracleData,
        };
    }

    private async getOracleData(
        whirlpool: Whirlpool,
        programId: Address,
        fetcher: WhirlpoolAccountFetcherInterface,
        opts?: WhirlpoolAccountFetchOptions,
    ): Promise<OracleData | null> {
        if (!PoolUtil.isInitializedWithAdaptiveFee(whirlpool.getData())) {
            return null;
        }
        return SwapUtils.getOracle(
            AddressUtil.toPubKey(programId),
            whirlpool.getAddress(),
            fetcher,
            opts,
        );
    }

    private getFallbackTickArray(
        useFallbackTickArray: UseFallbackTickArray,
        tickArrays: TickArray[],
        aToB: boolean,
        whirlpool: Whirlpool,
        programId: Address,
    ): PublicKey | undefined {
        if (useFallbackTickArray === UseFallbackTickArray.Never) {
            return undefined;
        }

        const fallbackTickArray = SwapUtils.getFallbackTickArrayPublicKey(
            tickArrays,
            whirlpool.getData().tickSpacing,
            aToB,
            AddressUtil.toPubKey(programId),
            whirlpool.getAddress(),
        );

        if (
            useFallbackTickArray === UseFallbackTickArray.Always ||
            !fallbackTickArray
        ) {
            return fallbackTickArray;
        }

        invariant(
            useFallbackTickArray === UseFallbackTickArray.Situational,
            `Unexpected UseFallbackTickArray value: ${useFallbackTickArray}`,
        );

        const ticksInArray = whirlpool.getData().tickSpacing * TICK_ARRAY_SIZE;
        const tickCurrentIndex = whirlpool.getData().tickCurrentIndex;
        if (aToB) {
            // A to B (direction is right to left): [    ta2     ][    ta1     ][    ta0  ===]
            // if tickCurrentIndex is within the rightmost quarter of ta0, use fallbackTickArray
            const threshold = tickArrays[0].startTickIndex + (ticksInArray / 4) * 3;
            return tickCurrentIndex >= threshold ? fallbackTickArray : undefined;
        } else {
            // B to A (direction is left to right): [=== ta0     ][    ta1     ][    ta2     ]
            // if tickCurrentIndex is within the leftmost quarter of ta0, use fallbackTickArray
            const threshold = tickArrays[0].startTickIndex + ticksInArray / 4;
            return tickCurrentIndex <= threshold ? fallbackTickArray : undefined;
        }
    }

    public async buildSwapInstructions(args: {
        poolId: string;
        inputMint: string;
        outputMint: string;
        amountIn: BN;
        minAmountOut: BN;
        userPublicKey: PublicKey;
        typePool?: string;
    }): Promise<TransactionInstruction[]> {
        const { poolId, inputMint, amountIn, minAmountOut, userPublicKey } = args;

        try {
            const client = await this.getClient();
            const whirlpool = await client.getPool(poolId);
            const whirlpoolData = whirlpool.getData();

            const aToB = whirlpoolData.tokenMintA.toString() === inputMint;

            const quote = await swapQuoteByInputToken(
                whirlpool,
                aToB ? whirlpoolData.tokenMintA : whirlpoolData.tokenMintB,
                amountIn,
                Percentage.fromFraction(5, 1000), // 0.5% slippage
                ORCA_WHIRLPOOL_PROGRAM_ID,
                client.getFetcher(),
                IGNORE_CACHE,
            );

            // Verify quote meets minimum output requirement
            if (quote.estimatedAmountOut.lt(minAmountOut)) {
                throw new Error(`Quote output ${quote.estimatedAmountOut.toString()} below minimum ${minAmountOut.toString()}`);
            }

            const builder = await whirlpool.swap(quote, userPublicKey);
            const compressed = builder.compressIx(false);

            return compressed.instructions;

        } catch (e: any) {
            console.error(`❌ Error buildSwapInstructions (Orca): ${poolId} ${e.message}`);
            throw e;
        }
    }
}
