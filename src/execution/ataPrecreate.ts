import { Connection, LAMPORTS_PER_SOL, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { Route } from '../types';
import { owner } from '../raydium/config';
import { getOrCreateAtaPlan } from './tokenAccounts';
import { sleep } from '../utils';

export async function precreateTokenAccounts(args: {
    routes: Route[];
    rpcUrl: string;
    quiet?: boolean;
    routerConfig?: PublicKey;
}): Promise<void> {
    const { routes, rpcUrl, quiet, routerConfig } = args;
    const mintSet = new Set<string>();
    for (const route of routes) {
        for (const hop of route.hops) {
            mintSet.add(hop.inputMint);
            mintSet.add(hop.outputMint);
        }
    }
    const mints = Array.from(mintSet);
    if (mints.length === 0) return;

    const connection = new Connection(rpcUrl, 'confirmed');
    const instructions: TransactionInstruction[] = [];
    let newCount = 0;
    let totalRentLamports = 0;
    const owners = [owner.publicKey, routerConfig].filter((value): value is PublicKey => !!value);

    if (!quiet) {
        console.log(`\n🔧 Pre-creating ATAs for ${mints.length} mints...`);
    }

    for (const mint of mints) {
        const mintKey = new PublicKey(mint);
        for (const accountOwner of owners) {
            const plan = await getOrCreateAtaPlan({
                connection,
                owner: accountOwner,
                payer: owner.publicKey,
                mint: mintKey,
                mode: 'create',
            });
            if (plan.isNew) {
                instructions.push(...plan.instructions);
                newCount += 1;
                totalRentLamports += plan.rentLamports;
            }
        }
    }

    if (instructions.length === 0) {
        if (!quiet) {
            console.log('✅ All required ATAs already exist\n');
        }
        return;
    }

    const rawBatchSize = Number(process.env.ATA_CREATE_BATCH_SIZE);
    const batchSize = Number.isFinite(rawBatchSize) && rawBatchSize > 0
        ? Math.floor(rawBatchSize)
        : 6;
    const batches = Math.ceil(instructions.length / batchSize);

    for (let i = 0; i < instructions.length; i += batchSize) {
        const batchIndex = Math.floor(i / batchSize) + 1;
        const chunk = instructions.slice(i, i + batchSize);
        const latestBlockhash = await connection.getLatestBlockhash('confirmed');
        const message = new TransactionMessage({
            payerKey: owner.publicKey,
            recentBlockhash: latestBlockhash.blockhash,
            instructions: chunk,
        }).compileToV0Message([]);
        const tx = new VersionedTransaction(message);
        tx.sign([owner]);

        const signature = await connection.sendTransaction(tx, {
            skipPreflight: false,
            maxRetries: 2,
        });
        await connection.confirmTransaction(
            {
                signature,
                blockhash: latestBlockhash.blockhash,
                lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
            },
            'confirmed'
        );

        if (!quiet) {
            console.log(`✅ ATA batch ${batchIndex}/${batches} confirmed: ${signature}`);
        }
        await sleep(200);
    }

    if (!quiet) {
        const rentSol = totalRentLamports / LAMPORTS_PER_SOL;
        console.log(`✅ Pre-created ${newCount} ATA(s), rent reserved: ${rentSol.toFixed(6)} SOL\n`);
    }
}
