import { createHash } from 'crypto';
import BN from 'bn.js';
import {
    AccountMeta,
    Connection,
    PublicKey,
    SystemProgram,
    TransactionInstruction,
    TransactionMessage,
    VersionedTransaction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { owner } from '../raydium/config';

export const ARB_ROUTER_PROGRAM_ID = new PublicKey(
    process.env.ARB_ROUTER_PROGRAM_ID || '8Vyogk2Gq8nidQrhDJ7h9atZ3Ki9rhuGT8U3zVoU4EvZ'
);
const ROUTER_CONFIG_SEED = Buffer.from('config');
const ROUTER_CONFIG_SIZE = 32 + 32 + 1 + 1 + 8 + 8 + 8;
const ROUTER_CONFIG_TOTAL_SIZE = 8 + ROUTER_CONFIG_SIZE;

export function deriveRouterConfigPda(authority: PublicKey): [PublicKey, number] {
    return PublicKey.findProgramAddressSync([ROUTER_CONFIG_SEED, authority.toBuffer()], ARB_ROUTER_PROGRAM_ID);
}

function discriminator(name: string): Buffer {
    const hash = createHash('sha256').update(`global:${name}`).digest();
    return hash.subarray(0, 8);
}

const INIT_DISCRIMINATOR = discriminator('initialize');
const DEPOSIT_DISCRIMINATOR = discriminator('deposit');
const WITHDRAW_DISCRIMINATOR = discriminator('withdraw');
const EXECUTE_DISCRIMINATOR = discriminator('execute_route');
const ASSERT_DLMM_STATE_DISCRIMINATOR = discriminator('assert_dlmm_state');
const ASSERT_WHIRLPOOL_STATE_DISCRIMINATOR = discriminator('assert_whirlpool_state');
const ASSERT_RAYDIUM_CLMM_STATE_DISCRIMINATOR = discriminator('assert_raydium_clmm_state');
const SET_PAUSED_DISCRIMINATOR = discriminator('set_paused');
const MIGRATE_CONFIG_DISCRIMINATOR = discriminator('migrate_config');

export enum DexType {
    RaydiumAmm = 0,
    RaydiumClmm = 1,
    RaydiumCpmm = 2,
    OrcaWhirlpool = 3,
    MeteoraDlmm = 4,
}

export enum MeteoraAccountsType {
    TransferHookX = 0,
    TransferHookY = 1,
    TransferHookReward = 2,
}

export type MeteoraRemainingAccountsSlice = {
    accountsType: MeteoraAccountsType;
    length: number;
};

export type RouterHop = {
    dex: DexType;
    amountIn: BN;
    minOut: BN;
    sqrtPriceLimit: BN;
    aToB: boolean;
    ammVersion: number;
    orcaIsV2: boolean;
    meteoraHasBitmap: boolean;
    meteoraHasHostFee: boolean;
    meteoraSlices: MeteoraRemainingAccountsSlice[];
    accountCount: number;
    inputAccountIndex: number;
};

function toBigInt(value: BN | bigint | number): bigint {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number') return BigInt(value);
    return BigInt(value.toString());
}

function encodeU64(value: BN | bigint | number): Buffer {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(toBigInt(value), 0);
    return buf;
}

function encodeU128(value: BN | bigint | number): Buffer {
    const buf = Buffer.alloc(16);
    const raw = toBigInt(value);
    const low = raw & ((1n << 64n) - 1n);
    const high = raw >> 64n;
    buf.writeBigUInt64LE(low, 0);
    buf.writeBigUInt64LE(high, 8);
    return buf;
}

function encodeBool(value: boolean): Buffer {
    return Buffer.from([value ? 1 : 0]);
}

function encodeVec<T>(items: T[], encode: (item: T) => Buffer): Buffer {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(items.length, 0);
    const body = items.map((item) => encode(item));
    return Buffer.concat([header, ...body]);
}

function encodeMeteoraSlice(slice: MeteoraRemainingAccountsSlice): Buffer {
    return Buffer.from([slice.accountsType, slice.length]);
}

function encodeHop(hop: RouterHop): Buffer {
    return Buffer.concat([
        Buffer.from([hop.dex]),
        encodeU64(hop.amountIn),
        encodeU64(hop.minOut),
        encodeU128(hop.sqrtPriceLimit),
        Buffer.from([hop.aToB ? 1 : 0]),
        Buffer.from([hop.ammVersion & 0xff]),
        Buffer.from([hop.orcaIsV2 ? 1 : 0]),
        Buffer.from([hop.meteoraHasBitmap ? 1 : 0]),
        Buffer.from([hop.meteoraHasHostFee ? 1 : 0]),
        encodeVec(hop.meteoraSlices, encodeMeteoraSlice),
        Buffer.from([hop.accountCount & 0xff]),
        Buffer.from([hop.inputAccountIndex & 0xff]),
    ]);
}

function encodeExecuteRouteData(minProfitLamports: BN, hops: RouterHop[]): Buffer {
    return Buffer.concat([EXECUTE_DISCRIMINATOR, encodeU64(minProfitLamports), encodeVec(hops, encodeHop)]);
}

export function buildRouterInitializeInstruction(args: {
    owner: PublicKey;
    baseMint: PublicKey;
    config: PublicKey;
    minProfitLamports: BN;
}): TransactionInstruction {
    const data = Buffer.concat([
        INIT_DISCRIMINATOR,
        args.baseMint.toBuffer(),
        encodeU64(args.minProfitLamports),
    ]);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.owner, isSigner: true, isWritable: true },
            { pubkey: args.baseMint, isSigner: false, isWritable: false },
            { pubkey: args.config, isSigner: false, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildRouterDepositInstruction(args: {
    owner: PublicKey;
    config: PublicKey;
    ownerBaseAta: PublicKey;
    vaultBaseAta: PublicKey;
    amount: BN;
}): TransactionInstruction {
    const data = Buffer.concat([DEPOSIT_DISCRIMINATOR, encodeU64(args.amount)]);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.owner, isSigner: true, isWritable: true },
            { pubkey: args.config, isSigner: false, isWritable: true },
            { pubkey: args.ownerBaseAta, isSigner: false, isWritable: true },
            { pubkey: args.vaultBaseAta, isSigner: false, isWritable: true },
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildRouterWithdrawInstruction(args: {
    owner: PublicKey;
    config: PublicKey;
    ownerBaseAta: PublicKey;
    vaultBaseAta: PublicKey;
    amount: BN;
}): TransactionInstruction {
    const data = Buffer.concat([WITHDRAW_DISCRIMINATOR, encodeU64(args.amount)]);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.owner, isSigner: true, isWritable: true },
            { pubkey: args.config, isSigner: false, isWritable: true },
            { pubkey: args.ownerBaseAta, isSigner: false, isWritable: true },
            { pubkey: args.vaultBaseAta, isSigner: false, isWritable: true },
            { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildRouterExecuteRouteInstruction(args: {
    owner: PublicKey;
    config: PublicKey;
    baseAta: PublicKey;
    minProfitLamports: BN;
    hops: RouterHop[];
    remainingAccounts: AccountMeta[];
}): TransactionInstruction {
    const data = encodeExecuteRouteData(args.minProfitLamports, args.hops);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.owner, isSigner: true, isWritable: true },
            { pubkey: args.config, isSigner: false, isWritable: true },
            { pubkey: args.baseAta, isSigner: false, isWritable: true },
            ...args.remainingAccounts,
        ],
        data,
    });
}

export function buildRouterAssertDlmmStateInstruction(args: {
    lbPair: PublicKey;
    expectedActiveBin: number;
    maxBinDeviation: number;
}): TransactionInstruction {
    const data = Buffer.alloc(8 + 4 + 2);
    ASSERT_DLMM_STATE_DISCRIMINATOR.copy(data, 0);
    data.writeInt32LE(args.expectedActiveBin, 8);
    data.writeUInt16LE(args.maxBinDeviation, 12);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.lbPair, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildRouterAssertWhirlpoolStateInstruction(args: {
    whirlpool: PublicKey;
    expectedSqrtPrice: BN;
    maxDeviationBps: number;
}): TransactionInstruction {
    const deviationBuf = Buffer.alloc(2);
    deviationBuf.writeUInt16LE(args.maxDeviationBps, 0);
    const data = Buffer.concat([
        ASSERT_WHIRLPOOL_STATE_DISCRIMINATOR,
        encodeU128(args.expectedSqrtPrice),
        deviationBuf,
    ]);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.whirlpool, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildRouterAssertRaydiumClmmStateInstruction(args: {
    poolState: PublicKey;
    expectedSqrtPrice: BN;
    maxDeviationBps: number;
}): TransactionInstruction {
    const deviationBuf = Buffer.alloc(2);
    deviationBuf.writeUInt16LE(args.maxDeviationBps, 0);
    const data = Buffer.concat([
        ASSERT_RAYDIUM_CLMM_STATE_DISCRIMINATOR,
        encodeU128(args.expectedSqrtPrice),
        deviationBuf,
    ]);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.poolState, isSigner: false, isWritable: false },
        ],
        data,
    });
}

export function buildRouterSetPausedInstruction(args: {
    owner: PublicKey;
    config: PublicKey;
    isPaused: boolean;
}): TransactionInstruction {
    const data = Buffer.concat([SET_PAUSED_DISCRIMINATOR, encodeBool(args.isPaused)]);
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.owner, isSigner: true, isWritable: true },
            { pubkey: args.config, isSigner: false, isWritable: true },
        ],
        data,
    });
}

export function buildRouterMigrateConfigInstruction(args: {
    owner: PublicKey;
    config: PublicKey;
}): TransactionInstruction {
    return new TransactionInstruction({
        programId: ARB_ROUTER_PROGRAM_ID,
        keys: [
            { pubkey: args.owner, isSigner: true, isWritable: true },
            { pubkey: args.config, isSigner: false, isWritable: true },
            { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data: MIGRATE_CONFIG_DISCRIMINATOR,
    });
}

export async function ensureRouterConfig(args: {
    connection: Connection;
    baseMint: PublicKey;
    minProfitLamports?: BN;
    quiet?: boolean;
}): Promise<{ config: PublicKey; bump: number }> {
    const [config, bump] = deriveRouterConfigPda(owner.publicKey);
    const info = await args.connection.getAccountInfo(config);
    if (info) {
        if (info.data.length < ROUTER_CONFIG_TOTAL_SIZE) {
            const migrateIx = buildRouterMigrateConfigInstruction({
                owner: owner.publicKey,
                config,
            });
            const latestBlockhash = await args.connection.getLatestBlockhash('confirmed');
            const message = new TransactionMessage({
                payerKey: owner.publicKey,
                recentBlockhash: latestBlockhash.blockhash,
                instructions: [migrateIx],
            }).compileToV0Message([]);
            const tx = new VersionedTransaction(message);
            tx.sign([owner]);
            const signature = await args.connection.sendTransaction(tx, {
                skipPreflight: false,
                maxRetries: 2,
            });
            await args.connection.confirmTransaction(
                {
                    signature,
                    blockhash: latestBlockhash.blockhash,
                    lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
                },
                'confirmed'
            );

            if (!args.quiet) {
                console.log(`✅ Router config migrated: ${config.toBase58()}`);
                console.log(`   Tx: ${signature}`);
            }
        }
        return { config, bump };
    }

    const minProfitLamports = args.minProfitLamports ?? new BN(0);
    const initIx = buildRouterInitializeInstruction({
        owner: owner.publicKey,
        baseMint: args.baseMint,
        config,
        minProfitLamports,
    });
    const latestBlockhash = await args.connection.getLatestBlockhash('confirmed');
    const message = new TransactionMessage({
        payerKey: owner.publicKey,
        recentBlockhash: latestBlockhash.blockhash,
        instructions: [initIx],
    }).compileToV0Message([]);
    const tx = new VersionedTransaction(message);
    tx.sign([owner]);
    const signature = await args.connection.sendTransaction(tx, {
        skipPreflight: false,
        maxRetries: 2,
    });
    await args.connection.confirmTransaction(
        {
            signature,
            blockhash: latestBlockhash.blockhash,
            lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
        },
        'confirmed'
    );

    if (!args.quiet) {
        console.log(`✅ Router config initialized: ${config.toBase58()}`);
        console.log(`   Tx: ${signature}`);
    }

    return { config, bump };
}
