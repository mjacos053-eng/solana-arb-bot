import {
    ComputeBudgetProgram,
    Connection,
    PublicKey,
    TransactionInstruction,
    TransactionMessage,
    VersionedTransaction,
} from '@solana/web3.js';
import { owner } from '../raydium/config';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import {
    ARB_ROUTER_PROGRAM_ID,
    buildRouterMigrateConfigInstruction,
    buildRouterSetPausedInstruction,
    deriveRouterConfigPda,
} from './arbRouter';

const ROUTER_CONFIG_V1_TOTAL_SIZE = 8 + 32 + 32 + 1;
const ROUTER_CONFIG_TOTAL_SIZE = 8 + 32 + 32 + 1 + 1;

export type RouterConfigStatus = {
    address: PublicKey;
    exists: boolean;
    programOwner?: PublicKey;
    dataLength?: number;
    owner?: PublicKey;
    baseMint?: PublicKey;
    bump?: number;
    isPaused?: boolean;
    needsMigration?: boolean;
};

function decodeRouterConfig(data: Buffer): {
    owner: PublicKey;
    baseMint: PublicKey;
    bump: number;
    isPaused?: boolean;
} | null {
    const header = 8;
    const minLength = header + 32 + 32 + 1;
    if (data.length < minLength) return null;

    const ownerKey = new PublicKey(data.subarray(header, header + 32));
    const baseMint = new PublicKey(data.subarray(header + 32, header + 64));
    const bump = data[header + 64];
    const hasPause = data.length >= header + 32 + 32 + 1 + 1;
    const isPaused = hasPause ? data[header + 65] === 1 : undefined;

    return { owner: ownerKey, baseMint, bump, isPaused };
}

export async function getRouterConfigStatus(connection: Connection): Promise<RouterConfigStatus> {
    const [config] = deriveRouterConfigPda(owner.publicKey);
    const info = await connection.getAccountInfo(config);
    if (!info) {
        return { address: config, exists: false };
    }

    const decoded = decodeRouterConfig(info.data);
    return {
        address: config,
        exists: true,
        programOwner: info.owner,
        dataLength: info.data.length,
        owner: decoded?.owner,
        baseMint: decoded?.baseMint,
        bump: decoded?.bump,
        isPaused: decoded?.isPaused,
        needsMigration: info.data.length < ROUTER_CONFIG_TOTAL_SIZE,
    };
}

async function sendAdminTransaction(args: {
    connection: Connection;
    instructions: TransactionInstruction[];
    priorityFeeMicroLamports?: number;
    skipPreflight?: boolean;
}): Promise<string> {
    const { connection, instructions } = args;
    const priorityFeeMicroLamports = args.priorityFeeMicroLamports ?? 0;
    const skipPreflight = args.skipPreflight ?? false;
    const computeIxs: TransactionInstruction[] = [];
    if (priorityFeeMicroLamports > 0) {
        computeIxs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports }));
    }

    const latest = await connection.getLatestBlockhash('confirmed');
    const message = new TransactionMessage({
        payerKey: owner.publicKey,
        recentBlockhash: latest.blockhash,
        instructions: [...computeIxs, ...instructions],
    }).compileToV0Message([]);
    const tx = new VersionedTransaction(message);
    tx.sign([owner]);
    const signature = await connection.sendTransaction(tx, {
        skipPreflight,
        maxRetries: 2,
    });
    await connection.confirmTransaction(
        {
            signature,
            blockhash: latest.blockhash,
            lastValidBlockHeight: latest.lastValidBlockHeight,
        },
        'confirmed'
    );
    return signature;
}

export async function setRouterPaused(args: {
    connection: Connection;
    isPaused: boolean;
    priorityFeeMicroLamports?: number;
    skipPreflight?: boolean;
    quiet?: boolean;
}): Promise<{ signature: string; config: PublicKey; migrated: boolean }> {
    const status = await getRouterConfigStatus(args.connection);
    if (!status.exists) {
        throw new Error(`Router config not found at ${status.address.toBase58()}`);
    }
    if (!status.programOwner || !status.programOwner.equals(ARB_ROUTER_PROGRAM_ID)) {
        throw new Error(`Router config owner mismatch (${status.programOwner?.toBase58() || 'unknown'})`);
    }

    const priorityFeeMicroLamports =
        args.priorityFeeMicroLamports ?? parseNumberEnv(process.env.PRIORITY_FEE_MICROLAMPORTS, 0);
    const skipPreflight = args.skipPreflight ?? parseBoolEnv(process.env.SKIP_PREFLIGHT, false);
    let migrated = false;

    const instructions: TransactionInstruction[] = [];
    if (status.needsMigration) {
        const dataLength = status.dataLength ?? 0;
        if (dataLength < ROUTER_CONFIG_V1_TOTAL_SIZE) {
            throw new Error(`Router config data too small to migrate (${dataLength} bytes)`);
        }
        instructions.push(
            buildRouterMigrateConfigInstruction({
                owner: owner.publicKey,
                config: status.address,
            })
        );
        migrated = true;
    }

    const setPausedIx = buildRouterSetPausedInstruction({
        owner: owner.publicKey,
        config: status.address,
        isPaused: args.isPaused,
    });
    instructions.push(setPausedIx);
    const signature = await sendAdminTransaction({
        connection: args.connection,
        instructions,
        priorityFeeMicroLamports,
        skipPreflight,
    });
    if (!args.quiet) {
        if (migrated) {
            console.log(`OK: Router config migrated (same tx)`);
        }
        console.log(`OK: Router pause set to ${args.isPaused ? 'true' : 'false'}`);
        console.log(`   Config: ${status.address.toBase58()}`);
        console.log(`   Tx: ${signature}`);
    }
    return { signature, config: status.address, migrated };
}
