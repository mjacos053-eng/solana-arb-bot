import path from 'path';
import dotenv from 'dotenv';
import BN from 'bn.js';
import { OrcaAdapter } from '../src/orca/OrcaAdapter';
import { getRpcEndpoints } from '../src/rpc/rpcConfig';
import { deriveRouterConfigPda } from '../src/execution/arbRouter';
import { owner } from '../src/raydium/config';
import { buildRouterHopPlan } from '../src/execution/routerBuilder';
import { getExecutionConfig } from '../src/execution/config';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

async function main(): Promise<void> {
    process.env.DEBUG_ORCA_ACCOUNTS = 'true';

    const rpc = getRpcEndpoints();
    const adapter = new OrcaAdapter();
    await adapter.init(rpc.scan);
    await adapter.loadAllPools();

    const pools = adapter.getAllPools();
    const baseMint = process.env.BASE_ADDRESS_TOKEN || 'So11111111111111111111111111111111111111112';
    const basePools = pools.filter((item) => item.tokenA.address === baseMint || item.tokenB.address === baseMint);
    if (basePools.length === 0) {
        throw new Error(`No Orca pool found for base mint ${baseMint}`);
    }

    const amount = Number(process.env.BASE_AMOUNT_TOKEN || 1);
    const amountIn = new BN(Math.floor(amount * 1e9).toString());
    const [configPda] = deriveRouterConfigPda(owner.publicKey);
    const execConfig = getExecutionConfig();

    let lastError: string | null = null;
    const maxAttempts = Math.min(basePools.length, 20);
    for (let i = 0; i < maxAttempts; i += 1) {
        const pool = basePools[i];
        try {
            console.log(
                `[Orca Debug] Trying pool ${pool.id} ${pool.tokenA.symbol}/${pool.tokenB.symbol} with base ${baseMint}`
            );
            await buildRouterHopPlan({
                adapter,
                pool,
                inputMint: baseMint,
                amountIn,
                hopAmountIn: amountIn,
                slippageBps: execConfig.maxSlippageBps,
                authority: configPda,
                quiet: false,
            });
            console.log('[Orca Debug] Success');
            return;
        } catch (error: any) {
            const message = error?.message ? String(error.message) : String(error);
            lastError = message;
            console.warn(`[Orca Debug] Pool failed: ${message}`);
        }
    }

    throw new Error(lastError ?? 'No Orca pools succeeded');
}

main().catch((error) => {
    const message = error?.message ? String(error.message) : String(error);
    console.error(`[Orca Debug] Failed: ${message}`);
    process.exit(1);
});
