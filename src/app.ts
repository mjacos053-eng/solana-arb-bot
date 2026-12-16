import { RaydiumAdapter } from './raydium/RaydiumAdapter';
import { OrcaAdapter } from './orca/OrcaAdapter';
import { MeteoraAdapter } from './meteora/MeteoraAdapter';
import { PhoenixAdapter } from './phoenix/PhoenixAdapter';
import { LifinityAdapter } from './lifinity/LifinityAdapter';
import { OpenbookAdapter } from './openbook/OpenbookAdapter';
import { buildRoutes } from './scanner/routes';
import { runHybridProfitScanner, runOptimizedScannerLoop, runScannerLoop } from './scanner/scanner';
import { toBN } from '@raydium-io/raydium-sdk-v2';
import { createPauseController } from './pause';
import { getRpcEndpoints } from './rpc/rpcConfig';
import { startRpcWarmup } from './rpc/rpcWarmup';
import { syncAltsFromBlockchain } from './execution/altScanner';
import { prepopulateAltWithRoutes, primeAltLookupCache, startAltCacheRefresher, stopAltCacheRefresher } from './execution/alt';
import { getExecutionConfig, ExecutionConfig } from './execution/config';
import { Connection, LAMPORTS_PER_SOL, PublicKey } from '@solana/web3.js';
import { owner } from './raydium/config';
import { getJitoConfig } from './jito/jitoClient';
import { closeJitoExecutor } from './jito/jitoExecutor';
import BN from 'bn.js';
import { precreateTokenAccounts } from './execution/ataPrecreate';
import { ensureRouterConfig } from './execution/arbRouter';
import { getBacktestLogger } from './backtest';

export class App {
    async start(options?: { stopAfterDeal?: boolean }): Promise<void> {
        // Print startup banner
        this.printStartupBanner();

        const WSOL_MINT = "So11111111111111111111111111111111111111112";
        const BASE_ADDRESS_TOKEN = process.env.BASE_ADDRESS_TOKEN || WSOL_MINT;
        if (BASE_ADDRESS_TOKEN !== WSOL_MINT) {
            console.error(`❌ BASE_ADDRESS_TOKEN must be WSOL (${WSOL_MINT}) for safe execution.`);
            console.error(`   Current: ${BASE_ADDRESS_TOKEN}`);
            process.exit(1);
        }
        const AMOUNT_IN = toBN(process.env.BASE_AMOUNT_TOKEN || 1, 9);
        const pauseController = createPauseController();
        pauseController.startListening();
        process.on('exit', () => {
            pauseController.stopListening();
            stopAltCacheRefresher();
            closeJitoExecutor();
            getBacktestLogger().close();
        });

        const adapters = [
            new RaydiumAdapter(),
            new OrcaAdapter(),
            new MeteoraAdapter(),
            // new PhoenixAdapter(), // Disabled: Router execution not implemented
            // new LifinityAdapter(), // Lifinity shut down Dec 2025
            // new OpenbookAdapter(), // Only 1 market, not worth the complexity
        ];

        // Get RPC endpoints from configuration
        const rpcEndpoints = getRpcEndpoints();
        this.printRpcConfig(rpcEndpoints);
        const executeConnection = new Connection(rpcEndpoints.execute, 'confirmed');
        startRpcWarmup(executeConnection, 'execute');
        const executionConfig = getExecutionConfig();

        // Check wallet balance
        try {
            const connection = new Connection(rpcEndpoints.scan, 'confirmed');
            await this.checkWalletBalance(connection);
        } catch (error: any) {
            console.warn(`⚠️ Wallet balance check failed: ${error.message}`);
        }

        // Sync ALTs from blockchain before starting (ensures we don't create duplicates)
        try {
            const connection = new Connection(rpcEndpoints.scan, 'confirmed');
            await syncAltsFromBlockchain({ connection, owner: owner.publicKey });
        } catch (error: any) {
            console.warn(`⚠️ ALT sync failed: ${error.message}`);
        }

        // Initialize adapters with scan RPC (high volume operations)
        for (const adapter of adapters) {
            await adapter.init(rpcEndpoints.scan);
            await adapter.loadAllPools();
            console.log(`🔍 [${adapter.name}] Loaded pools: ${adapter.getAllPools().length}`);
        }

        // Pre-populate ALT with all pool addresses to avoid per-route setup costs
        try {
            console.log(`\n🔧 ALT Config: enabled=${executionConfig.altEnabled}, autoExtend=${executionConfig.altAutoExtend}`);

            if (executionConfig.altEnabled) {
                console.log('🚀 Pre-populating ALT with all route addresses...');
                const result = await prepopulateAltWithRoutes({
                    connection: executeConnection,
                    payer: owner,
                    adapters,
                    config: executionConfig,
                });
                if (result.success) {
                    console.log(`✅ ${result.details}\n`);
                } else {
                    throw new Error(result.details || 'ALT pre-population failed');
                }
            } else {
                console.log(`⏭️  Skipping ALT pre-population (ALT disabled)\n`);
            }

            if (executionConfig.altEnabled) {
                await primeAltLookupCache({ connection: executeConnection, payer: owner, reason: 'startup' });
                startAltCacheRefresher({ connection: executeConnection, payer: owner });
            }
        } catch (error: any) {
            console.error(`❌ ALT pre-population failed: ${error.message}\n`);
            throw error;
        }

        const allRoutes = buildRoutes(adapters, BASE_ADDRESS_TOKEN);

        console.log(`\n🧭 [ALL] Total routes found: ${allRoutes.length}`);

        // Print execution configuration
        this.printExecutionConfig(executionConfig, AMOUNT_IN);

        if (executionConfig.enabled) {
        const baseMint = new PublicKey(BASE_ADDRESS_TOKEN);
        let routerConfig: PublicKey;
        try {
            const routerInit = await ensureRouterConfig({
                connection: executeConnection,
                baseMint,
                minProfitLamports: new BN(executionConfig.minProfitLamports),
                quiet: executionConfig.quiet,
            });
            routerConfig = routerInit.config;
        } catch (error: any) {
            console.error(`❌ Router config initialization failed: ${error.message}`);
            throw error;
        }

        // Pre-create required ATAs so execution never pays rent mid-trade
        try {
            await precreateTokenAccounts({
                routes: allRoutes,
                rpcUrl: rpcEndpoints.execute,
                quiet: executionConfig.quiet,
                routerConfig,
            });
        } catch (error: any) {
            console.error(`❌ ATA pre-creation failed: ${error.message}`);
            throw error;
        }
        } else { console.log("⏭️  Skipping router & ATA init (EXECUTION_ENABLED=false)"); }

        console.log('\n🚀 Starting arbitrage scanner...\n');
        const scannerMode = (process.env.SCANNER_MODE || 'hybrid').toLowerCase();
        const scannerOptions = {
            allRoutes,
            adapters,
            baseToken: BASE_ADDRESS_TOKEN,
            AMOUNT_IN,
            pauseController,
            stopAfterDeal: options?.stopAfterDeal,
            scanRpcUrl: rpcEndpoints.scan,
            executeRpcUrl: rpcEndpoints.execute, // Use execute RPC for transactions
        };

        console.log(`Scanner mode: ${scannerMode}`);
        if (scannerMode === 'simple' || scannerMode === 'basic' || scannerMode === 'legacy') {
            await runScannerLoop(scannerOptions);
        } else if (scannerMode === 'optimized' || scannerMode === 'golden') {
            await runOptimizedScannerLoop(scannerOptions);
        } else {
            if (scannerMode !== 'hybrid') {
                console.warn(`Unknown SCANNER_MODE='${scannerMode}', defaulting to hybrid`);
            }
            await runHybridProfitScanner(scannerOptions);
        }

        if (options?.stopAfterDeal) {
            pauseController.stopListening();
        }
    }

    private printStartupBanner(): void {
        const jitoConfig = getJitoConfig();

        console.log('\n╔════════════════════════════════════════════════════════════╗');
        console.log('║                                                            ║');
        console.log('║        🤖  SOLANA ARBITRAGE BOT - DEV-JITO BRANCH  🤖     ║');
        console.log('║                                                            ║');
        console.log('╚════════════════════════════════════════════════════════════╝\n');

        console.log('📊 Bot Configuration:');
        console.log(`   💼 Wallet: ${owner.publicKey.toBase58()}`);
        console.log(`   ${jitoConfig.enabled ? '🟢' : '🔴'} Jito MEV Protection: ${jitoConfig.enabled ? 'ENABLED' : 'DISABLED'}`);
        if (jitoConfig.enabled) {
            console.log(`   💎 Jito Tip: ${(jitoConfig.minTipLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL (static)`);
            console.log(`   🌐 Jito Block Engine: ${jitoConfig.blockEngineUrl}`);
        }
        console.log('');
    }

    private printRpcConfig(rpcEndpoints: { scan: string; execute: string }): void {
        console.log('🌐 RPC Configuration:');
        console.log(`   📡 Scan RPC:    ${this.maskRpcUrl(rpcEndpoints.scan)}`);
        console.log(`   ⚡ Execute RPC: ${this.maskRpcUrl(rpcEndpoints.execute)}`);
        console.log('');
    }

    private async checkWalletBalance(connection: Connection): Promise<void> {
        try {
            const balance = await connection.getBalance(owner.publicKey);
            const solBalance = balance / LAMPORTS_PER_SOL;

            console.log('💰 Wallet Balance:');
            console.log(`   💵 SOL: ${solBalance.toFixed(6)} SOL (${balance} lamports)`);

            if (solBalance < 0.01) {
                console.warn(`   ⚠️  WARNING: Low balance! Need at least 0.01 SOL for transactions`);
            } else if (solBalance < 0.05) {
                console.warn(`   ⚠️  WARNING: Balance getting low. Recommended: >0.05 SOL`);
            } else {
                console.log(`   ✅ Balance sufficient for trading`);
            }
            console.log('');
        } catch (error: any) {
            console.error(`   ❌ Failed to check balance: ${error.message}\n`);
        }
    }

    private printExecutionConfig(config: ExecutionConfig, amountIn: BN): void {
        const jitoConfig = getJitoConfig();

        console.log('⚙️  Execution Configuration:');
        // Use string division for large BN numbers to avoid overflow
        const amountInSOL = Number(amountIn.toString()) / LAMPORTS_PER_SOL;
        console.log(`   🎯 Base Amount: ${amountInSOL.toFixed(9)} SOL`);
        console.log(`   📊 Min Profit: ${config.minProfitLamports} lamports (${(config.minProfitLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL)`);
        console.log(`   ⛽ Compute Limit: ${config.computeUnitLimit.toLocaleString()}`);

        if (jitoConfig.enabled) {
            console.log(`   💎 Jito Tip: ${(jitoConfig.minTipLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL (static)`);
            console.log(`   💸 Est. Total Fee: ~${(0.000005 + jitoConfig.minTipLamports / LAMPORTS_PER_SOL).toFixed(6)} SOL`);
        } else {
            console.log(`   💰 Priority Fee: ${config.priorityFeeMicroLamports} microlamports`);
            const priorityFeeSOL = (config.priorityFeeMicroLamports * config.computeUnitLimit) / 1_000_000 / LAMPORTS_PER_SOL;
            console.log(`   💸 Est. Total Fee (Base + Priority): ~${(0.000005 + priorityFeeSOL).toFixed(6)} SOL`);
        }

        console.log(`   🔧 Account Mode: ${config.accountMode}`);
        console.log(`   🚀 Fast Mode: ${config.fastMode ? 'ON' : 'OFF'}`);
        console.log(`   🤫 Quiet Mode: ${config.quiet ? 'ON' : 'OFF'}`);
        console.log(`   ✈️  Skip Preflight: ${config.skipPreflight ? 'YES' : 'NO'}`);

        if (config.altEnabled) {
            console.log(`   📋 Address Lookup Tables: ENABLED`);
            console.log(`      - Auto Create: ${config.altAutoCreate ? 'YES' : 'NO'}`);
            console.log(`      - Auto Extend: ${config.altAutoExtend ? 'YES' : 'NO'}`);
        } else {
            console.log(`   📋 Address Lookup Tables: DISABLED`);
        }
        console.log(`   🧯 Circuit Breaker: minSOL=${config.circuitBreakerMinSol}, maxFailures=${config.circuitBreakerMaxFailures}`);
    }

    private maskRpcUrl(url: string): string {
        try {
            const urlObj = new URL(url);
            // Mask API key in path
            const maskedPath = urlObj.pathname.replace(/\/([a-zA-Z0-9]{8})[a-zA-Z0-9]+/, '/$1***');
            return `${urlObj.protocol}//${urlObj.host}${maskedPath}`;
        } catch {
            // If not a valid URL, try to mask any long alphanumeric sequences
            return url.replace(/([a-zA-Z0-9]{8})[a-zA-Z0-9]{8,}/g, '$1***');
        }
    }

}
