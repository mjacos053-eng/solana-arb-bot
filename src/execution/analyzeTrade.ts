import { Connection, LAMPORTS_PER_SOL } from '@solana/web3.js';
import fs from 'fs';
import path from 'path';

interface TradeAnalysis {
    signature: string;
    status: 'SUCCESS' | 'FAILED' | 'NOT_FOUND';
    timestamp?: string;
    slot?: number;
    fee?: number;
    solChange?: number;
    tokenChanges?: { mint: string; symbol?: string; change: number; isUser: boolean; decimals?: number; owner?: string }[];
    expectedProfit?: number;
    actualProfit?: number;
    profitable?: boolean;
    logEntry?: string;
    signerPubkey?: string;
}

// Known token mints
const TOKEN_SYMBOLS: Record<string, string> = {
    'So11111111111111111111111111111111111111112': 'WSOL',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So': 'MSOL',
    'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1': 'BSOL',
    'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn': 'JITOSOL',
};

function extractSignature(input: string): string {
    // Handle Solscan URL or raw signature
    const match = input.match(/\/tx\/([A-Za-z0-9]+)/);
    if (match) return match[1];
    return input.trim();
}

async function findLogEntry(signature: string): Promise<string | undefined> {
    const logsDir = path.resolve(__dirname, '../../logs');

    if (!fs.existsSync(logsDir)) return undefined;

    const logFiles = fs.readdirSync(logsDir)
        .filter(f => f.endsWith('.log'))
        .sort()
        .reverse(); // Most recent first

    for (const file of logFiles) {
        const content = fs.readFileSync(path.join(logsDir, file), 'utf-8');
        const sigIndex = content.indexOf(signature);

        if (sigIndex !== -1) {
            // Find the trade block containing this signature
            // Look backwards for "🏦 Exchanges:" or "📈 Profit"
            const beforeSig = content.slice(Math.max(0, sigIndex - 2000), sigIndex);
            const afterSig = content.slice(sigIndex, sigIndex + 500);

            // Find start of trade block
            const exchangeMatch = beforeSig.lastIndexOf('🏦 Exchanges:');
            const profitMatch = beforeSig.lastIndexOf('📈');

            const startIdx = Math.max(exchangeMatch, 0);
            const relevantBefore = beforeSig.slice(startIdx);

            return relevantBefore + afterSig;
        }
    }

    return undefined;
}

function parseExpectedProfit(logEntry: string): number | undefined {
    // Look for patterns like "Profit: 0.004074675 WSOL" or "Profit*: 0.004074675"
    const match = logEntry.match(/Profit[^:]*:\s*([\d.]+)\s*(WSOL|SOL)?/i);
    if (match) {
        return parseFloat(match[1]);
    }
    return undefined;
}

function formatPubkey(value: any): string {
    return value?.toBase58?.() || value?.toString?.() || '';
}

export async function analyzeTrade(input: string): Promise<TradeAnalysis> {
    const signature = extractSignature(input);
    console.log('\n🔍 Analyzing trade:', signature.slice(0, 20) + '...');
    console.log('   Full signature:', signature);

    const rpcUrl = process.env.HELIUS_RPC_URL || 'https://api.mainnet-beta.solana.com';
    const connection = new Connection(rpcUrl, 'confirmed');

    try {
        const tx = await connection.getTransaction(signature, {
            maxSupportedTransactionVersion: 0
        });

        if (!tx) {
            console.log('\n❌ Transaction not found on-chain');
            console.log('   This could mean:');
            console.log('   - Jito bundle was rejected/expired');
            console.log('   - Transaction failed before landing');
            console.log('   - Signature is incorrect');

            return { signature, status: 'NOT_FOUND' };
        }

        const status = tx.meta?.err ? 'FAILED' : 'SUCCESS';
        const timestamp = tx.blockTime
            ? new Date(tx.blockTime * 1000).toISOString()
            : undefined;
        const fee = tx.meta?.fee || 0;

        // Calculate SOL balance change for signer (index 0)
        const preBalance = tx.meta?.preBalances[0] || 0;
        const postBalance = tx.meta?.postBalances[0] || 0;
        const solChange = (postBalance - preBalance) / LAMPORTS_PER_SOL;

        // Get signer's pubkey to filter user vs pool accounts
        // For v0 transactions, accountKeys is an object with staticAccountKeys
        const txMessage = tx.transaction.message as any;
        const accountKeys = txMessage.staticAccountKeys || txMessage.accountKeys || [];
        const signerPubkey = formatPubkey(accountKeys[0]);

        const loadedWritable = tx.meta?.loadedAddresses?.writable || [];
        const loadedReadonly = tx.meta?.loadedAddresses?.readonly || [];
        const allAccountKeys = [...accountKeys, ...loadedWritable, ...loadedReadonly];

        const solChangesByAccount = new Map<string, number>();
        const preBalances = tx.meta?.preBalances || [];
        const postBalances = tx.meta?.postBalances || [];
        const balanceLen = Math.min(preBalances.length, postBalances.length, allAccountKeys.length);
        for (let i = 0; i < balanceLen; i += 1) {
            const key = formatPubkey(allAccountKeys[i]);
            if (!key) continue;
            const change = (postBalances[i] - preBalances[i]) / LAMPORTS_PER_SOL;
            if (change !== 0) {
                solChangesByAccount.set(key, change);
            }
        }

        // Calculate token balance changes
        // Use raw amounts (string) to avoid float precision issues
        const tokenChanges: { mint: string; symbol?: string; change: number; isUser: boolean; decimals: number; owner?: string }[] = [];
        const preTokens = tx.meta?.preTokenBalances || [];
        const postTokens = tx.meta?.postTokenBalances || [];

        // Build map of pre-balances with owner info, keyed by accountIndex-mint
        const preMap = new Map<string, { amount: bigint; owner: string; decimals: number; mint: string }>();
        for (const t of preTokens) {
            const key = `${t.accountIndex}-${t.mint}`;
            const rawAmount = BigInt(t.uiTokenAmount?.amount || '0');
            preMap.set(key, {
                amount: rawAmount,
                owner: t.owner || '',
                decimals: t.uiTokenAmount?.decimals || 0,
                mint: t.mint,
            });
        }

        // Track which pre entries we've processed
        const processedKeys = new Set<string>();

        // Compare with post-balances
        for (const t of postTokens) {
            const key = `${t.accountIndex}-${t.mint}`;
            processedKeys.add(key);
            const pre = preMap.get(key) || { amount: BigInt(0), owner: '', decimals: t.uiTokenAmount?.decimals || 0, mint: t.mint };
            const postAmt = BigInt(t.uiTokenAmount?.amount || '0');
            const decimals = t.uiTokenAmount?.decimals || pre.decimals || 9;
            const divisor = Math.pow(10, decimals);
            const change = Number(postAmt - pre.amount) / divisor;
            const owner = t.owner || pre.owner || '';
            const isUser = owner === signerPubkey;

            if (Math.abs(change) > 1e-9) {
                tokenChanges.push({
                    mint: t.mint,
                    symbol: TOKEN_SYMBOLS[t.mint],
                    change,
                    isUser,
                    owner,
                    decimals,
                });
            }
        }

        // Check for accounts that existed in pre but not in post (closed/emptied)
        // This catches temp WSOL accounts that are closed during the tx
        for (const [key, pre] of preMap.entries()) {
            if (processedKeys.has(key)) continue;
            // Account was in pre but not post - it was closed/emptied
            const divisor = Math.pow(10, pre.decimals || 9);
            const change = -Number(pre.amount) / divisor; // Negative because balance went to 0
            const isUser = pre.owner === signerPubkey;

            if (Math.abs(change) > 1e-9) {
                tokenChanges.push({
                    mint: pre.mint,
                    symbol: TOKEN_SYMBOLS[pre.mint],
                    change,
                    isUser,
                    owner: pre.owner,
                    decimals: pre.decimals,
                });
            }
        }

        // Find log entry
        const logEntry = await findLogEntry(signature);
        const expectedProfit = logEntry ? parseExpectedProfit(logEntry) : undefined;

        // Calculate actual profit including WSOL (wrapped SOL)
        // CRITICAL: Only count USER's token account changes, not pool accounts!
        const userWsolChange = tokenChanges
            .filter(t => t.symbol === 'WSOL' && t.isUser)
            .reduce((sum, t) => sum + t.change, 0);

        // Total SOL-equivalent change = native SOL + user's WSOL
        const totalSolEquivalent = solChange + userWsolChange;
        const actualProfit = totalSolEquivalent + (fee / LAMPORTS_PER_SOL); // Add back fee to see gross profit
        const profitable = totalSolEquivalent > 0;

        // Print analysis
        console.log('\n═══════════════════════════════════════════════════════════');
        console.log('                    TRADE ANALYSIS');
        console.log('═══════════════════════════════════════════════════════════');
        console.log(`Status:      ${status === 'SUCCESS' ? '✅ SUCCESS' : '❌ FAILED'}`);
        console.log(`Time:        ${timestamp}`);
        console.log(`Slot:        ${tx.slot}`);
        console.log(`Fee:         ${fee} lamports (${(fee / LAMPORTS_PER_SOL).toFixed(6)} SOL)`);
        console.log('───────────────────────────────────────────────────────────');
        console.log('BALANCE CHANGES:');
        console.log(`  SOL:       ${solChange >= 0 ? '+' : ''}${solChange.toFixed(9)} SOL`);

        // Show user token changes first, then pool changes
        const userChanges = tokenChanges.filter(t => t.isUser);
        const poolChanges = tokenChanges.filter(t => !t.isUser);

        if (userChanges.length > 0) {
            console.log('  [USER ACCOUNTS]');
            for (const tc of userChanges) {
                const symbol = tc.symbol || tc.mint.slice(0, 8) + '...';
                console.log(`    ${symbol}:${' '.repeat(Math.max(1, 8 - symbol.length))}${tc.change >= 0 ? '+' : ''}${tc.change.toFixed(6)}`);
            }
        }

        if (poolChanges.length > 0) {
            console.log('  [POOL ACCOUNTS]');
            for (const tc of poolChanges) {
                const symbol = tc.symbol || tc.mint.slice(0, 8) + '...';
                console.log(`    ${symbol}:${' '.repeat(Math.max(1, 8 - symbol.length))}${tc.change >= 0 ? '+' : ''}${tc.change.toFixed(6)}`);
            }
        }

        const ownerTokenNets = new Map<string, Map<string, { mint: string; symbol: string; net: number }>>();
        for (const tc of tokenChanges) {
            const owner = tc.owner || '';
            if (!owner) continue;
            let tokenMap = ownerTokenNets.get(owner);
            if (!tokenMap) {
                tokenMap = new Map();
                ownerTokenNets.set(owner, tokenMap);
            }
            const symbol = tc.symbol || tc.mint.slice(0, 8) + '...';
            const entry = tokenMap.get(tc.mint) || { mint: tc.mint, symbol, net: 0 };
            entry.net += tc.change;
            tokenMap.set(tc.mint, entry);
        }

        const ownerSummaries = Array.from(ownerTokenNets.entries())
            .map(([owner, tokenMap]) => {
                const tokens = Array.from(tokenMap.values())
                    .filter(t => Math.abs(t.net) > 1e-9)
                    .sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
                const totalAbs = tokens.reduce((sum, t) => sum + Math.abs(t.net), 0);
                return { owner, tokens, totalAbs };
            })
            .filter(summary => summary.tokens.length > 0)
            .sort((a, b) => b.totalAbs - a.totalAbs);

        if (ownerSummaries.length > 0) {
            console.log('───────────────────────────────────────────────────────────');
            console.log('OWNER TOKEN NETS (by owner):');
            for (const summary of ownerSummaries) {
                const ownerLabel = summary.owner === signerPubkey
                    ? `${summary.owner} (fee payer)`
                    : summary.owner;
                console.log(`  ${ownerLabel}`);
                const tokens = summary.tokens;
                const maxTokens = 8;
                for (const token of tokens.slice(0, maxTokens)) {
                    const symbol = token.symbol;
                    console.log(`    ${symbol}:${' '.repeat(Math.max(1, 8 - symbol.length))}${token.net >= 0 ? '+' : ''}${token.net.toFixed(6)}`);
                }
                if (tokens.length > maxTokens) {
                    console.log(`    ... ${tokens.length - maxTokens} more token(s)`);
                }
            }
        }

        const solEntries = Array.from(solChangesByAccount.entries())
            .map(([address, change]) => ({ address, change }))
            .filter(entry => Math.abs(entry.change) > 1e-9)
            .sort((a, b) => Math.abs(b.change) - Math.abs(a.change));

        if (solEntries.length > 0) {
            console.log('───────────────────────────────────────────────────────────');
            console.log('NATIVE SOL CHANGES (by account):');
            const maxAccounts = 12;
            for (const entry of solEntries.slice(0, maxAccounts)) {
                const label = entry.address === signerPubkey
                    ? `${entry.address} (fee payer)`
                    : entry.address;
                console.log(`  ${label}: ${entry.change >= 0 ? '+' : ''}${entry.change.toFixed(9)} SOL`);
            }
            if (solEntries.length > maxAccounts) {
                console.log(`  ... ${solEntries.length - maxAccounts} more account(s)`);
            }
        }

        console.log('───────────────────────────────────────────────────────────');
        console.log('PROFIT ANALYSIS:');

        if (expectedProfit !== undefined) {
            console.log(`  Expected:  ${expectedProfit.toFixed(9)} SOL`);
        }
        console.log(`  Native SOL: ${solChange >= 0 ? '+' : ''}${solChange.toFixed(9)} SOL`);
        if (userWsolChange !== 0) {
            console.log(`  WSOL:       ${userWsolChange >= 0 ? '+' : ''}${userWsolChange.toFixed(9)} SOL (user only)`);
        }
        console.log(`  Net Total:  ${totalSolEquivalent >= 0 ? '+' : ''}${totalSolEquivalent.toFixed(9)} SOL (after fees)`);

        if (expectedProfit !== undefined && expectedProfit > 0) {
            const diff = totalSolEquivalent - expectedProfit;
            const pct = ((totalSolEquivalent / expectedProfit) * 100).toFixed(1);
            console.log(`  Diff:       ${diff >= 0 ? '+' : ''}${diff.toFixed(9)} SOL (${pct}% of expected)`);
        }

        console.log(`  Status:     ${profitable ? '✅ PROFITABLE' : '❌ LOSS'}`);

        // Check for leftover tokens in USER accounts only (sum changes per mint)
        const userNetChanges = new Map<string, { symbol: string; net: number }>();
        for (const tc of userChanges) {  // Only user accounts, not pools
            const key = tc.mint;
            const existing = userNetChanges.get(key);
            if (existing) {
                existing.net += tc.change;
            } else {
                userNetChanges.set(key, { symbol: tc.symbol || tc.mint.slice(0, 8), net: tc.change });
            }
        }

        // Find any stablecoins with significant positive NET balance in user accounts (leftover)
        const leftoverTokens = Array.from(userNetChanges.values())
            .filter(t => (t.symbol === 'USDC' || t.symbol === 'USDT') && t.net > 0.01);

        if (leftoverTokens.length > 0) {
            console.log('───────────────────────────────────────────────────────────');
            console.log('⚠️  WARNING: Leftover tokens detected!');
            for (const lt of leftoverTokens) {
                console.log(`   ${lt.symbol}: +${lt.net.toFixed(6)} (NET)`);
            }
            console.log('   This indicates swap2 did not use all output from swap1');
            console.log('   (minOut bug - should be fixed now)');
        }

        console.log('═══════════════════════════════════════════════════════════');
        console.log(`🔗 Solscan: https://solscan.io/tx/${signature}`);
        console.log('');

        if (logEntry) {
            console.log('📋 Original bot log entry:');
            console.log('───────────────────────────────────────────────────────────');
            console.log(logEntry.trim());
            console.log('───────────────────────────────────────────────────────────');
        }

        return {
            signature,
            status,
            timestamp,
            slot: tx.slot,
            fee,
            solChange,
            tokenChanges,
            expectedProfit,
            actualProfit,
            profitable,
            logEntry,
            signerPubkey,
        };

    } catch (error: any) {
        console.error('❌ Error analyzing trade:', error.message);
        return { signature, status: 'NOT_FOUND' };
    }
}
