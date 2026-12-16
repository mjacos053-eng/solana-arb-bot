import BN from 'bn.js';
import bs58 from 'bs58';
import {
    AddressLookupTableAccount,
    AccountMeta,
    ComputeBudgetProgram,
    Connection,
    PublicKey,
    Signer,
    SystemProgram,
    TransactionInstruction,
    TransactionMessage,
    VersionedTransaction,
} from '@solana/web3.js';
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { DexAdapter } from '../DexAdapter';
import { PoolInfo, Route, RouteHop, SimulateSwapResult } from '../types';
import { owner } from '../raydium/config';
import { RaydiumAdapter } from '../raydium/RaydiumAdapter';
import { OrcaAdapter } from '../orca/OrcaAdapter';
import { MeteoraAdapter } from '../meteora/MeteoraAdapter';
import { PhoenixAdapter } from '../phoenix/PhoenixAdapter';
import { OpenbookAdapter } from '../openbook/OpenbookAdapter';
import { buildRouterHopPlan, RouterHopPlan } from './routerBuilder';
import { buildRouteTemplateFromPlans } from './txTemplateBuilder';
import { getRouteKey, TxTemplate } from './txTemplate';
import { getTemplate, isTxTemplateEnabled, setTemplate } from './txTemplateCache';
import { patchTemplateWithSwaps } from './txTemplatePatcher';
import { getExecutionConfig } from './config';
import { getCuEstimator, SwapCharacteristics } from './cuEstimator';
import { getTipCalculator } from './jitoTips';
import { cleanupActivityRecords, isCompetitiveRoute, recordRouteAttempt } from './competitiveRouteDetector';
import { collectWritableAccountsFromMetas } from './accountCollector';
import { getPriorityFeeCalculator } from './priorityFee';
import { ExecutionResult, RentAccountRecord } from './types';
import { prepareAltLookupTables } from './alt';
import { recordRentAccounts } from './rentRegistry';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import { getJitoExecutor } from '../jito/jitoExecutor';
import { getJitoConfig } from '../jito/jitoClient';
import { getLatestBlockhashCached } from '../rpc/blockhashCache';
import { broadcastRawTransaction, getBroadcastConnections } from './txBroadcast';
import { enqueuePendingTransaction } from './txMonitor';
import { getHeliusRebateConfig, sendRawTransactionViaHeliusRebate } from './heliusRebate';
import { getHeliusSenderConfig, pickHeliusSenderTipAccount, sendRawTransactionViaHeliusSender } from './heliusSender';
import {
    buildRouterDepositInstruction,
    buildRouterAssertDlmmStateInstruction,
    buildRouterAssertRaydiumClmmStateInstruction,
    buildRouterAssertWhirlpoolStateInstruction,
    buildRouterExecuteRouteInstruction,
    buildRouterWithdrawInstruction,
    deriveRouterConfigPda,
    RouterHop,
} from './arbRouter';
import { createCachedFetcher } from '../utils/staleWhileRevalidate';

let executionInFlight = false;

function instructionKey(ix: TransactionInstruction): string {
    const keys = ix.keys
        .map((key) => `${key.pubkey.toBase58()}:${key.isSigner ? '1' : '0'}:${key.isWritable ? '1' : '0'}`)
        .join('|');
    return `${ix.programId.toBase58()}|${ix.data.toString('base64')}|${keys}`;
}

function appendUnique(target: TransactionInstruction[], additions: TransactionInstruction[], seen: Set<string>): void {
    for (const ix of additions) {
        const key = instructionKey(ix);
        if (seen.has(key)) continue;
        seen.add(key);
        target.push(ix);
    }
}

function uniqueSigners(signers: Signer[]): Signer[] {
    const seen = new Set<string>();
    const unique: Signer[] = [];
    for (const signer of signers) {
        const key = signer.publicKey.toBase58();
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(signer);
    }
    return unique;
}

function dedupeRentAccounts(records: RentAccountRecord[]): RentAccountRecord[] {
    const unique = new Map<string, RentAccountRecord>();
    for (const record of records) {
        const key = record.address.toBase58();
        if (!unique.has(key)) {
            unique.set(key, record);
        }
    }
    return Array.from(unique.values());
}

function extractErrorText(error: any): string {
    const parts: string[] = [];
    if (error?.message) {
        parts.push(String(error.message));
    }
    if (Array.isArray(error?.logs)) {
        parts.push(...error.logs.map((line: unknown) => String(line)));
    }
    if (Array.isArray(error?.simulationResponse?.logs)) {
        parts.push(...error.simulationResponse.logs.map((line: unknown) => String(line)));
    }
    return parts.join('\n').toLowerCase();
}

function resolvePriorityFeeRpcUrl(connection: Connection): string {
    if (process.env.PRIORITY_FEE_RPC_URL) return process.env.PRIORITY_FEE_RPC_URL;
    if (process.env.HELIUS_RPC_URL) return process.env.HELIUS_RPC_URL;
    if (process.env.HELIUS_API_KEY) {
        return `https://mainnet.helius-rpc.com/?api-key=${process.env.HELIUS_API_KEY}`;
    }
    return connection.rpcEndpoint;
}

function clampPriorityFee(args: { value: number; fallback: number }): number {
    const base = Number.isFinite(args.value) ? args.value : args.fallback;
    const multiplier = Number.isFinite(PRIORITY_FEE_MULTIPLIER) ? Math.max(1, PRIORITY_FEE_MULTIPLIER) : 1;
    let adjusted = Math.ceil(base * multiplier);
    const minFee = Math.max(0, PRIORITY_FEE_MIN_MICROLAMPORTS, args.fallback);
    adjusted = Math.max(adjusted, minFee);
    if (PRIORITY_FEE_MAX_MICROLAMPORTS > 0) {
        adjusted = Math.min(PRIORITY_FEE_MAX_MICROLAMPORTS, adjusted);
    }
    return adjusted;
}

function clampPriorityFeeBounds(args: { value: number; fallback: number }): number {
    const base = Number.isFinite(args.value) ? args.value : args.fallback;
    let adjusted = Math.ceil(base);
    const minFee = Math.max(0, PRIORITY_FEE_MIN_MICROLAMPORTS, args.fallback);
    adjusted = Math.max(adjusted, minFee);
    if (PRIORITY_FEE_MAX_MICROLAMPORTS > 0) {
        adjusted = Math.min(PRIORITY_FEE_MAX_MICROLAMPORTS, adjusted);
    }
    return adjusted;
}

async function fetchPriorityFeeEstimate(args: PriorityFeeRequest): Promise<number> {
    const now = Date.now();
    const rpcUrl = resolvePriorityFeeRpcUrl(args.connection);
    const payload = {
        jsonrpc: '2.0',
        id: now.toString(),
        method: 'getPriorityFeeEstimate',
        params: [
            {
                transaction: bs58.encode(args.transaction.serialize()),
                options: { recommended: true },
            },
        ],
    };

    const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
    });
    const json = await response.json() as { result?: { priorityFeeEstimate?: number } };
    const estimate = json?.result?.priorityFeeEstimate;
    if (typeof estimate !== 'number' || !Number.isFinite(estimate)) {
        throw new Error('priority fee estimate missing');
    }
    return estimate;
}

async function getRecommendedPriorityFeeMicroLamports(args: {
    connection: Connection;
    transaction: VersionedTransaction;
    fallbackMicroLamports: number;
}): Promise<{ microLamports: number; source: 'cache' | 'helius' | 'fallback' }> {
    const snapshot = priorityFeeCache.snapshot();
    const hadCache = PRIORITY_FEE_CACHE_TTL_MS > 0 && snapshot.value !== null;
    priorityFeeRequest = { connection: args.connection, transaction: args.transaction };

    try {
        const estimate = await priorityFeeCache.get();
        const microLamports = clampPriorityFee({ value: estimate, fallback: args.fallbackMicroLamports });
        return { microLamports, source: hadCache ? 'cache' : 'helius' };
    } catch (error: any) {
        const message = error?.message ? String(error.message) : String(error);
        console.warn(`⚠️ [PriorityFee] Estimate failed: ${message}`);
        return { microLamports: args.fallbackMicroLamports, source: 'fallback' };
    } finally {
        priorityFeeRequest = null;
    }
}

async function estimateComputeUnitLimit(args: {
    connection: Connection;
    instructions: TransactionInstruction[];
    lookupTables: AddressLookupTableAccount[];
    signers: Signer[];
    blockhash: string;
    maxUnits: number;
}): Promise<{ units: number | null; consumed?: number; err?: string; logs?: string }> {
    const limit = Math.max(1_000, args.maxUnits);
    const computeIx = ComputeBudgetProgram.setComputeUnitLimit({ units: limit });
    const message = new TransactionMessage({
        payerKey: args.signers[0].publicKey,
        recentBlockhash: args.blockhash,
        instructions: [computeIx, ...args.instructions],
    }).compileToV0Message(args.lookupTables);
    const tx = new VersionedTransaction(message);
    tx.sign(args.signers);

    const result = await args.connection.simulateTransaction(tx, {
        replaceRecentBlockhash: true,
        sigVerify: false,
        commitment: 'processed',
    });

    if (result.value.err) {
        const errText = JSON.stringify(result.value.err);
        const logs = result.value.logs?.slice(-10).join('\n');
        return { units: null, err: errText, logs };
    }

    const consumed = result.value.unitsConsumed;
    if (typeof consumed !== 'number' || !Number.isFinite(consumed)) {
        return { units: null, err: 'missing unitsConsumed' };
    }

    const buffer = Number.isFinite(COMPUTE_UNIT_BUFFER_MULTIPLIER)
        ? Math.max(1, COMPUTE_UNIT_BUFFER_MULTIPLIER)
        : 1;
    const computed = Math.ceil(consumed * buffer);
    const units = Math.min(limit, Math.max(1_000, computed));

    return { units, consumed };
}

const EXECUTION_MAX_TOTAL_TIME_MS = parseNumberEnv(process.env.EXECUTION_MAX_TOTAL_TIME_MS, 3000);
const PRE_SUBMIT_SIMULATE = parseBoolEnv(process.env.PRE_SUBMIT_SIMULATE, true);
const JITO_SIMULATE_BUNDLE = parseBoolEnv(process.env.JITO_SIMULATE_BUNDLE, false);
const PRE_SUBMIT_PROFIT_BUFFER_LAMPORTS = parseNumberEnv(process.env.PRE_SUBMIT_PROFIT_BUFFER_LAMPORTS, 0);
const CU_ESTIMATION_ENABLED = parseBoolEnv(process.env.CU_ESTIMATION_ENABLED, false);
const EXECUTION_DYNAMIC_COMPUTE_UNITS = parseBoolEnv(process.env.EXECUTION_DYNAMIC_COMPUTE_UNITS, true);
const EXECUTION_DYNAMIC_PRIORITY_FEE = parseBoolEnv(process.env.EXECUTION_DYNAMIC_PRIORITY_FEE, true);
const COMPUTE_UNIT_SIMULATION_LIMIT = Math.max(1_000, parseNumberEnv(process.env.COMPUTE_UNIT_SIMULATION_LIMIT, 1_400_000));
const COMPUTE_UNIT_BUFFER_MULTIPLIER = parseNumberEnv(process.env.COMPUTE_UNIT_BUFFER_MULTIPLIER, 1.1);
const PRIORITY_FEE_ACCOUNTS_ENABLED = parseBoolEnv(process.env.PRIORITY_FEE_ACCOUNTS_ENABLED, false);
const PRIORITY_FEE_CACHE_TTL_MS = parseNumberEnv(process.env.PRIORITY_FEE_CACHE_TTL_MS, 2000);
const PRIORITY_FEE_MULTIPLIER = parseNumberEnv(process.env.PRIORITY_FEE_MULTIPLIER, 1.1);
const PRIORITY_FEE_MIN_MICROLAMPORTS = parseNumberEnv(process.env.PRIORITY_FEE_MIN_MICROLAMPORTS, 0);
const PRIORITY_FEE_MAX_MICROLAMPORTS = parseNumberEnv(process.env.PRIORITY_FEE_MAX_MICROLAMPORTS, 0);
const GUARD_ENABLED = parseBoolEnv(process.env.GUARD_ENABLED, false);
const DLMM_GUARD_ENABLED = parseBoolEnv(process.env.DLMM_GUARD_ENABLED, true);
const DLMM_MAX_BIN_DEVIATION = Math.max(0, parseNumberEnv(process.env.DLMM_MAX_BIN_DEVIATION, 5));
const WHIRLPOOL_GUARD_ENABLED = parseBoolEnv(process.env.WHIRLPOOL_GUARD_ENABLED, true);
const WHIRLPOOL_MAX_DEVIATION_BPS = Math.max(0, parseNumberEnv(process.env.WHIRLPOOL_MAX_DEVIATION_BPS, 50));
const RAYDIUM_CLMM_GUARD_ENABLED = parseBoolEnv(process.env.RAYDIUM_CLMM_GUARD_ENABLED, true);
const RAYDIUM_CLMM_MAX_DEVIATION_BPS = Math.max(0, parseNumberEnv(process.env.RAYDIUM_CLMM_MAX_DEVIATION_BPS, 50));

type PriorityFeeRequest = {
    connection: Connection;
    transaction: VersionedTransaction;
};

let priorityFeeRequest: PriorityFeeRequest | null = null;

const priorityFeeCache = createCachedFetcher(
    PRIORITY_FEE_CACHE_TTL_MS,
    async () => {
        if (!priorityFeeRequest) {
            throw new Error('Priority fee request not configured');
        }
        return fetchPriorityFeeEstimate(priorityFeeRequest);
    },
    { name: 'priority-fee', debug: false }
);

function isNonFatalExecutionError(error: any): boolean {
    const text = extractErrorText(error);
    if (!text) return false;
    return (
        text.includes('insufficient funds') ||
        text.includes('arbitrage not profitable') ||
        text.includes('notprofitable') ||
        text.includes('not profitable')
    );
}

function extractOpenbookDetails(error: any): string | undefined {
    const debug = error?.openbookDebug;
    if (!debug || typeof debug !== 'object') return undefined;
    const fields = [
        'marketId',
        'side',
        'inputMint',
        'amountIn',
        'basePrice',
        'priceForOrder',
        'orderPriceLots',
        'orderSizeLots',
        'maxQuoteQuantity',
        'bestBid',
        'bestAsk',
        'skipReason',
    ];
    const parts = fields
        .map((key) => {
            const value = (debug as Record<string, unknown>)[key];
            if (value === undefined || value === null) return null;
            return `${key}=${value}`;
        })
        .filter((item): item is string => !!item);
    return parts.length ? `Openbook ${parts.join(', ')}` : undefined;
}

function formatSwapBuildFailure(stage: string, adapterName: string, error: any): { reason: string; details?: string } {
    const baseMessage = error?.message ? String(error.message) : 'unknown error';
    const details = extractOpenbookDetails(error);
    return {
        reason: `${stage} swap build failed (${adapterName}): ${baseMessage}`,
        details,
    };
}

function summarizeInstructions(instructions: TransactionInstruction[]): { instructionCount: number; uniqueKeys: number } {
    const uniqueKeys = new Set<string>();
    for (const ix of instructions) {
        uniqueKeys.add(ix.programId.toBase58());
        for (const key of ix.keys) {
            uniqueKeys.add(key.pubkey.toBase58());
        }
    }
    return { instructionCount: instructions.length, uniqueKeys: uniqueKeys.size };
}

function formatExecutionDetails(args: {
    stage: string;
    route: Route;
    instructionSummary?: { instructionCount: number; uniqueKeys: number } | null;
    lookupTableCount?: number | null;
    error?: any;
}): string {
    const parts: string[] = [];
    parts.push(`stage=${args.stage}`);
    const dexPath = args.route.hops.map((hop) => hop.dex).join('→') || 'unknown';
    parts.push(`dex=${dexPath}`);
    if (args.instructionSummary) {
        parts.push(`ix=${args.instructionSummary.instructionCount}`);
        parts.push(`keys=${args.instructionSummary.uniqueKeys}`);
    }
    if (args.lookupTableCount !== null && args.lookupTableCount !== undefined) {
        parts.push(`alts=${args.lookupTableCount}`);
    }
    const openbookDetails = extractOpenbookDetails(args.error);
    if (openbookDetails) {
        parts.push(openbookDetails);
    }
    return parts.join(', ');
}

function resolveDexCuType(hop: RouteHop, pool: PoolInfo): SwapCharacteristics['dexType'] {
    if (hop.dex === 'Meteora') return 'dlmm';
    if (hop.dex === 'Orca') return 'whirlpool';
    if (hop.dex === 'Raydium') {
        if (pool.type === 'Concentrated') return 'raydium_clmm';
        if (pool.type === 'Cpmm') return 'raydium_cpmm';
        return 'raydium_amm';
    }
    return 'raydium_amm';
}

async function resolveConnection(adapter: DexAdapter): Promise<Connection> {
    if (adapter instanceof RaydiumAdapter) {
        const raydium = await adapter.getRaydiumClient();
        return raydium.connection;
    }
    if (adapter instanceof OrcaAdapter) {
        const client = await adapter.getClient();
        return client.getContext().connection;
    }
    if (adapter instanceof MeteoraAdapter) {
        return adapter.getConnection();
    }
    if (adapter instanceof PhoenixAdapter) {
        return adapter.getConnection();
    }
    if (adapter instanceof OpenbookAdapter) {
        return adapter.getConnection();
    }
    throw new Error(`Unsupported adapter connection: ${adapter.name}`);
}

async function resolveRouteConnection(adapters: DexAdapter[]): Promise<Connection> {
    let lastError: Error | null = null;
    for (const adapter of adapters) {
        try {
            return await resolveConnection(adapter);
        } catch (error: any) {
            lastError = error instanceof Error ? error : new Error(String(error));
        }
    }
    throw lastError ?? new Error('Unable to resolve connection');
}

export async function executeAtomicArb(args: {
    route: Route;
    hopAdapters: DexAdapter[];
    hopPools: PoolInfo[];
    hopContexts?: any[];
    swapResults?: SimulateSwapResult[];
    amountIn: BN;
    baseMint: string;
    rpcUrl?: string; // Optional RPC URL for execution (defaults to adapter's RPC)
    scanStartTime?: number; // Time when scanner started (for stale check before submission)
    expectedProfitLamports?: number; // Optional profit from scanner (used for Jito tip)
}): Promise<ExecutionResult> {
    const executionStartTime = Date.now();
    const config = getExecutionConfig();
    if (!config.enabled) {
        return { attempted: false, submitted: false, reason: 'Execution disabled' };
    }

    if (!config.executeLifinity && args.route.hops.some((hop) => hop.dex === 'Lifinity')) {
        return { attempted: false, submitted: false, reason: 'Lifinity execution disabled' };
    }

    if (executionInFlight) {
        return { attempted: false, submitted: false, reason: 'Execution already in progress' };
    }

    executionInFlight = true;
    let stage = 'init';
    let instructionSummary: { instructionCount: number; uniqueKeys: number } | null = null;
    let lookupTableCount: number | null = null;

    const timings: { [key: string]: number } = {};
    let lastTimestamp = executionStartTime;

    const recordTiming = (label: string) => {
        const now = Date.now();
        timings[label] = now - lastTimestamp;
        lastTimestamp = now;
    };

    try {
        stage = 'resolve connection';
        // Use provided RPC URL or fall back to adapter's connection
        const connection = args.rpcUrl
            ? new Connection(args.rpcUrl, 'processed')
            : await resolveRouteConnection(args.hopAdapters);
        recordTiming('resolve_connection');

        const baseMint = new PublicKey(args.baseMint);
        const [configPda] = deriveRouterConfigPda(owner.publicKey);
        const ownerBaseAta = getAssociatedTokenAddressSync(baseMint, owner.publicKey, true, TOKEN_PROGRAM_ID);
        const vaultBaseAta = getAssociatedTokenAddressSync(baseMint, configPda, true, TOKEN_PROGRAM_ID);

        if (args.hopAdapters.length !== args.hopPools.length || args.hopAdapters.length !== args.route.hops.length) {
            return { attempted: true, submitted: false, reason: 'Route hop metadata mismatch', ignoreCircuitBreaker: true };
        }
        if (args.route.hops.length < 2 || args.route.hops.length > 3) {
            return { attempted: true, submitted: false, reason: 'Unsupported hop count', ignoreCircuitBreaker: true };
        }

        const hopPlans: RouterHopPlan[] = [];
        const useContexts = args.hopContexts && args.hopContexts.length === args.hopAdapters.length;
        const templateEnabled = isTxTemplateEnabled();
        const routeKey = getRouteKey(args.route);
        let template: TxTemplate | null = templateEnabled ? getTemplate(routeKey) : null;
        let hopInstructions: RouterHop[] = [];
        let remainingAccounts: AccountMeta[] = [];
        let executionExpectedOut: BN | null = null;
        let executionMinOut: BN | null = null;
        let usedTemplate = false;

        if (template && args.swapResults) {
            stage = 'patch template';
            const patched = patchTemplateWithSwaps({
                template,
                amountIn: args.amountIn,
                swapResults: args.swapResults,
                slippageBps: config.maxSlippageBps,
            });
            if (patched) {
                hopInstructions = patched.hops;
                remainingAccounts = template.remainingAccounts;
                executionExpectedOut = patched.expectedOuts[patched.expectedOuts.length - 1];
                executionMinOut = patched.minOuts[patched.minOuts.length - 1];
                usedTemplate = true;
                recordTiming('patch_template');
                if (!config.quiet) {
                    console.log(`🧩 [Template] Using cached template for route ${routeKey}`);
                }
            }
        }

        if (!usedTemplate) {
            for (let i = 0; i < args.hopAdapters.length; i++) {
                const adapter = args.hopAdapters[i];
                const pool = args.hopPools[i];
                const label = `Hop${i + 1}`;
                stage = `build hop${i + 1}`;
                try {
                    const plan = await buildRouterHopPlan({
                        adapter,
                        pool,
                        context: useContexts ? args.hopContexts?.[i] : undefined,
                        inputMint: i === 0 ? args.baseMint : hopPlans[i - 1].outputMint.toBase58(),
                        amountIn: i === 0 ? args.amountIn : hopPlans[i - 1].minOut,
                        hopAmountIn: i === 0 ? args.amountIn : new BN(0),
                        slippageBps: config.maxSlippageBps,
                        authority: configPda,
                        quiet: config.quiet,
                    });
                    recordTiming(`build_hop${i + 1}`);
                    if (plan.minOut.isZero()) {
                        return {
                            attempted: true,
                            submitted: false,
                            reason: `${label} minOut is zero (${adapter.name})`,
                            ignoreCircuitBreaker: true,
                        };
                    }
                    hopPlans.push(plan);
                } catch (error: any) {
                    const failure = formatSwapBuildFailure(label, adapter.name, error);
                    return { attempted: true, submitted: false, ignoreCircuitBreaker: true, ...failure };
                }
            }
            const lastPlan = hopPlans[hopPlans.length - 1];
            hopInstructions = hopPlans.map((plan) => plan.hop);
            remainingAccounts = hopPlans.flatMap((plan) => plan.accounts);
            executionExpectedOut = lastPlan.expectedOut;
            executionMinOut = lastPlan.minOut;

            if (templateEnabled) {
                const newTemplate = buildRouteTemplateFromPlans({ route: args.route, hopPlans });
                setTemplate(newTemplate);
                template = newTemplate;
            }
        }

        if (!executionExpectedOut || !executionMinOut) {
            return {
                attempted: true,
                submitted: false,
                reason: 'Missing execution quotes',
                ignoreCircuitBreaker: true,
            };
        }

        const routePoolIds = args.hopPools.map((pool) => pool.id);
        let cuEstimate: { estimate: number; withBuffer: number; bufferMultiplier: number } | null = null;
        let swapCharacteristics: SwapCharacteristics[] = [];
        if (CU_ESTIMATION_ENABLED && args.swapResults && args.swapResults.length === args.hopPools.length) {
            swapCharacteristics = args.swapResults.map((swap, index) => {
                const pool = args.hopPools[index];
                const hop = args.route.hops[index];
                return {
                    dexType: resolveDexCuType(hop, pool),
                    binsCrossed: swap.binsCrossed ?? 0,
                    binArraysTouched: swap.binArraysTouched ?? swap.binArraysUsed ?? 0,
                    tickArraysTouched: swap.tickArraysTouched ?? 0,
                    hasToken2022: swap.hasToken2022 ?? false,
                    hasTransferHook: swap.hasTransferHook ?? false,
                };
            });
            if (swapCharacteristics.length > 0) {
                cuEstimate = getCuEstimator().estimateWithBuffer(swapCharacteristics);
            }
        }

        const signers = uniqueSigners([owner]);

        const jitoConfig = getJitoConfig();
        const senderConfig = getHeliusSenderConfig();
        const rentAccounts: RentAccountRecord[] = [];
        let jitoTipEstimateLamports = jitoConfig.enabled ? jitoConfig.minTipLamports : 0;

        stage = 'build router';
        const baseFeeEstimateLamports = 5000; // ~0.000005 SOL base transaction fee
        const staticPriorityFeeEstimateLamports = (jitoConfig.enabled && !senderConfig.enabled)
            ? 0
            : Math.ceil((config.computeUnitLimit * config.priorityFeeMicroLamports) / 1_000_000);

        let minProfitLamports = Math.max(0, config.minProfitLamports);
        let minProfit = new BN(minProfitLamports.toString());

        const depositIx = buildRouterDepositInstruction({
            owner: owner.publicKey,
            config: configPda,
            ownerBaseAta,
            vaultBaseAta,
            amount: args.amountIn,
        });

        let executeIx = buildRouterExecuteRouteInstruction({
            owner: owner.publicKey,
            config: configPda,
            baseAta: vaultBaseAta,
            minProfitLamports: minProfit,
            hops: hopInstructions,
            remainingAccounts,
        });

        const guardInstructions: TransactionInstruction[] = [];
        if (GUARD_ENABLED && args.swapResults && args.swapResults.length === args.hopPools.length) {
            args.hopPools.forEach((pool, index) => {
                const poolType = (pool.type || '').toString().toLowerCase();
                const hop = args.route.hops[index];
                const swap = args.swapResults?.[index];

                if (DLMM_GUARD_ENABLED && poolType === 'dlmm') {
                    const expectedActiveBin = swap?.activeBinId;
                    if (!Number.isFinite(expectedActiveBin)) return;
                    guardInstructions.push(buildRouterAssertDlmmStateInstruction({
                        lbPair: new PublicKey(pool.id),
                        expectedActiveBin: Math.trunc(expectedActiveBin as number),
                        maxBinDeviation: DLMM_MAX_BIN_DEVIATION,
                    }));
                    return;
                }

                if (WHIRLPOOL_GUARD_ENABLED &&
                    hop?.dex === 'Orca' &&
                    (poolType === 'whirlpool' || poolType === 'concentrated')) {
                    const expectedSqrtPrice = swap?.sqrtPrice;
                    if (!expectedSqrtPrice || !BN.isBN(expectedSqrtPrice)) return;
                    guardInstructions.push(buildRouterAssertWhirlpoolStateInstruction({
                        whirlpool: new PublicKey(pool.id),
                        expectedSqrtPrice,
                        maxDeviationBps: WHIRLPOOL_MAX_DEVIATION_BPS,
                    }));
                    return;
                }

                if (RAYDIUM_CLMM_GUARD_ENABLED && hop?.dex === 'Raydium' && poolType === 'concentrated') {
                    const expectedSqrtPrice = swap?.sqrtPriceX64;
                    if (!expectedSqrtPrice || !BN.isBN(expectedSqrtPrice)) return;
                    guardInstructions.push(buildRouterAssertRaydiumClmmStateInstruction({
                        poolState: new PublicKey(pool.id),
                        expectedSqrtPrice,
                        maxDeviationBps: RAYDIUM_CLMM_MAX_DEVIATION_BPS,
                    }));
                }
            });
        }

        const withdrawIx = buildRouterWithdrawInstruction({
            owner: owner.publicKey,
            config: configPda,
            ownerBaseAta,
            vaultBaseAta,
            amount: new BN(0),
        });

        const senderTipLamports = senderConfig.minTipLamports;
        const senderTipAccount = (senderConfig.enabled && !jitoConfig.enabled && senderTipLamports > 0)
            ? pickHeliusSenderTipAccount()
            : null;
        const senderTipInstruction = senderTipAccount
            ? SystemProgram.transfer({
                fromPubkey: owner.publicKey,
                toPubkey: new PublicKey(senderTipAccount),
                lamports: senderTipLamports,
            })
            : null;
        if (senderConfig.enabled && !jitoConfig.enabled && senderTipLamports > 0 && !senderTipAccount) {
            console.warn('⚠️ [Sender] No Sender tip accounts configured; cannot add tip instruction');
        }

        recordTiming('build_router');

        stage = 'assemble instructions';
        const baseInstructions: TransactionInstruction[] = [];
        const baseSeen = new Set<string>();
        baseInstructions.push(depositIx);
        baseSeen.add(instructionKey(depositIx));
        appendUnique(baseInstructions, guardInstructions, baseSeen);
        const executeIxIndex = baseInstructions.length;
        baseInstructions.push(executeIx);
        baseSeen.add(instructionKey(executeIx));
        baseInstructions.push(withdrawIx);
        baseSeen.add(instructionKey(withdrawIx));
        if (senderTipInstruction) {
            baseInstructions.push(senderTipInstruction);
            baseSeen.add(instructionKey(senderTipInstruction));
        }
        instructionSummary = summarizeInstructions(baseInstructions);
        recordTiming('assemble_instructions');

        stage = 'alt setup';
        const blockhashPromise = getLatestBlockhashCached(connection, 'confirmed');
        const altResult = config.skipAltSetup
            ? { setupPerformed: false }
            : await prepareAltLookupTables({
                connection,
                payer: owner,
                instructions: baseInstructions,
                signers,
                config,
            });
        recordTiming('alt_setup');
        if (altResult.setupPerformed) {
            return {
                attempted: true,
                submitted: false,
                reason: altResult.reason ?? 'ALT setup required',
                details: altResult.details,
                ignoreCircuitBreaker: true,
            };
        }

        stage = 'fetch lookup tables';
        const lookupTables: AddressLookupTableAccount[] = [];

        // Add all ALTs from altResult (could be multiple)
        if (altResult.lookupTables && altResult.lookupTables.length > 0) {
            lookupTables.push(...altResult.lookupTables);
        } else if (altResult.lookupTable) {
            // Backward compatibility: single ALT
            lookupTables.push(altResult.lookupTable);
        }
        lookupTableCount = lookupTables.length;
        recordTiming('fetch_lookup_tables');

        stage = 'compute budget';
        const latestBlockhash = await blockhashPromise;
        let computeUnitLimit = config.computeUnitLimit;
        let estimatedComputeUnits = cuEstimate?.estimate ?? 0;
        let priorityFeeMicroLamports = config.priorityFeeMicroLamports;
        const wantsPriorityFee = !jitoConfig.enabled || senderConfig.enabled;
        const enforcePreSubmitSimulation = PRE_SUBMIT_SIMULATE && jitoConfig.enabled && !JITO_SIMULATE_BUNDLE;
        let skipPreSubmitSimulation = false;
        let preSubmitFailure: { err: string; logs?: string } | null = null;
        let simulatedUnitsConsumed: number | null = null;

        if (CU_ESTIMATION_ENABLED && cuEstimate && computeUnitLimit > 0) {
            computeUnitLimit = Math.max(1_000, cuEstimate.withBuffer);
            if (!config.quiet) {
                console.log(
                    `🧮 [CU] estimate=${cuEstimate.estimate} buffer=${cuEstimate.bufferMultiplier.toFixed(2)}x ` +
                    `limit=${computeUnitLimit}`
                );
            }
        } else if (EXECUTION_DYNAMIC_COMPUTE_UNITS && computeUnitLimit > 0) {
            const simulationLimit = Math.max(COMPUTE_UNIT_SIMULATION_LIMIT, computeUnitLimit);
            const estimate = await estimateComputeUnitLimit({
                connection,
                instructions: baseInstructions,
                lookupTables,
                signers,
                blockhash: latestBlockhash.blockhash,
                maxUnits: simulationLimit,
            });
            if (estimate.units) {
                computeUnitLimit = estimate.units;
                estimatedComputeUnits = estimate.consumed ?? estimatedComputeUnits;
                simulatedUnitsConsumed = estimate.consumed ?? null;
                skipPreSubmitSimulation = enforcePreSubmitSimulation;
            } else if (estimate.err && enforcePreSubmitSimulation) {
                preSubmitFailure = { err: estimate.err, logs: estimate.logs };
            }
        }

        if (wantsPriorityFee && EXECUTION_DYNAMIC_PRIORITY_FEE) {
            if (PRIORITY_FEE_ACCOUNTS_ENABLED) {
                const writableAccounts = collectWritableAccountsFromMetas(remainingAccounts);
                const feeCalculator = getPriorityFeeCalculator(connection);
                const feeData = await feeCalculator.getPriorityFeeWithCap(writableAccounts);
                priorityFeeMicroLamports = clampPriorityFeeBounds({
                    value: feeData.fee,
                    fallback: priorityFeeMicroLamports,
                });
                if (!config.quiet) {
                    console.log(
                        `[PriorityFee] p50=${feeData.p50} p75=${feeData.p75} p90=${feeData.p90} p99=${feeData.p99} ` +
                        `→ ${priorityFeeMicroLamports}`
                    );
                }
            } else {
                const feeMessage = new TransactionMessage({
                    payerKey: owner.publicKey,
                    recentBlockhash: latestBlockhash.blockhash,
                    instructions: computeUnitLimit > 0
                        ? [ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit }), ...baseInstructions]
                        : baseInstructions,
                }).compileToV0Message(lookupTables);
                const feeTx = new VersionedTransaction(feeMessage);
                feeTx.sign(signers);
                const estimate = await getRecommendedPriorityFeeMicroLamports({
                    connection,
                    transaction: feeTx,
                    fallbackMicroLamports: priorityFeeMicroLamports,
                });
                priorityFeeMicroLamports = estimate.microLamports;
            }
        }

        if (estimatedComputeUnits <= 0 && computeUnitLimit > 0) {
            estimatedComputeUnits = computeUnitLimit;
        }

        const priorityFeeEstimateLamports = wantsPriorityFee
            ? Math.ceil((computeUnitLimit * priorityFeeMicroLamports) / 1_000_000)
            : 0;
        const adjustedMinProfitLamports = Math.max(
            0,
            minProfitLamports - staticPriorityFeeEstimateLamports + priorityFeeEstimateLamports
        );
        if (adjustedMinProfitLamports !== minProfitLamports) {
            minProfitLamports = adjustedMinProfitLamports;
            minProfit = new BN(minProfitLamports.toString());
            executeIx = buildRouterExecuteRouteInstruction({
                owner: owner.publicKey,
                config: configPda,
                baseAta: vaultBaseAta,
                minProfitLamports: minProfit,
                hops: hopInstructions,
                remainingAccounts,
            });
            baseInstructions[executeIxIndex] = executeIx;
        }

        const computeIxs: TransactionInstruction[] = [];
        if (computeUnitLimit > 0) {
            computeIxs.push(
                ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnitLimit })
            );
        }
        if (wantsPriorityFee && priorityFeeMicroLamports > 0) {
            computeIxs.push(
                ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports })
            );
        }

        const instructions: TransactionInstruction[] = [];
        const seen = new Set<string>();
        appendUnique(instructions, computeIxs, seen);
        for (const ix of baseInstructions) {
            const key = instructionKey(ix);
            if (seen.has(key)) continue;
            seen.add(key);
            instructions.push(ix);
        }
        instructionSummary = summarizeInstructions(instructions);
        recordTiming('compute_budget');

        if (CU_ESTIMATION_ENABLED && simulatedUnitsConsumed && swapCharacteristics.length > 0) {
            const perHop = Math.max(1, Math.floor(simulatedUnitsConsumed / swapCharacteristics.length));
            const estimator = getCuEstimator();
            for (const hop of swapCharacteristics) {
                estimator.recordActualCU(hop.dexType, hop, perHop);
            }
        }

        if (preSubmitFailure) {
            return {
                attempted: true,
                submitted: false,
                reason: `Pre-submit simulation failed: ${preSubmitFailure.err}`,
                details: preSubmitFailure.logs,
                ignoreCircuitBreaker: true,
            };
        }

        stage = 'compile message';
        let message = new TransactionMessage({
            payerKey: owner.publicKey,
            recentBlockhash: latestBlockhash.blockhash,
            instructions,
        }).compileToV0Message(lookupTables);
        recordTiming('compile_message');

        stage = 'serialize message';
        message.serialize();
        recordTiming('serialize_message');

        stage = 'fee estimate';
        const txFeeLamports = baseFeeEstimateLamports + priorityFeeEstimateLamports;
        recordTiming('fee_estimate');

        if (!config.quiet) {
            console.log(`🛡️  [Router] Profit protection enabled`);
            console.log(`   Base token: ${baseMint.toBase58()}`);
            console.log(`   Vault ATA: ${vaultBaseAta.toBase58()}`);
            console.log(`   Min profit: ${minProfit.toString()} lamports`);
        }

        // Fee calculation
        let totalFee = txFeeLamports + config.feeBufferLamports;
        const priorityFeeLamports = (senderConfig.enabled || !jitoConfig.enabled)
            ? Math.ceil((computeUnitLimit * priorityFeeMicroLamports) / 1_000_000)
            : 0;
        totalFee += priorityFeeLamports;
        if (jitoConfig.enabled) {
            totalFee += jitoTipEstimateLamports;
        }
        if (senderConfig.enabled) {
            totalFee += senderConfig.minTipLamports;
        }

        // Execute transaction via Jito or standard RPC
        let signature: string | undefined;
        let jitoBundleId: string | undefined;
        let jitoTipAmount: number | undefined;
        let senderResult: ExecutionResult['sender'] | undefined;
        let rebateResult: ExecutionResult['rebate'] | undefined;

        // Stale opportunity check - abort if too much time passed since scan started
        if (args.scanStartTime) {
            const totalElapsed = Date.now() - args.scanStartTime;
            if (totalElapsed > EXECUTION_MAX_TOTAL_TIME_MS) {
                console.log(`⏭️  Aborting stale opportunity: ${totalElapsed}ms > ${EXECUTION_MAX_TOTAL_TIME_MS}ms (before submission)`);
                return {
                    attempted: true,
                    submitted: false,
                    reason: `Stale opportunity: ${totalElapsed}ms elapsed before submission`,
                    ignoreCircuitBreaker: true,
                };
            }
        }

        if (jitoConfig.enabled) {
            // Calculate expected profit for dynamic tip and margin checks
            const computedExpectedProfitLamports =
                Number(executionExpectedOut.toString()) - Number(args.amountIn.toString()) - txFeeLamports;
            const expectedProfitLamports = (typeof args.expectedProfitLamports === 'number'
                && Number.isFinite(args.expectedProfitLamports))
                ? args.expectedProfitLamports
                : computedExpectedProfitLamports;

            cleanupActivityRecords();
            const competitiveRoute = isCompetitiveRoute(routePoolIds);
            recordRouteAttempt(routePoolIds);
            const tipCalculator = getTipCalculator();
            const baseTipFloor = jitoConfig.minTipLamports;
            const tipLamportsForCheck = tipCalculator.calculateTip({
                profitLamports: expectedProfitLamports,
                estimatedCU: estimatedComputeUnits,
                isCompetitiveRoute: competitiveRoute,
            });
            jitoTipEstimateLamports = tipLamportsForCheck;
            const requiredProfitLamports = minProfitLamports + Math.max(0, tipLamportsForCheck - baseTipFloor);

            if (Number.isFinite(expectedProfitLamports) && expectedProfitLamports < requiredProfitLamports) {
                return {
                    attempted: true,
                    submitted: false,
                    reason: `Profit below required after tip (${expectedProfitLamports} < ${requiredProfitLamports})`,
                    ignoreCircuitBreaker: true,
                };
            }

            if (PRE_SUBMIT_PROFIT_BUFFER_LAMPORTS > 0 && Number.isFinite(expectedProfitLamports)) {
                const marginLamports = expectedProfitLamports - requiredProfitLamports;
                if (marginLamports < PRE_SUBMIT_PROFIT_BUFFER_LAMPORTS) {
                    return {
                        attempted: true,
                        submitted: false,
                        reason: `Profit margin too thin (${marginLamports} lamports)`,
                        ignoreCircuitBreaker: true,
                    };
                }
            }

            if (enforcePreSubmitSimulation && !skipPreSubmitSimulation) {
                stage = 'pre-submit simulation';
                try {
                    const simTx = new VersionedTransaction(message);
                    simTx.sign(signers);
                    const simResult = await connection.simulateTransaction(simTx, {
                        sigVerify: false,
                        replaceRecentBlockhash: true,
                        commitment: 'processed',
                    });
                    recordTiming('pre_submit_simulation');
                    if (CU_ESTIMATION_ENABLED && swapCharacteristics.length > 0 && typeof simResult.value.unitsConsumed === 'number') {
                        const perHop = Math.max(1, Math.floor(simResult.value.unitsConsumed / swapCharacteristics.length));
                        const estimator = getCuEstimator();
                        for (const hop of swapCharacteristics) {
                            estimator.recordActualCU(hop.dexType, hop, perHop);
                        }
                    }
                    if (simResult.value.err) {
                        const errText = JSON.stringify(simResult.value.err);
                        const logs = simResult.value.logs?.slice(-10).join('\n');
                        return {
                            attempted: true,
                            submitted: false,
                            reason: `Pre-submit simulation failed: ${errText}`,
                            details: logs,
                            ignoreCircuitBreaker: true,
                        };
                    }
                } catch (error: any) {
                    const errorMessage = error?.message ? String(error.message) : 'unknown error';
                    return {
                        attempted: true,
                        submitted: false,
                        reason: `Pre-submit simulation error: ${errorMessage}`,
                        ignoreCircuitBreaker: true,
                    };
                }
            }

            // Execute via Jito bundle
            stage = 'execute jito bundle';
            try {
                const jitoExecutor = getJitoExecutor(connection);
                const jitoResult = await jitoExecutor.executeWithJito({
                    connection,
                    payer: owner,
                    instructions,
                    signers: signers.filter(s => !s.publicKey.equals(owner.publicKey)), // exclude payer, added separately
                    addressLookupTables: lookupTables,
                    computeUnitLimit,
                    expectedProfitLamports,
                    estimatedComputeUnits,
                    routePoolIds,
                    tipLamports: tipLamportsForCheck,
                    competitiveRoute,
                });
                signature = jitoResult.signature;
                jitoBundleId = jitoResult.bundleId;
                jitoTipAmount = jitoResult.tipLamports;
                if (jitoResult.sender) {
                    senderResult = {
                        enabled: true,
                        submitted: jitoResult.sender.submitted,
                        endpoint: jitoResult.sender.endpoint,
                        error: jitoResult.sender.error,
                    };
                }
                if (jitoResult.rebate) {
                    rebateResult = {
                        enabled: true,
                        submitted: jitoResult.rebate.submitted,
                        endpoint: jitoResult.rebate.endpoint,
                        address: jitoResult.rebate.address,
                        error: jitoResult.rebate.error,
                    };
                }
                recordTiming('jito_bundle_execution');
                recordRentAccounts(rentAccounts, signature);
            } catch (error: any) {
                stage = 'jito bundle failed';
                const errorMessage = error?.message ? String(error.message) : 'unknown error';
                return {
                    attempted: true,
                    submitted: false,
                    reason: `Jito bundle failed: ${errorMessage}`,
                    jito: {
                        enabled: true,
                    },
                    ignoreCircuitBreaker: true,
                };
            }
        } else {
            // Execute via standard transaction
            stage = 'sign transaction';
            const tx = new VersionedTransaction(message);
            tx.sign(signers);
            recordTiming('sign_transaction');

            stage = 'send transaction';
            try {
                const signatureBytes = tx.signatures[0];
                if (!signatureBytes) {
                    throw new Error('Missing transaction signature after signing');
                }
                signature = bs58.encode(signatureBytes);
                const rawTx = Buffer.from(tx.serialize());
                let senderSubmitted = false;
                if (senderConfig.enabled) {
                    try {
                        const senderResponse = await sendRawTransactionViaHeliusSender({
                            rawTx,
                            signature,
                            endpoint: senderConfig.endpoint,
                            timeoutMs: senderConfig.timeoutMs,
                        });
                        senderSubmitted = true;
                        senderResult = {
                            enabled: true,
                            submitted: true,
                            endpoint: senderResponse.endpoint,
                        };
                        console.log(`📡 [Sender] Submitted ${signature.slice(0, 8)}... via ${senderResponse.endpoint}`);
                    } catch (error: any) {
                        const message = error?.message ? String(error.message) : String(error);
                        senderResult = {
                            enabled: true,
                            submitted: false,
                            endpoint: senderConfig.endpoint,
                            error: message,
                        };
                        console.warn(`⚠️ [Sender] Submit failed: ${message}`);
                    }
                }
                const rebateConfig = getHeliusRebateConfig();
                const rebatePromise = rebateConfig.enabled
                    ? (async () => {
                        try {
                            const rebateResponse = await sendRawTransactionViaHeliusRebate({
                                rawTx,
                                signature,
                                endpoint: rebateConfig.endpoint,
                                timeoutMs: rebateConfig.timeoutMs,
                            });
                            rebateResult = {
                                enabled: true,
                                submitted: true,
                                endpoint: rebateResponse.endpoint,
                                address: rebateResponse.address,
                            };
                            console.log(`💸 [Rebate] Submitted ${signature.slice(0, 8)}... via ${rebateResponse.endpoint}`);
                        } catch (rebateError: any) {
                            const message = rebateError?.message ? String(rebateError.message) : String(rebateError);
                            rebateResult = {
                                enabled: true,
                                submitted: false,
                                endpoint: rebateConfig.endpoint,
                                address: rebateConfig.address,
                                error: message,
                            };
                            console.warn(`⚠️ [Rebate] Submit failed: ${message}`);
                        }
                    })()
                    : null;
                if (!senderSubmitted) {
                    const broadcastConnections = [connection, ...getBroadcastConnections(connection)];
                    const broadcastResult = await broadcastRawTransaction({
                        rawTx,
                        signature,
                        connections: broadcastConnections,
                        skipPreflight: config.skipPreflight,
                        maxRetries: 0,
                    });
                    if (!config.quiet && broadcastResult.failures > 0) {
                        console.warn(`⚠️ Broadcast failures: ${broadcastResult.failures}/${broadcastConnections.length}`);
                    }
                }
                recordTiming('send_transaction');
                enqueuePendingTransaction({
                    signature,
                    rawTx,
                    lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
                });
                recordTiming('queue_confirmation');
                recordRentAccounts(rentAccounts, signature);
                if (rebatePromise) {
                    await rebatePromise;
                }
            } catch (error: any) {
                stage = 'transaction failed';
                const errorMessage = error?.message ? String(error.message) : 'unknown error';
                return {
                    attempted: true,
                    submitted: false,
                    reason: `Transaction failed: ${errorMessage}`,
                    ignoreCircuitBreaker: isNonFatalExecutionError(error),
                };
            }
        }

        // Calculate total execution time
        const totalExecutionTime = Date.now() - executionStartTime;

        // Log timing breakdown
        if (!config.quiet) {
            console.log('\n⏱️  Execution Timing Breakdown:');
            for (const [stage, duration] of Object.entries(timings)) {
                console.log(`   ${stage}: ${duration}ms`);
            }
            console.log(`   TOTAL: ${totalExecutionTime}ms\n`);
        }

        return {
            attempted: true,
            submitted: true,
            reverted: false,
            confirmation: 'pending',
            signature,
            expectedOut: executionExpectedOut,
            minOut: executionMinOut,
            minProfitLamports: executionMinOut.sub(args.amountIn).sub(new BN(totalFee)),
            estimatedFeesLamports: totalFee,
            timings,
            totalTimeMs: totalExecutionTime,
            computeUnitLimit,
            priorityFeeLamports,
            jito: jitoConfig.enabled ? {
                enabled: true,
                tipLamports: jitoTipAmount,
                bundleId: jitoBundleId,
            } : undefined,
            sender: senderResult,
            rebate: rebateResult,
        };
    } catch (error: any) {
        const stageLabel = stage || 'execution';
        return {
            attempted: true,
            submitted: false,
            reason: error?.message ? `${stageLabel}: ${error.message}` : `${stageLabel}: Execution failed`,
            details: formatExecutionDetails({
                stage: stageLabel,
                route: args.route,
                instructionSummary: typeof instructionSummary === 'undefined' ? null : instructionSummary,
                lookupTableCount,
                error,
            }),
            ignoreCircuitBreaker: isNonFatalExecutionError(error),
            timings,
            totalTimeMs: Date.now() - executionStartTime,
        };
    } finally {
        executionInFlight = false;
    }
}
