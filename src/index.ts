import path from 'path';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../.env') });

import { App } from './app';
import { scanWalletAndRecord } from './execution/scanWallet';
import { closeRentAccounts } from './execution/closeRents';
import { syncAltsFromBlockchain } from './execution/altScanner';
import { analyzeTrade } from './execution/analyzeTrade';
import { Connection, clusterApiUrl } from '@solana/web3.js';
import { owner } from './raydium/config';
import { ARB_ROUTER_PROGRAM_ID } from './execution/arbRouter';
import { getRouterConfigStatus, setRouterPaused } from './execution/routerAdmin';
import { getRpcEndpoints } from './rpc/rpcConfig';
import fs from 'fs';

// Setup file logging with timestamp
function setupFileLogging() {
    const logsDir = path.resolve(__dirname, '../logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logFile = path.join(logsDir, `run-${timestamp}.log`);

    const logStream = fs.createWriteStream(logFile, { flags: 'a' });

    // Store original console methods
    const originalLog = console.log;
    const originalWarn = console.warn;
    const originalError = console.error;

    // Helper to format log entry with timestamp
    const formatLog = (level: string, args: any[]) => {
        const time = new Date().toISOString();
        const message = args.map(arg =>
            typeof arg === 'object' ? JSON.stringify(arg, null, 2) : String(arg)
        ).join(' ');
        return `[${time}] [${level}] ${message}\n`;
    };

    // Override console methods to write to both console and file
    console.log = (...args: any[]) => {
        originalLog.apply(console, args);
        logStream.write(formatLog('INFO', args));
    };

    console.warn = (...args: any[]) => {
        originalWarn.apply(console, args);
        logStream.write(formatLog('WARN', args));
    };

    console.error = (...args: any[]) => {
        originalError.apply(console, args);
        logStream.write(formatLog('ERROR', args));
    };

    console.log(`📝 Logging to: ${logFile}`);
}

function parseBooleanArg(value: string): boolean | null {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) return false;
    return null;
}

(async () => {
    setupFileLogging();
    const args = new Set(process.argv.slice(2));
    const stopAfterDeal = args.has('--once') || args.has('--one-deal') || args.has('--single-deal');
    const scanWallet = args.has('--scan-wallet') || args.has('--scan-wallet-accounts');
    const closeRents = args.has('--close-rents') || args.has('--close-rent-accounts');
    const syncAlts = args.has('--sync-alts') || args.has('--scan-alts');
    const pauseRouter = args.has('--pause-router') || args.has('--router-pause');
    const resumeRouter = args.has('--resume-router') || args.has('--router-resume');
    const routerStatus = args.has('--router-status') || args.has('--check-router-config');

    // Check for --analyze-trade <signature or URL>
    const argv = process.argv.slice(2);
    const analyzeIdx = argv.findIndex(a => a === '--analyze-trade');
    if (analyzeIdx !== -1) {
        const txInput = argv[analyzeIdx + 1];
        if (!txInput) {
            console.error('❌ Usage: npm run dev -- --analyze-trade <signature or solscan URL>');
            process.exit(1);
        }
        await analyzeTrade(txInput);
        return;
    }

    if (pauseRouter && resumeRouter) {
        console.error('❌ Use only one of --pause-router or --resume-router');
        process.exit(1);
    }

    let routerSetPaused: boolean | undefined;
    const setPausedIdx = argv.findIndex(a => a === '--router-set-paused' || a === '--set-router-paused');
    if (setPausedIdx !== -1) {
        const rawValue = argv[setPausedIdx + 1];
        if (!rawValue) {
            console.error('❌ Usage: --router-set-paused <true|false>');
            process.exit(1);
        }
        const parsed = parseBooleanArg(rawValue);
        if (parsed === null) {
            console.error('❌ --router-set-paused must be true or false');
            process.exit(1);
        }
        routerSetPaused = parsed;
    }
    if (pauseRouter) routerSetPaused = true;
    if (resumeRouter) routerSetPaused = false;

    if (routerStatus || routerSetPaused !== undefined) {
        const rpcEndpoints = getRpcEndpoints();
        const connection = new Connection(rpcEndpoints.execute, 'confirmed');

        if (routerStatus) {
            const status = await getRouterConfigStatus(connection);
            if (!status.exists) {
                console.log(`❌ Router config not found at ${status.address.toBase58()}`);
            } else {
                console.log('✅ Router config status:');
                console.log(`   Address: ${status.address.toBase58()}`);
                console.log(`   Program owner: ${status.programOwner?.toBase58() || 'unknown'}`);
                console.log(`   Config owner: ${status.owner?.toBase58() || 'unknown'}`);
                console.log(`   Base mint: ${status.baseMint?.toBase58() || 'unknown'}`);
                console.log(`   Bump: ${typeof status.bump === 'number' ? status.bump : 'unknown'}`);
                console.log(`   Is paused: ${typeof status.isPaused === 'boolean' ? status.isPaused : 'unknown (needs migration)'}`);
                console.log(`   Data length: ${status.dataLength ?? 'unknown'} bytes`);
                if (status.needsMigration) {
                    console.warn('⚠️  Config needs migration before pause can be toggled');
                }
                if (status.programOwner && !status.programOwner.equals(ARB_ROUTER_PROGRAM_ID)) {
                    console.warn(`⚠️  Config owner mismatch (expected ${ARB_ROUTER_PROGRAM_ID.toBase58()})`);
                }
            }
        }

        if (routerSetPaused !== undefined) {
            await setRouterPaused({
                connection,
                isPaused: routerSetPaused,
            });
        }

        return;
    }

    if (scanWallet) {
        await scanWalletAndRecord();
        if (!closeRents) return;
    }

    if (closeRents) {
        await closeRentAccounts();
        return;
    }

    if (syncAlts) {
        const rpcUrl = process.env.SOLANA_RPC_URL || clusterApiUrl('mainnet-beta');
        const connection = new Connection(rpcUrl, 'confirmed');
        await syncAltsFromBlockchain({ connection, owner: owner.publicKey });
        return;
    }

    // Run Solana arbitrage bot
    const app = new App();
    await app.start({ stopAfterDeal });
})();
