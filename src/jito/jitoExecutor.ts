import {
    Connection,
    Keypair,
    PublicKey,
    Signer,
    SystemProgram,
    TransactionInstruction,
    VersionedTransaction,
    TransactionMessage,
    AddressLookupTableAccount,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { JitoClient, getJitoConfig, JitoConfig } from './jitoClient';
import { sendTelegramMessage } from '../telegram/bot';
import { getLatestBlockhashCached } from '../rpc/blockhashCache';
import { getHeliusRebateConfig, sendRawTransactionViaHeliusRebate } from '../execution/heliusRebate';
import { getHeliusSenderConfig, pickHeliusSenderTipAccount, sendRawTransactionViaHeliusSender } from '../execution/heliusSender';
import { parseBoolEnv } from '../utils/env';
import { getTipCalculator } from '../execution/jitoTips';
import { cleanupActivityRecords, recordCompetitorActivity } from '../execution/competitiveRouteDetector';

// Pending bundles storage for batch status check
interface PendingBundle {
    bundleId: string;
    signature: string;  // TX signature for on-chain verification
    tipLamports: number;
    timestamp: number;
    estimatedCu?: number;
    poolIds?: string[];
    recorded?: boolean;
    finalSummary?: string;
    finalOutcome?: 'confirmed' | 'failed';
}

const pendingBundles: PendingBundle[] = [];
const DEFAULT_BUNDLE_STATUS_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_BUNDLE_EXPIRE_MS = 2 * 60 * 1000;
const BUNDLE_STATUS_INTERVAL_MS = Number(process.env.JITO_STATUS_CHECK_INTERVAL_MS || DEFAULT_BUNDLE_STATUS_INTERVAL_MS);
const BUNDLE_EXPIRE_MS = Number(process.env.JITO_BUNDLE_EXPIRE_MS || DEFAULT_BUNDLE_EXPIRE_MS);

let bundleStatusInterval: NodeJS.Timeout | null = null;
let bundleStatusRunning = false;
const bundleTracks = new Map<string, {
    signature: string;
    tipLamports: number;
    createdAt: number;
    seen: Set<string>;
    estimatedCu?: number;
    poolIds?: string[];
    recorded?: boolean;
}>();
let bundleStreamInitialized = false;
let bundleStreamConnection: Connection | null = null;
let bundleStreamCancel: (() => void) | null = null;

type BundleDebugRecord = {
    signature: string;
    bundleId: string;
    encodedTx: string;
    lookupTables?: AddressLookupTableAccount[];
    createdAt: number;
};

const bundleDebug = new Map<string, BundleDebugRecord>();
const DEBUG_JITO_FAILURES = parseBoolEnv(process.env.DEBUG_JITO_FAILURES, false);
const JITO_SIMULATE_BUNDLE = parseBoolEnv(process.env.JITO_SIMULATE_BUNDLE, false);
const MAX_DEBUG_RECORDS = 100;

type BundleSimulationCheck = {
    ok: boolean;
    skipped?: boolean;
    err?: string;
    logs?: string;
};

function parseBundleSimulationResult(result: any): BundleSimulationCheck {
    if (!result) {
        return { ok: true, skipped: true };
    }

    const value = result.value ?? result.result?.value ?? result.result ?? result;
    const entries = Array.isArray(value)
        ? value
        : Array.isArray(value?.value)
            ? value.value
            : Array.isArray(value?.results)
                ? value.results
                : null;

    if (!entries || entries.length === 0) {
        return { ok: true, skipped: true };
    }

    const entry = entries[0] ?? {};
    const err = entry?.err ?? entry?.error;
    if (!err) {
        return { ok: true };
    }

    const errText = typeof err === 'string' ? err : JSON.stringify(err);
    const logs = Array.isArray(entry?.logs)
        ? entry.logs.slice(-10).join('\n')
        : Array.isArray(entry?.logMessages)
            ? entry.logMessages.slice(-10).join('\n')
            : undefined;

    return { ok: false, err: errText, logs };
}

function recordBundleDebug(args: {
    signature: string;
    bundleId: string;
    transaction: VersionedTransaction;
    lookupTables?: AddressLookupTableAccount[];
}): void {
    if (!DEBUG_JITO_FAILURES) return;
    const encodedTx = Buffer.from(args.transaction.serialize()).toString('base64');
    bundleDebug.set(args.signature, {
        signature: args.signature,
        bundleId: args.bundleId,
        encodedTx,
        lookupTables: args.lookupTables,
        createdAt: Date.now(),
    });

    if (bundleDebug.size > MAX_DEBUG_RECORDS) {
        const entries = Array.from(bundleDebug.entries())
            .sort((a, b) => a[1].createdAt - b[1].createdAt);
        while (entries.length > MAX_DEBUG_RECORDS) {
            const [key] = entries.shift() ?? [];
            if (key) bundleDebug.delete(key);
        }
    }
}

function removeBundleDebug(signature: string): void {
    bundleDebug.delete(signature);
}

function getInstructionProgramIds(tx: VersionedTransaction, lookupTables?: AddressLookupTableAccount[]): string[] {
    try {
        const decompiled = TransactionMessage.decompile(tx.message, {
            addressLookupTableAccounts: lookupTables ?? [],
        });
        return decompiled.instructions.map((ix) => ix.programId.toBase58());
    } catch (error: any) {
        console.warn(`⚠️ [Jito Debug] Failed to decompile instructions: ${error.message}`);
        return [];
    }
}

async function debugSimulateBundleFailure(args: {
    signature: string;
    bundleId: string;
    errorMessage?: string;
    connection: Connection;
}): Promise<void> {
    if (!DEBUG_JITO_FAILURES) return;
    const record = bundleDebug.get(args.signature);
    if (!record) {
        console.warn(`⚠️ [Jito Debug] No local tx cached for ${args.signature}`);
        return;
    }

    let tx: VersionedTransaction;
    try {
        tx = VersionedTransaction.deserialize(Buffer.from(record.encodedTx, 'base64'));
    } catch (error: any) {
        console.warn(`⚠️ [Jito Debug] Failed to decode cached transaction: ${error.message}`);
        removeBundleDebug(args.signature);
        return;
    }

    const instructionPrograms = getInstructionProgramIds(tx, record.lookupTables);
    if (instructionPrograms.length > 0) {
        const match = args.errorMessage?.match(/Instruction\s+(\d+)/i);
        const reportedIndex = match ? Number(match[1]) : null;
        console.log(`\n🧩 [Jito Debug] Instruction programs for ${args.signature}:`);
        if (reportedIndex !== null) {
            console.log(`   Reported failing instruction: ${reportedIndex}`);
        }
        instructionPrograms.forEach((programId, index) => {
            const markers: string[] = [];
            if (reportedIndex !== null) {
                if (index === reportedIndex) markers.push('reported');
                if (index === reportedIndex - 1) markers.push('reported-1');
            }
            const markerText = markers.length ? ` <== ${markers.join(', ')}` : '';
            console.log(`   [${index}] ${programId}${markerText}`);
        });
    }

    try {
        const simResult = await args.connection.simulateTransaction(tx, {
            sigVerify: false,
            replaceRecentBlockhash: true,
            commitment: 'processed',
        });
        console.log(`\n🧪 [Jito Debug] simulateTransaction err: ${JSON.stringify(simResult.value.err)}`);
        if (typeof simResult.value.unitsConsumed === 'number') {
            console.log(`🧪 [Jito Debug] units consumed: ${simResult.value.unitsConsumed}`);
        }
        if (simResult.value.logs && simResult.value.logs.length > 0) {
            console.log(`🧪 [Jito Debug] logs:`);
            for (const line of simResult.value.logs) {
                console.log(`   ${line}`);
            }
        }
    } catch (error: any) {
        console.warn(`⚠️ [Jito Debug] simulateTransaction failed: ${error.message}`);
    } finally {
        removeBundleDebug(args.signature);
    }
}

function buildBundleResultKey(result: any): string {
    if (result?.accepted) {
        const accepted = result.accepted;
        return `accepted:${accepted.validatorIdentity ?? 'unknown'}:${accepted.slot ?? 'unknown'}`;
    }
    if (result?.processed) {
        const processed = result.processed;
        return `processed:${processed.validatorIdentity ?? 'unknown'}:${processed.slot ?? 'unknown'}:${processed.bundleIndex ?? 'unknown'}`;
    }
    if (result?.finalized) {
        return 'finalized';
    }
    if (result?.rejected) {
        const rejected = result.rejected;
        if (rejected.stateAuctionBidRejected) return `rejected:state:${rejected.stateAuctionBidRejected.auctionId ?? 'unknown'}`;
        if (rejected.winningBatchBidRejected) return `rejected:batch:${rejected.winningBatchBidRejected.auctionId ?? 'unknown'}`;
        if (rejected.simulationFailure) return `rejected:simulation:${rejected.simulationFailure.txSignature ?? 'unknown'}`;
        if (rejected.internalError) return `rejected:internal:${rejected.internalError.msg ?? 'unknown'}`;
        if (rejected.droppedBundle) return `rejected:dropped:${rejected.droppedBundle.msg ?? 'unknown'}`;
        return 'rejected:unknown';
    }
    if (result?.dropped) {
        const reason = typeof result.dropped.reason === 'number'
            ? result.dropped.reason
            : String(result.dropped.reason ?? 'unknown');
        return `dropped:${reason}`;
    }
    return 'unknown';
}

function formatBundleResult(result: any): { summary: string; final: boolean; outcome?: 'confirmed' | 'failed' } {
    if (result?.accepted) {
        const { slot, validatorIdentity } = result.accepted;
        return { summary: `accepted slot=${slot} validator=${validatorIdentity}`, final: false };
    }
    if (result?.processed) {
        const { slot, validatorIdentity, bundleIndex } = result.processed;
        return { summary: `processed slot=${slot} validator=${validatorIdentity} index=${bundleIndex}`, final: false };
    }
    if (result?.finalized) {
        return { summary: 'finalized', final: true, outcome: 'confirmed' };
    }
    if (result?.rejected) {
        const rejected = result.rejected;
        if (rejected.stateAuctionBidRejected) {
            const { auctionId, simulatedBidLamports, msg } = rejected.stateAuctionBidRejected;
            return { summary: `rejected state auction: auction=${auctionId} bid=${simulatedBidLamports} msg=${msg ?? 'n/a'}`, final: true, outcome: 'failed' };
        }
        if (rejected.winningBatchBidRejected) {
            const { auctionId, simulatedBidLamports, msg } = rejected.winningBatchBidRejected;
            return { summary: `rejected batch auction: auction=${auctionId} bid=${simulatedBidLamports} msg=${msg ?? 'n/a'}`, final: true, outcome: 'failed' };
        }
        if (rejected.simulationFailure) {
            const { txSignature, msg } = rejected.simulationFailure;
            return { summary: `rejected simulation: tx=${txSignature} msg=${msg ?? 'n/a'}`, final: true, outcome: 'failed' };
        }
        if (rejected.internalError) {
            return { summary: `rejected internal: ${rejected.internalError.msg}`, final: true, outcome: 'failed' };
        }
        if (rejected.droppedBundle) {
            return { summary: `rejected dropped: ${rejected.droppedBundle.msg}`, final: true, outcome: 'failed' };
        }
        return { summary: 'rejected (unknown reason)', final: true, outcome: 'failed' };
    }
    if (result?.dropped) {
        const reasonMap: Record<number, string> = {
            0: 'blockhash_expired',
            1: 'partially_processed',
            2: 'not_finalized',
        };
        const reasonValue = typeof result.dropped.reason === 'number'
            ? reasonMap[result.dropped.reason] ?? String(result.dropped.reason)
            : String(result.dropped.reason ?? 'unknown');
        return { summary: `dropped reason=${reasonValue}`, final: true, outcome: 'failed' };
    }
    return { summary: 'status update', final: false };
}

export function calculateDynamicTipLamports(args: {
    expectedProfitLamports: number;
    config: JitoConfig;
}): number {
    const { expectedProfitLamports, config } = args;
    const minTip = Number.isFinite(config.minTipLamports) ? Math.max(0, config.minTipLamports) : 0;
    const maxTip = Number.isFinite(config.maxTipLamports)
        ? Math.max(minTip, config.maxTipLamports)
        : minTip;
    const tipPct = Number.isFinite(config.tipPercentage) ? config.tipPercentage : 0;

    if (!Number.isFinite(expectedProfitLamports) || expectedProfitLamports <= 0 || tipPct <= 0) {
        return minTip;
    }

    const pctTip = Math.floor(expectedProfitLamports * (tipPct / 100));
    if (!Number.isFinite(pctTip)) return minTip;

    return Math.min(maxTip, Math.max(minTip, pctTip));
}

function removePendingBundle(bundleId: string): void {
    const index = pendingBundles.findIndex((bundle) => bundle.bundleId === bundleId);
    if (index >= 0) pendingBundles.splice(index, 1);
}

function ensureBundleResultStream(jitoClient: JitoClient): void {
    if (bundleStreamInitialized || !jitoClient.hasGrpc()) return;
    const statusConnection = bundleStreamConnection;
    const cancel = jitoClient.subscribeBundleResults(
        (result) => {
            const bundleId = result?.bundleId;
            if (!bundleId) return;
            const tracked = bundleTracks.get(bundleId);
            if (!tracked) return;

            const stateKey = buildBundleResultKey(result);
            if (tracked.seen.has(stateKey)) return;
            tracked.seen.add(stateKey);

            const { summary, final, outcome } = formatBundleResult(result);
            const ageMs = Date.now() - tracked.createdAt;
            console.log(`📦 [Jito] Bundle ${bundleId} ${summary} (age ${ageMs}ms)`);

            const simulationFailure = result?.rejected?.simulationFailure;
            if (simulationFailure && DEBUG_JITO_FAILURES && statusConnection) {
                void debugSimulateBundleFailure({
                    signature: tracked.signature,
                    bundleId,
                    errorMessage: simulationFailure.msg,
                    connection: statusConnection,
                });
            }

            if (final) {
                const pending = pendingBundles.find((bundle) => bundle.bundleId === bundleId);
                if (pending) {
                    pending.finalSummary = summary;
                    if (outcome) pending.finalOutcome = outcome;
                }
                if (outcome === 'confirmed' && !tracked.recorded) {
                    const estimatedCu = tracked.estimatedCu ?? 0;
                    getTipCalculator().recordLandedTip(tracked.tipLamports, estimatedCu);
                    tracked.recorded = true;
                    if (pending) pending.recorded = true;
                }
                if (outcome === 'failed' && tracked.poolIds?.length) {
                    recordCompetitorActivity(tracked.poolIds);
                }
                bundleTracks.delete(bundleId);
                removeBundleDebug(tracked.signature);
            }
        },
        (error) => {
            console.warn(`⚠️ [Jito] Bundle result stream error: ${error.message}`);
        }
    );
    if (cancel) {
        bundleStreamCancel = cancel;
        bundleStreamInitialized = true;
        console.log('[Jito] Bundle result stream active (gRPC)');
    }
}

function stopBundleResultStream(): void {
    if (bundleStreamCancel) {
        bundleStreamCancel();
        bundleStreamCancel = null;
    }
    bundleStreamInitialized = false;
    bundleStreamConnection = null;
    bundleTracks.clear();
}

// Get pending bundles for status check
export function getPendingBundles(): PendingBundle[] {
    return [...pendingBundles];
}

// Clear pending bundles after status check
export function clearPendingBundles(): void {
    pendingBundles.length = 0;
}

export function startPendingBundleMonitor(connection: Connection, intervalMs = BUNDLE_STATUS_INTERVAL_MS): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    if (bundleStatusInterval) return;
    bundleStatusInterval = setInterval(async () => {
        if (bundleStatusRunning) return;
        bundleStatusRunning = true;
        try {
            await checkPendingBundlesStatus(connection);
        } finally {
            bundleStatusRunning = false;
        }
    }, intervalMs);
    if (typeof bundleStatusInterval.unref === 'function') {
        bundleStatusInterval.unref();
    }
    console.log(`⏲️  [Jito] Pending bundle monitor enabled: every ${Math.round(intervalMs / 60000)}m`);
}

export function stopPendingBundleMonitor(): void {
    if (!bundleStatusInterval) return;
    clearInterval(bundleStatusInterval);
    bundleStatusInterval = null;
}

// Check status of all pending bundles - verifies on-chain (source of truth)
export async function checkPendingBundlesStatus(connection: Connection): Promise<void> {
    if (pendingBundles.length === 0) return;
    const now = Date.now();
    const expireMs = Number.isFinite(BUNDLE_EXPIRE_MS) ? Math.max(0, BUNDLE_EXPIRE_MS) : DEFAULT_BUNDLE_EXPIRE_MS;
    const totalBundles = pendingBundles.length;
    console.log(`\n📊 [Bundle Report] ${totalBundles} bundle(s) pending`);

    let confirmed = 0;
    let failed = 0;
    let pending = 0;
    const remaining: PendingBundle[] = [];
    const tipCalculator = getTipCalculator();

    // PRIMARY: Check on-chain status for each signature (source of truth)
    const results: string[] = [];

    for (const bundle of pendingBundles) {
        if (bundle.finalOutcome === 'confirmed') {
            confirmed++;
            console.log(`   ✅ ${bundle.signature.slice(0, 8)}... Jito finalized`);
            console.log(`      🔗 https://solscan.io/tx/${bundle.signature}`);
            results.push(`✅ Jito finalized\n🔗 https://solscan.io/tx/${bundle.signature}`);
            if (!bundle.recorded) {
                tipCalculator.recordLandedTip(bundle.tipLamports, bundle.estimatedCu ?? 0);
                bundle.recorded = true;
            }
            removeBundleDebug(bundle.signature);
            continue;
        }
        if (bundle.finalOutcome === 'failed') {
            failed++;
            const summary = bundle.finalSummary ? ` (${bundle.finalSummary})` : '';
            console.log(`   ❌ ${bundle.signature.slice(0, 8)}... Jito failed${summary}`);
            console.log(`      📦 Bundle: https://jito.wtf/bundle/${bundle.bundleId}`);
            results.push(`❌ Jito failed${summary}\n📦 https://jito.wtf/bundle/${bundle.bundleId}`);
            if (bundle.poolIds?.length) {
                recordCompetitorActivity(bundle.poolIds);
            }
            removeBundleDebug(bundle.signature);
            continue;
        }

        try {
            const sigStatus = await connection.getSignatureStatus(bundle.signature, { searchTransactionHistory: true });

            if (sigStatus?.value) {
                const { confirmationStatus, err } = sigStatus.value;

                if (err) {
                    failed++;
                    console.log(`   ❌ ${bundle.signature.slice(0, 8)}... TX failed on-chain: ${JSON.stringify(err)}`);
                    console.log(`      🔗 https://solscan.io/tx/${bundle.signature}`);
                    results.push(`❌ TX failed: ${JSON.stringify(err)}\n🔗 https://solscan.io/tx/${bundle.signature}`);
                    if (bundle.poolIds?.length) {
                        recordCompetitorActivity(bundle.poolIds);
                    }
                    removeBundleDebug(bundle.signature);
                } else if (confirmationStatus === 'confirmed' || confirmationStatus === 'finalized') {
                    confirmed++;
                    console.log(`   ✅ ${bundle.signature.slice(0, 8)}... TX ${confirmationStatus} on-chain`);
                    console.log(`      🔗 https://solscan.io/tx/${bundle.signature}`);
                    results.push(`✅ TX ${confirmationStatus}!\n🔗 https://solscan.io/tx/${bundle.signature}`);
                    if (!bundle.recorded) {
                        tipCalculator.recordLandedTip(bundle.tipLamports, bundle.estimatedCu ?? 0);
                        bundle.recorded = true;
                    }
                    removeBundleDebug(bundle.signature);
                } else {
                    pending++;
                    console.log(`   ⏳ ${bundle.signature.slice(0, 8)}... TX ${confirmationStatus || 'processing'}`);
                    console.log(`      🔗 https://solscan.io/tx/${bundle.signature}`);
                    results.push(`⏳ TX ${confirmationStatus || 'processing'}\n🔗 https://solscan.io/tx/${bundle.signature}`);
                    remaining.push(bundle);
                }
            } else {
                // No status found - TX didn't land (yet) or expired
                const ageMs = now - bundle.timestamp;
                if (ageMs < expireMs) {
                    pending++;
                    console.log(`   ⏳ ${bundle.signature.slice(0, 8)}... TX pending (${Math.round(ageMs / 1000)}s)`);
                    console.log(`      📦 Bundle: https://jito.wtf/bundle/${bundle.bundleId}`);
                    results.push(`⏳ TX pending (${Math.round(ageMs / 1000)}s)\n📦 https://jito.wtf/bundle/${bundle.bundleId}`);
                    remaining.push(bundle);
                } else {
                    failed++;
                    console.log(`   ❌ ${bundle.signature.slice(0, 8)}... TX not landed (expired)`);
                    console.log(`      📦 Bundle: https://jito.wtf/bundle/${bundle.bundleId}`);
                    results.push(`❌ TX not landed (expired)\n📦 https://jito.wtf/bundle/${bundle.bundleId}`);
                    if (bundle.poolIds?.length) {
                        recordCompetitorActivity(bundle.poolIds);
                    }
                    removeBundleDebug(bundle.signature);
                }
            }
        } catch (error: any) {
            pending++;
            console.log(`   ⚠️ ${bundle.signature.slice(0, 8)}... Error checking: ${error.message}`);
            results.push(`⚠️ Error checking status: ${error.message}`);
            remaining.push(bundle);
        }
    }

    pendingBundles.length = 0;
    pendingBundles.push(...remaining);

    console.log(`\n📊 [Bundle Status] ✅ ${confirmed} confirmed, ❌ ${failed} failed, ⏳ ${pending} pending\n`);

    // Send Telegram summary if there were any transactions
    if (results.length > 0) {
        const summary = [
            `📊 Bundle Status Report: ${totalBundles} bundle(s)`,
            `✅ ${confirmed} confirmed | ❌ ${failed} failed | ⏳ ${pending} pending`,
            '',
            ...results,
        ].join('\n');
        void sendTelegramMessage(summary);
    }
}

export interface JitoExecutorOptions {
    connection: Connection;
    payer: Keypair;
    instructions: TransactionInstruction[];
    signers?: Signer[];
    addressLookupTables?: AddressLookupTableAccount[];
    computeUnitLimit?: number;
    expectedProfitLamports: number;
    estimatedComputeUnits?: number;
    routePoolIds?: string[];
    tipLamports?: number;
    competitiveRoute?: boolean;
}

export interface JitoExecutionResult {
    signature: string;
    bundleId?: string;
    tipLamports: number;
    sender?: {
        submitted: boolean;
        endpoint: string;
        error?: string;
    };
    rebate?: {
        submitted: boolean;
        endpoint: string;
        address?: string;
        error?: string;
    };
}

export class JitoExecutor {
    private jitoClient: JitoClient;
    private connection: Connection;

    constructor(connection: Connection) {
        const config = getJitoConfig();
        this.jitoClient = new JitoClient(config);
        this.connection = connection;
        bundleStreamConnection = connection;
        ensureBundleResultStream(this.jitoClient);
    }

    /**
     * Execute instructions via Jito bundle
     * @param options - Execution options
     * @returns Jito execution result with signature, bundleId, and tip amount
     */
    async executeWithJito(options: JitoExecutorOptions): Promise<JitoExecutionResult> {
        const {
            payer,
            instructions,
            signers = [],
            addressLookupTables,
            expectedProfitLamports,
            estimatedComputeUnits,
            routePoolIds,
            tipLamports: tipOverride,
            competitiveRoute,
        } = options;
        const senderConfig = getHeliusSenderConfig();
        cleanupActivityRecords();

        // Get tip account
        const tipAccount = await this.jitoClient.getTipAccount();
        const senderTipAccount = senderConfig.enabled ? pickHeliusSenderTipAccount() : null;
        const senderTipLamports = senderConfig.enabled ? senderConfig.minTipLamports : 0;
        const includeSenderTip = senderConfig.enabled
            && senderTipLamports > 0
            && senderTipAccount
            && senderTipAccount !== tipAccount;
        if (senderConfig.enabled && senderTipLamports > 0 && !senderTipAccount) {
            console.warn('⚠️ [Sender] No Sender tip accounts configured; using Jito tip only');
        }

        const jitoConfig = getJitoConfig();
        const tipCalculator = getTipCalculator();
        const estimatedCu = Number.isFinite(estimatedComputeUnits)
            ? Math.max(0, estimatedComputeUnits as number)
            : Number.isFinite(options.computeUnitLimit)
                ? Math.max(0, options.computeUnitLimit as number)
                : 0;
        const competitive = competitiveRoute ?? false;
        const useOverride = Number.isFinite(tipOverride) && (tipOverride as number) > 0;
        let tipLamports = useOverride
            ? Math.max(0, tipOverride as number)
            : tipCalculator.calculateTip({
                profitLamports: expectedProfitLamports,
                estimatedCU: estimatedCu,
                isCompetitiveRoute: competitive,
            });
        let tipMode = useOverride ? 'preset' : competitive ? 'cu+competitive' : 'cu';
        if (!includeSenderTip && senderConfig.enabled && senderConfig.minTipLamports > 0 && tipLamports < senderConfig.minTipLamports) {
            console.log(`⚠️ [Sender] Tip ${tipLamports} < ${senderConfig.minTipLamports}, bumping to sender minimum`);
            tipLamports = senderConfig.minTipLamports;
            tipMode = 'sender-min';
        }

        console.log(`💡 [Jito] Using tip account: ${tipAccount}`);
        console.log(`💰 [Jito] Tip: ${tipLamports} lamports (${(tipLamports / 1e9).toFixed(6)} SOL) [${tipMode}]`);
        if (estimatedCu > 0) {
            const efficiency = tipCalculator.getTipEfficiency(tipLamports, estimatedCu);
            console.log(`⚙️  [Jito] Tip efficiency: ${efficiency.toFixed(2)} µL/CU`);
        }
        if (tipMode !== 'min') {
            console.log(`💵 [Jito] Expected profit: ${expectedProfitLamports} lamports`);
        }
        if (includeSenderTip) {
            console.log(`💡 [Sender] Using tip account: ${senderTipAccount}`);
            console.log(`💰 [Sender] Tip: ${senderTipLamports} lamports (${(senderTipLamports / 1e9).toFixed(6)} SOL)`);
        }

        // Create tip instruction
        const tipInstruction = SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: new PublicKey(tipAccount),
            lamports: tipLamports,
        });
        const senderTipInstruction = includeSenderTip
            ? SystemProgram.transfer({
                fromPubkey: payer.publicKey,
                toPubkey: new PublicKey(senderTipAccount),
                lamports: senderTipLamports,
            })
            : null;

        // Use instructions as-is (compute budget already added in executor)
        // Just add tip instruction(s) at the end
        const allInstructions = senderTipInstruction
            ? [...instructions, tipInstruction, senderTipInstruction]
            : [...instructions, tipInstruction];

        // Get recent blockhash
        const { blockhash } = await getLatestBlockhashCached(this.connection, 'confirmed');

        // Create versioned transaction
        let transaction: VersionedTransaction;

        // Collect all signers (payer + any additional signers from swap instructions)
        const allSigners = [payer, ...signers];

        if (addressLookupTables && addressLookupTables.length > 0) {
            // Use versioned transaction with lookup tables
            const message = new TransactionMessage({
                payerKey: payer.publicKey,
                recentBlockhash: blockhash,
                instructions: allInstructions,
            }).compileToV0Message(addressLookupTables);

            transaction = new VersionedTransaction(message);
            transaction.sign(allSigners);
        } else {
            // Use versioned transaction without lookup tables
            const message = new TransactionMessage({
                payerKey: payer.publicKey,
                recentBlockhash: blockhash,
                instructions: allInstructions,
            }).compileToV0Message([]);

            transaction = new VersionedTransaction(message);
            transaction.sign(allSigners);
        }

        const signatureBytes = transaction.signatures[0];
        if (!signatureBytes) {
            throw new Error('Missing transaction signature after signing');
        }
        const signature = bs58.encode(signatureBytes);

        if (JITO_SIMULATE_BUNDLE) {
            const simResult = await this.jitoClient.simulateBundle([transaction]);
            const simCheck = parseBundleSimulationResult(simResult);
            if (simCheck.skipped && DEBUG_JITO_FAILURES) {
                console.warn('⚠️ [Jito] simulateBundle skipped (no result)');
            }
            if (!simCheck.ok) {
                if (simCheck.logs) {
                    console.warn(`⚠️ [Jito] simulateBundle logs:\n${simCheck.logs}`);
                }
                throw new Error(`simulateBundle failed: ${simCheck.err ?? 'unknown error'}`);
            }
        }

        const rawTx = Buffer.from(transaction.serialize());
        let senderResult: JitoExecutionResult['sender'];
        let rebateResult: JitoExecutionResult['rebate'];
        const senderPromise = senderConfig.enabled
            ? (async () => {
                try {
                    const senderResponse = await sendRawTransactionViaHeliusSender({
                        rawTx,
                        signature,
                        endpoint: senderConfig.endpoint,
                        timeoutMs: senderConfig.timeoutMs,
                    });
                    senderResult = {
                        submitted: true,
                        endpoint: senderResponse.endpoint,
                    };
                    console.log(`📡 [Sender] Submitted ${signature.slice(0, 8)}... via ${senderResponse.endpoint}`);
                } catch (error: any) {
                    const message = error?.message ? String(error.message) : String(error);
                    senderResult = {
                        submitted: false,
                        endpoint: senderConfig.endpoint,
                        error: message,
                    };
                    console.warn(`⚠️ [Sender] Submit failed: ${message}`);
                }
            })()
            : null;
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
                        submitted: true,
                        endpoint: rebateResponse.endpoint,
                        address: rebateResponse.address,
                    };
                    console.log(`💸 [Rebate] Submitted ${signature.slice(0, 8)}... via ${rebateResponse.endpoint}`);
                } catch (error: any) {
                    const message = error?.message ? String(error.message) : String(error);
                    rebateResult = {
                        submitted: false,
                        endpoint: rebateConfig.endpoint || 'unknown',
                        address: rebateConfig.address,
                        error: message,
                    };
                    console.warn(`⚠️ [Rebate] Submit failed: ${message}`);
                }
            })()
            : null;

        // Send bundle directly - no simulation
        // On-chain verification happens asynchronously via the bundle status monitor
        let bundleId: string | undefined;
        try {
            bundleId = await this.jitoClient.sendBundle([transaction]);
        } catch (error) {
            if (senderPromise) {
                await senderPromise;
            }
            if (rebatePromise) {
                await rebatePromise;
            }
            if (senderResult?.submitted) {
                console.warn('⚠️ [Jito] Bundle submission failed, but Sender submitted the tx');
                return {
                    signature,
                    bundleId,
                    tipLamports,
                    sender: senderResult,
                    rebate: rebateResult,
                };
            }
            throw error;
        }
        if (senderPromise) {
            await senderPromise;
        }
        if (rebatePromise) {
            await rebatePromise;
        }

        bundleTracks.set(bundleId, {
            signature,
            tipLamports,
            createdAt: Date.now(),
            seen: new Set<string>(),
            estimatedCu: estimatedCu > 0 ? estimatedCu : undefined,
            poolIds: routePoolIds,
            recorded: false,
        });
        recordBundleDebug({
            signature,
            bundleId,
            transaction,
            lookupTables: addressLookupTables,
        });

        // Store bundle for end-of-cycle on-chain verification
        pendingBundles.push({
            bundleId,
            signature,
            tipLamports,
            timestamp: Date.now(),
            estimatedCu: estimatedCu > 0 ? estimatedCu : undefined,
            poolIds: routePoolIds,
            recorded: false,
        });

        return {
            signature,
            bundleId,
            tipLamports,
            sender: senderResult,
            rebate: rebateResult,
        };
    }

    /**
     * Wait for bundle to be confirmed
     * @param bundleId - Bundle ID
     * @param lastValidBlockHeight - Last valid block height
     * @returns Transaction signature
     */
    private async waitForBundleConfirmation(
        bundleId: string,
        lastValidBlockHeight: number
    ): Promise<string> {
        const startTime = Date.now();
        const timeout = 15000; // 15 seconds - faster feedback
        let checkCount = 0;

        while (Date.now() - startTime < timeout) {
            try {
                checkCount++;
                const bundleStatus = await this.jitoClient.getBundleStatus(bundleId);

                if (bundleStatus) {
                    console.log(`🔍 [Jito] Bundle status (${checkCount}): ${bundleStatus.confirmation_status || 'pending'}`);

                    if (bundleStatus.confirmation_status === 'confirmed' || bundleStatus.confirmation_status === 'finalized') {
                        console.log(`✅ [Jito] Bundle confirmed!`);
                        const signature = bundleStatus.transactions?.[0];
                        if (!signature) {
                            throw new Error('Bundle confirmed but no transaction signature found');
                        }
                        return signature;
                    }

                    if (bundleStatus.err) {
                        throw new Error(`Bundle failed: ${JSON.stringify(bundleStatus.err)}`);
                    }
                }

                // Check if block height expired
                const currentBlockHeight = await this.connection.getBlockHeight('confirmed');
                if (currentBlockHeight > lastValidBlockHeight) {
                    throw new Error('Transaction expired (block height exceeded)');
                }

                // Wait before next check (faster polling)
                await new Promise((resolve) => setTimeout(resolve, 1000));
            } catch (error: any) {
                // Don't throw on status check errors, just log and continue
                if (!error.message.includes('expired') && !error.message.includes('failed')) {
                    console.warn(`⚠️ [Jito] Status check error: ${error.message}`);
                    await new Promise((resolve) => setTimeout(resolve, 1000));
                    continue;
                }
                throw error;
            }
        }

        throw new Error('Bundle confirmation timeout');
    }

    /**
     * Close the Jito client
     */
    close(): void {
        this.jitoClient.close();
    }
}

let jitoExecutorSingleton: JitoExecutor | null = null;
let jitoExecutorConnection: Connection | null = null;

export function closeJitoExecutor(): void {
    stopPendingBundleMonitor();
    stopBundleResultStream();
    jitoExecutorSingleton?.close();
    jitoExecutorSingleton = null;
    jitoExecutorConnection = null;
}

export function getJitoExecutor(connection: Connection): JitoExecutor {
    if (!jitoExecutorSingleton || jitoExecutorConnection !== connection) {
        closeJitoExecutor();
        jitoExecutorSingleton = new JitoExecutor(connection);
        jitoExecutorConnection = connection;
    }
    return jitoExecutorSingleton;
}
