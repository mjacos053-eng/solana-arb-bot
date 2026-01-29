import { Connection, PublicKey } from '@solana/web3.js';
import fs from 'fs';
import path from 'path';

const ALT_CACHE_FILE = path.resolve(__dirname, '../../data/alt_lookup_table.json');
const ALT_REGISTRY_FILE = path.resolve(__dirname, '../../data/alt_accounts.json');
const ALT_PROGRAM_ID = new PublicKey('AddressLookupTab1e1111111111111111111111111');

type AltRegistryEntry = {
    address: string;
    createdAt: string;
    tx?: string;
    note?: string;
};

/**
 * Scans blockchain for all ALTs owned by the wallet
 */
export async function scanWalletAlts(args: {
    connection: Connection;
    owner: PublicKey;
}): Promise<PublicKey[]> {
    const { connection, owner } = args;

    console.log(`🔍 Scanning blockchain for ALTs owned by ${owner.toBase58()}...`);

    try {
        // Use getProgramAccounts to find all ALTs where owner is authority
        const accounts = await connection.getProgramAccounts(ALT_PROGRAM_ID, {
            filters: [
                {
                    memcmp: {
                        offset: 22, // Authority field offset in ALT account
                        bytes: owner.toBase58(),
                    },
                },
            ],
        });

        const altAddresses = accounts.map((acc) => acc.pubkey);
        console.log(`✅ Found ${altAddresses.length} ALTs on-chain`);

        return altAddresses;
    } catch (error: any) {
        console.warn(`⚠️ ALT scan error: ${error.message}`);
        return [];
    }
}

/**
 * Updates local ALT cache with the most recent ALT
 */
export function updateAltCache(alts: PublicKey[]): void {
    if (alts.length === 0) {
        console.log('⚠️ No ALTs found, keeping existing cache');
        return;
    }

    // Use the last (most recent) ALT
    const latestAlt = alts[alts.length - 1];

    const cacheData = {
        address: latestAlt.toBase58(),
        updatedAt: new Date().toISOString(),
    };

    try {
        fs.mkdirSync(path.dirname(ALT_CACHE_FILE), { recursive: true });
        fs.writeFileSync(ALT_CACHE_FILE, JSON.stringify(cacheData, null, 2), 'utf-8');
        console.log(`✅ Updated ALT cache: ${latestAlt.toBase58()}`);
    } catch (error: any) {
        console.warn(`⚠️ Failed to update ALT cache: ${error.message}`);
    }
}

/**
 * Updates ALT registry with all found ALTs
 */
export function updateAltRegistry(
    alts: PublicKey[],
    options?: { pruneMissing?: boolean }
): void {
    if (alts.length === 0) {
        return;
    }

    let existingEntries: AltRegistryEntry[] = [];
    try {
        if (fs.existsSync(ALT_REGISTRY_FILE)) {
            const data = fs.readFileSync(ALT_REGISTRY_FILE, 'utf-8');
            existingEntries = JSON.parse(data);
        }
    } catch {
        existingEntries = [];
    }

    const onChainAddresses = new Set(alts.map((alt) => alt.toBase58()));
    let nextEntries = existingEntries;

    if (options?.pruneMissing) {
        const beforeCount = existingEntries.length;
        nextEntries = existingEntries.filter((entry) => onChainAddresses.has(entry.address));
        const removed = beforeCount - nextEntries.length;
        if (removed > 0) {
            console.log(`🧹 Pruned ${removed} stale ALT(s) from registry`);
        }
    }

    const existingAddresses = new Set(nextEntries.map((e) => e.address));
    const now = new Date().toISOString();

    for (const alt of alts) {
        const address = alt.toBase58();
        if (!existingAddresses.has(address)) {
            nextEntries.push({
                address,
                createdAt: now,
                note: 'discovered',
            });
            console.log(`📝 Added new ALT to registry: ${address}`);
        }
    }

    try {
        fs.mkdirSync(path.dirname(ALT_REGISTRY_FILE), { recursive: true });
        fs.writeFileSync(ALT_REGISTRY_FILE, JSON.stringify(nextEntries, null, 2), 'utf-8');
    } catch (error: any) {
        console.warn(`⚠️ Failed to update ALT registry: ${error.message}`);
    }
}

/**
 * Main function: Scans blockchain and updates local files
 */
export async function syncAltsFromBlockchain(args: {
    connection: Connection;
    owner: PublicKey;
}): Promise<void> {
    console.log('🔄 Syncing ALTs from blockchain...');

    const alts = await scanWalletAlts(args);

    if (alts.length > 0) {
        updateAltCache(alts);
        updateAltRegistry(alts, { pruneMissing: true });
        console.log(`✅ ALT sync complete: ${alts.length} ALT(s) found`);
    } else {
        console.log('⚠️ No ALTs found on-chain');
    }
}
