import fs from 'fs';
import path from 'path';
import {
    AddressLookupTableAccount,
    AddressLookupTableProgram,
    ComputeBudgetProgram,
    Connection,
    PublicKey,
    Transaction,
    clusterApiUrl,
} from '@solana/web3.js';
import {
    TOKEN_2022_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    createCloseAccountInstruction,
    getAccount,
} from '@solana/spl-token';
import { DexInstructions, OpenOrders } from '@project-serum/serum';
import { owner } from '../raydium/config';
import { getExecutionConfig } from './config';

type RentAccountEntry = {
    address?: string;
    type?: 'ata' | 'openorders';
    owner?: string;
    mint?: string;
    programId?: string;
    market?: string;
};

type AltRegistryEntry = {
    address?: string;
};

const RENT_REGISTRY_FILE = path.resolve(__dirname, '../../data/rent_accounts.json');
const ALT_CACHE_FILE = path.resolve(__dirname, '../../data/alt_lookup_table.json');
const ALT_REGISTRY_FILE = path.resolve(__dirname, '../../data/alt_accounts.json');
const DEFAULT_OPENBOOK_PROGRAM_ID = 'srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX';

function loadJsonFile<T>(filePath: string): T | null {
    try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
    } catch {
        return null;
    }
}

function toPublicKey(value?: string | PublicKey | Buffer | Uint8Array | null): PublicKey | null {
    if (!value) return null;
    try {
        return value instanceof PublicKey ? value : new PublicKey(value);
    } catch {
        return null;
    }
}

function isZeroAmount(value: any): boolean {
    if (value === null || typeof value === 'undefined') return true;
    if (typeof value === 'bigint') return value === 0n;
    if (typeof value === 'number') return value === 0;
    if (typeof value.isZero === 'function') return value.isZero();
    return false;
}

function loadRentEntries(): RentAccountEntry[] {
    const raw = loadJsonFile<RentAccountEntry[]>(RENT_REGISTRY_FILE);
    return Array.isArray(raw) ? raw : [];
}

function loadAltAddresses(): string[] {
    const addresses = new Set<string>();
    const cache = loadJsonFile<{ address?: string }>(ALT_CACHE_FILE);
    if (cache?.address) addresses.add(cache.address);

    const registry = loadJsonFile<AltRegistryEntry[]>(ALT_REGISTRY_FILE);
    if (Array.isArray(registry)) {
        registry.forEach((entry) => {
            if (entry?.address) addresses.add(entry.address);
        });
    }

    return Array.from(addresses.values());
}

async function sendInstructions(args: {
    connection: Connection;
    instructions: Transaction['instructions'];
    priorityFeeMicroLamports: number;
    skipPreflight: boolean;
}): Promise<string> {
    const { connection, instructions, priorityFeeMicroLamports, skipPreflight } = args;
    const tx = new Transaction();
    if (priorityFeeMicroLamports > 0) {
        tx.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports }));
    }
    tx.add(...instructions);
    tx.feePayer = owner.publicKey;
    const latest = await connection.getLatestBlockhash('confirmed');
    tx.recentBlockhash = latest.blockhash;
    tx.sign(owner);
    const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight, maxRetries: 2 });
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

async function closeAtaAccount(args: {
    connection: Connection;
    entry: RentAccountEntry;
    wallet: PublicKey;
    config: ReturnType<typeof getExecutionConfig>;
}): Promise<{ status: 'closed' | 'skipped' | 'failed'; reason?: string; signature?: string }> {
    const { connection, entry, wallet, config } = args;
    const address = toPublicKey(entry.address);
    if (!address) return { status: 'skipped', reason: 'invalid address' };

    if (entry.owner && entry.owner !== wallet.toBase58()) {
        return { status: 'skipped', reason: 'owner mismatch' };
    }

    const programIdHint = toPublicKey(entry.programId);
    const programCandidates = programIdHint
        ? [programIdHint]
        : [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];

    let account;
    let programId = programCandidates[0];
    for (const candidate of programCandidates) {
        try {
            account = await getAccount(connection, address, 'confirmed', candidate);
            programId = candidate;
            break;
        } catch {
            account = undefined;
        }
    }

    if (!account) return { status: 'skipped', reason: 'not a token account' };
    if (!account.owner.equals(wallet)) return { status: 'skipped', reason: 'owner mismatch' };
    if (!isZeroAmount(account.amount)) {
        return { status: 'skipped', reason: `non-zero balance (${account.amount.toString()})` };
    }

    const ix = createCloseAccountInstruction(address, wallet, wallet, [], programId);
    try {
        const signature = await sendInstructions({
            connection,
            instructions: [ix],
            priorityFeeMicroLamports: config.priorityFeeMicroLamports,
            skipPreflight: config.skipPreflight,
        });
        return { status: 'closed', signature };
    } catch (error: any) {
        return { status: 'failed', reason: error?.message || 'close failed' };
    }
}

async function closeOpenOrdersAccount(args: {
    connection: Connection;
    entry: RentAccountEntry;
    wallet: PublicKey;
    config: ReturnType<typeof getExecutionConfig>;
}): Promise<{ status: 'closed' | 'skipped' | 'failed'; reason?: string; signature?: string }> {
    const { connection, entry, wallet, config } = args;
    const address = toPublicKey(entry.address);
    if (!address) return { status: 'skipped', reason: 'invalid address' };

    if (entry.owner && entry.owner !== wallet.toBase58()) {
        return { status: 'skipped', reason: 'owner mismatch' };
    }

    const programId = toPublicKey(entry.programId) || new PublicKey(process.env.OPENBOOK_PROGRAM_ID || DEFAULT_OPENBOOK_PROGRAM_ID);
    let openOrders: OpenOrders;
    try {
        openOrders = await OpenOrders.load(connection, address, programId);
    } catch (error: any) {
        return { status: 'skipped', reason: error?.message || 'not an open orders account' };
    }

    const ownerKey = toPublicKey(openOrders.owner as any);
    if (ownerKey && !ownerKey.equals(wallet)) {
        return { status: 'skipped', reason: 'owner mismatch' };
    }

    const hasFunds =
        !isZeroAmount((openOrders as any).baseTokenTotal) ||
        !isZeroAmount((openOrders as any).quoteTokenTotal) ||
        !isZeroAmount((openOrders as any).baseTokenFree) ||
        !isZeroAmount((openOrders as any).quoteTokenFree);

    if (hasFunds) return { status: 'skipped', reason: 'open orders has funds' };

    const marketKey = toPublicKey(entry.market) || toPublicKey((openOrders as any).market);
    if (!marketKey) return { status: 'skipped', reason: 'missing market' };

    const ix = DexInstructions.closeOpenOrders({
        market: marketKey,
        openOrders: address,
        owner: wallet,
        solWallet: wallet,
        programId,
    });

    try {
        const signature = await sendInstructions({
            connection,
            instructions: [ix],
            priorityFeeMicroLamports: config.priorityFeeMicroLamports,
            skipPreflight: config.skipPreflight,
        });
        return { status: 'closed', signature };
    } catch (error: any) {
        return { status: 'failed', reason: error?.message || 'close failed' };
    }
}

async function deactivateAlt(args: {
    connection: Connection;
    table: AddressLookupTableAccount;
    config: ReturnType<typeof getExecutionConfig>;
}): Promise<{ status: 'closed' | 'skipped' | 'failed'; reason?: string; signature?: string }> {
    const { connection, table, config } = args;
    if (!table.state.authority || !table.state.authority.equals(owner.publicKey)) {
        return { status: 'skipped', reason: 'authority mismatch' };
    }
    if (!table.isActive()) return { status: 'skipped', reason: 'already deactivated' };
    const ix = AddressLookupTableProgram.deactivateLookupTable({
        lookupTable: table.key,
        authority: owner.publicKey,
    });
    try {
        const signature = await sendInstructions({
            connection,
            instructions: [ix],
            priorityFeeMicroLamports: config.priorityFeeMicroLamports,
            skipPreflight: config.skipPreflight,
        });
        return { status: 'closed', signature };
    } catch (error: any) {
        return { status: 'failed', reason: error?.message || 'deactivate failed' };
    }
}

async function closeAlt(args: {
    connection: Connection;
    table: AddressLookupTableAccount;
    config: ReturnType<typeof getExecutionConfig>;
}): Promise<{ status: 'closed' | 'skipped' | 'failed'; reason?: string; signature?: string }> {
    const { connection, table, config } = args;
    if (!table.state.authority || !table.state.authority.equals(owner.publicKey)) {
        return { status: 'skipped', reason: 'authority mismatch' };
    }
    if (table.isActive()) return { status: 'skipped', reason: 'still active' };
    const currentSlot = await connection.getSlot('confirmed');
    if (BigInt(currentSlot) <= table.state.deactivationSlot) {
        return { status: 'skipped', reason: 'cooldown not reached' };
    }
    const ix = AddressLookupTableProgram.closeLookupTable({
        lookupTable: table.key,
        authority: owner.publicKey,
        recipient: owner.publicKey,
    });
    try {
        const signature = await sendInstructions({
            connection,
            instructions: [ix],
            priorityFeeMicroLamports: config.priorityFeeMicroLamports,
            skipPreflight: config.skipPreflight,
        });
        return { status: 'closed', signature };
    } catch (error: any) {
        return { status: 'failed', reason: error?.message || 'close failed' };
    }
}

export async function closeRentAccounts(): Promise<void> {
    const rpcUrl = process.env.SOLANA_RPC_URL || clusterApiUrl('mainnet-beta');
    const connection = new Connection(rpcUrl, 'confirmed');
    const wallet = owner.publicKey;
    const config = getExecutionConfig();

    console.log(`🔁 Closing rent accounts for ${wallet.toBase58()}`);

    const entries = loadRentEntries();
    if (!entries.length) {
        console.log('⚠️ No rent accounts found. Run --scan-wallet first.');
    }

    const seen = new Set<string>();
    let closed = 0;
    let skipped = 0;
    let failed = 0;

    for (const entry of entries) {
        const address = entry.address?.trim();
        if (!address || seen.has(address)) continue;
        seen.add(address);

        if (entry.type === 'ata') {
            const result = await closeAtaAccount({ connection, entry, wallet, config });
            if (result.status === 'closed') {
                closed += 1;
                console.log(`✅ Closed ATA ${address} (${result.signature})`);
            } else if (result.status === 'failed') {
                failed += 1;
                console.log(`❌ ATA ${address} failed: ${result.reason}`);
            } else {
                skipped += 1;
                console.log(`⏭️ ATA ${address} skipped: ${result.reason}`);
            }
            continue;
        }

        if (entry.type === 'openorders') {
            const result = await closeOpenOrdersAccount({ connection, entry, wallet, config });
            if (result.status === 'closed') {
                closed += 1;
                console.log(`✅ Closed OpenOrders ${address} (${result.signature})`);
            } else if (result.status === 'failed') {
                failed += 1;
                console.log(`❌ OpenOrders ${address} failed: ${result.reason}`);
            } else {
                skipped += 1;
                console.log(`⏭️ OpenOrders ${address} skipped: ${result.reason}`);
            }
            continue;
        }
    }

    const altAddresses = loadAltAddresses();
    if (altAddresses.length) {
        console.log(`🔎 ALT accounts found: ${altAddresses.length}`);
    }

    for (const address of altAddresses) {
        const key = toPublicKey(address);
        if (!key) {
            skipped += 1;
            console.log(`⏭️ ALT ${address} skipped: invalid address`);
            continue;
        }
        const lookup = await connection.getAddressLookupTable(key);
        const table = lookup.value;
        if (!table) {
            skipped += 1;
            console.log(`⏭️ ALT ${address} skipped: not found`);
            continue;
        }

        if (table.isActive()) {
            const result = await deactivateAlt({ connection, table, config });
            if (result.status === 'closed') {
                closed += 1;
                console.log(`✅ ALT ${address} deactivated (${result.signature}). Run again after cooldown to close.`);
            } else if (result.status === 'failed') {
                failed += 1;
                console.log(`❌ ALT ${address} deactivate failed: ${result.reason}`);
            } else {
                skipped += 1;
                console.log(`⏭️ ALT ${address} skipped: ${result.reason}`);
            }
            continue;
        }

        const result = await closeAlt({ connection, table, config });
        if (result.status === 'closed') {
            closed += 1;
            console.log(`✅ Closed ALT ${address} (${result.signature})`);
        } else if (result.status === 'failed') {
            failed += 1;
            console.log(`❌ ALT ${address} close failed: ${result.reason}`);
        } else {
            skipped += 1;
            console.log(`⏭️ ALT ${address} skipped: ${result.reason}`);
        }
    }

    console.log(`📊 Rent close summary: closed=${closed}, skipped=${skipped}, failed=${failed}`);
    console.log('⚠️ If ALT_AUTO_CREATE is enabled, the bot may recreate lookup tables.');
}
