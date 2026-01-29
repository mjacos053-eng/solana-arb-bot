import { Connection } from '@solana/web3.js';
import { sendTelegramMessage } from '../telegram/bot';
import { broadcastRawTransaction, getBroadcastConnections } from './txBroadcast';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import { getRebroadcastConfig, getRebroadcastConnections } from './rebroadcast';

type PendingTx = {
    signature: string;
    rawTxBase64: string;
    lastValidBlockHeight: number;
    createdAt: number;
    attempts: number;
    lastBroadcastSlot: number | null;
    lastBroadcastAt: number | null;
};

const pendingTransactions: PendingTx[] = [];

const DEFAULT_STATUS_INTERVAL_MS = 5 * 1000;
const DEFAULT_RETRY_SLOT_DELAY = 2;
const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_PENDING_TRANSACTIONS = 1000;

const STATUS_INTERVAL_MS = parseNumberEnv(process.env.TX_STATUS_CHECK_INTERVAL_MS, DEFAULT_STATUS_INTERVAL_MS);
const RETRY_SLOT_DELAY = Math.max(1, Math.floor(parseNumberEnv(process.env.TX_RETRY_SLOT_DELAY, DEFAULT_RETRY_SLOT_DELAY)));
const RETRY_MAX_ATTEMPTS = Math.max(0, Math.floor(parseNumberEnv(process.env.TX_RETRY_MAX_ATTEMPTS, DEFAULT_RETRY_MAX_ATTEMPTS)));
const SKIP_PREFLIGHT = parseBoolEnv(process.env.SKIP_PREFLIGHT, false);
const MAX_PENDING_TRANSACTIONS = Math.max(0, Math.floor(parseNumberEnv(process.env.MAX_PENDING_TRANSACTIONS, DEFAULT_MAX_PENDING_TRANSACTIONS)));
const rebroadcastConfig = getRebroadcastConfig();
const REBROADCAST_ENABLED = rebroadcastConfig.enabled;
const REBROADCAST_INTERVAL_MS = rebroadcastConfig.intervalMs;
const REBROADCAST_MAX_ATTEMPTS = rebroadcastConfig.maxAttempts;

let txStatusInterval: NodeJS.Timeout | null = null;
let txStatusRunning = false;
let lastQueueFullLogAt = 0;
let txRebroadcastInterval: NodeJS.Timeout | null = null;
let txRebroadcastRunning = false;

export function enqueuePendingTransaction(args: {
    signature: string;
    rawTx: Buffer;
    lastValidBlockHeight: number;
}): void {
    if (MAX_PENDING_TRANSACTIONS > 0 && pendingTransactions.length >= MAX_PENDING_TRANSACTIONS) {
        pendingTransactions.shift();
        const now = Date.now();
        if (now - lastQueueFullLogAt > 60_000) {
            console.warn(`⚠️ [TX] Pending queue full (${MAX_PENDING_TRANSACTIONS}). Dropping oldest tx.`);
            lastQueueFullLogAt = now;
        }
    }
    pendingTransactions.push({
        signature: args.signature,
        rawTxBase64: args.rawTx.toString('base64'),
        lastValidBlockHeight: args.lastValidBlockHeight,
        createdAt: Date.now(),
        attempts: 1,
        lastBroadcastSlot: null,
        lastBroadcastAt: Date.now(),
    });
}

export function startPendingTxMonitor(connection: Connection): void {
    if (!Number.isFinite(STATUS_INTERVAL_MS) || STATUS_INTERVAL_MS <= 0) return;
    if (txStatusInterval) return;

    txStatusInterval = setInterval(async () => {
        if (txStatusRunning) return;
        txStatusRunning = true;
        try {
            await checkPendingTransactions(connection);
        } catch (error: any) {
            console.warn(`⚠️ [TX] Pending tx monitor error: ${error.message}`);
        } finally {
            txStatusRunning = false;
        }
    }, STATUS_INTERVAL_MS);

    if (typeof txStatusInterval.unref === 'function') {
        txStatusInterval.unref();
    }

    console.log(`⏲️  [TX] Pending tx monitor enabled: every ${Math.round(STATUS_INTERVAL_MS / 1000)}s`);

    if (REBROADCAST_ENABLED && REBROADCAST_INTERVAL_MS > 0 && !txRebroadcastInterval) {
        txRebroadcastInterval = setInterval(async () => {
            if (txRebroadcastRunning) return;
            txRebroadcastRunning = true;
            try {
                await rebroadcastPendingTransactions(connection);
            } catch (error: any) {
                console.warn(`⚠️ [TX] Rebroadcast loop error: ${error.message}`);
            } finally {
                txRebroadcastRunning = false;
            }
        }, REBROADCAST_INTERVAL_MS);

        if (typeof txRebroadcastInterval.unref === 'function') {
            txRebroadcastInterval.unref();
        }

            console.log(`🔁 [TX] Aggressive rebroadcast enabled: every ${REBROADCAST_INTERVAL_MS}ms`);
    }
}

export async function checkPendingTransactions(connection: Connection): Promise<void> {
    if (pendingTransactions.length === 0) return;

    const [currentSlot, currentBlockHeight] = await Promise.all([
        connection.getSlot('processed'),
        connection.getBlockHeight('processed'),
    ]);

    const signatures = pendingTransactions.map((tx) => tx.signature);
    const statusResult = await connection.getSignatureStatuses(signatures, { searchTransactionHistory: true });

    let confirmed = 0;
    let failed = 0;
    let pending = 0;
    let retried = 0;

    const remaining: PendingTx[] = [];
    const results: string[] = [];

    const broadcastConnections = [connection, ...getBroadcastConnections(connection)];

    for (let i = 0; i < pendingTransactions.length; i += 1) {
        const tx = pendingTransactions[i];
        const status = statusResult.value[i];

        if (status?.err) {
            failed += 1;
            console.log(`❌ [TX] ${tx.signature.slice(0, 8)}... failed: ${JSON.stringify(status.err)}`);
            results.push(`❌ TX failed: ${JSON.stringify(status.err)}\n🔗 https://solscan.io/tx/${tx.signature}`);
            continue;
        }

        const confirmationStatus = status?.confirmationStatus;
        if (confirmationStatus === 'confirmed' || confirmationStatus === 'finalized') {
            confirmed += 1;
            console.log(`✅ [TX] ${tx.signature.slice(0, 8)}... ${confirmationStatus}`);
            results.push(`✅ TX ${confirmationStatus}\n🔗 https://solscan.io/tx/${tx.signature}`);
            continue;
        }

        if (currentBlockHeight > tx.lastValidBlockHeight) {
            failed += 1;
            console.log(`❌ [TX] ${tx.signature.slice(0, 8)}... expired (blockhash)`);
            results.push(`❌ TX expired (blockhash)\n🔗 https://solscan.io/tx/${tx.signature}`);
            continue;
        }

        pending += 1;
        if (!REBROADCAST_ENABLED) {
            const lastSlot = tx.lastBroadcastSlot ?? -Infinity;
            const canRetry = RETRY_MAX_ATTEMPTS === 0 || tx.attempts < RETRY_MAX_ATTEMPTS;
            const backoffSlots = Math.max(
                RETRY_SLOT_DELAY,
                Math.floor(RETRY_SLOT_DELAY * Math.pow(2, Math.max(0, tx.attempts - 1)))
            );
            if (canRetry && currentSlot - lastSlot >= backoffSlots) {
                try {
                    const rawTx = Buffer.from(tx.rawTxBase64, 'base64');
                    await broadcastRawTransaction({
                        rawTx,
                        signature: tx.signature,
                        connections: broadcastConnections,
                        skipPreflight: SKIP_PREFLIGHT,
                    });
                    tx.attempts += 1;
                    tx.lastBroadcastSlot = currentSlot;
                    retried += 1;
                    const maxLabel = RETRY_MAX_ATTEMPTS === 0 ? '∞' : String(RETRY_MAX_ATTEMPTS);
                    console.log(`🔁 [TX] Re-broadcast ${tx.signature.slice(0, 8)}... (attempt ${tx.attempts}/${maxLabel})`);
                } catch (error: any) {
                    tx.attempts += 1;
                    tx.lastBroadcastSlot = currentSlot;
                    console.warn(`⚠️ [TX] Re-broadcast failed ${tx.signature.slice(0, 8)}...: ${error.message}`);
                }
            }
        }

        remaining.push(tx);
    }

    pendingTransactions.length = 0;
    pendingTransactions.push(...remaining);

    if (results.length > 0) {
        const summary = [
            `📊 TX Status Report: ${signatures.length} tx(s)`,
            `✅ ${confirmed} confirmed | ❌ ${failed} failed | ⏳ ${pending} pending | 🔁 ${retried} retried`,
            '',
            ...results,
        ].join('\n');
        void sendTelegramMessage(summary);
    }
}

async function rebroadcastPendingTransactions(connection: Connection): Promise<void> {
    if (!REBROADCAST_ENABLED || pendingTransactions.length === 0) return;

    const currentBlockHeight = await connection.getBlockHeight('processed');
    const broadcastConnections = getRebroadcastConnections(connection, rebroadcastConfig);
    const maxLabel = REBROADCAST_MAX_ATTEMPTS === 0 ? '∞' : String(REBROADCAST_MAX_ATTEMPTS);

    for (const tx of pendingTransactions) {
        if (currentBlockHeight > tx.lastValidBlockHeight) continue;
        if (REBROADCAST_MAX_ATTEMPTS > 0 && tx.attempts >= REBROADCAST_MAX_ATTEMPTS) continue;
        const lastBroadcastAt = tx.lastBroadcastAt ?? 0;
        if (Date.now() - lastBroadcastAt < REBROADCAST_INTERVAL_MS) continue;

        try {
            const rawTx = Buffer.from(tx.rawTxBase64, 'base64');
            await broadcastRawTransaction({
                rawTx,
                signature: tx.signature,
                connections: broadcastConnections,
                skipPreflight: SKIP_PREFLIGHT,
                maxRetries: 0,
            });
        } catch (error: any) {
            console.warn(`⚠️ [TX] Rebroadcast failed ${tx.signature.slice(0, 8)}...: ${error.message}`);
        } finally {
            tx.attempts += 1;
            tx.lastBroadcastAt = Date.now();
            if (tx.attempts === 2 || tx.attempts % 5 === 0) {
                console.log(`🔁 [TX] Rebroadcast ${tx.signature.slice(0, 8)}... (attempt ${tx.attempts}/${maxLabel})`);
            }
        }
    }
}
