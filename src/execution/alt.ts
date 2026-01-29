import fs from 'fs';
import path from 'path';
import {
    AddressLookupTableAccount,
    AddressLookupTableProgram,
    ComputeBudgetProgram,
    Connection,
    PublicKey,
    Signer,
    Transaction,
    TransactionInstruction,
} from '@solana/web3.js';
import { ExecutionConfig } from './config';
import { ARB_ROUTER_PROGRAM_ID, deriveRouterConfigPda } from './arbRouter';
import { ORCA_WHIRLPOOL_PROGRAM_ID } from '../orca/constants';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

type AltPreparationResult = {
    lookupTable?: AddressLookupTableAccount; // Deprecated: use lookupTables instead
    lookupTables?: AddressLookupTableAccount[]; // All ALTs to include in transaction
    setupPerformed: boolean;
    reason?: string;
    details?: string;
};

const ALT_CACHE_FILE = path.resolve(__dirname, '../../data/alt_lookup_table.json');
const ALT_REGISTRY_FILE = path.resolve(__dirname, '../../data/alt_accounts.json');
const ALT_SETUP_MAX_RETRIES = 2;
const ALT_CACHE_TTL_MS = parseNumberEnv(process.env.ALT_CACHE_TTL_MS, 30000);
const ALT_CACHE_REFRESH_MS = parseNumberEnv(
    process.env.ALT_CACHE_REFRESH_MS,
    ALT_CACHE_TTL_MS > 0 ? Math.max(1000, Math.floor(ALT_CACHE_TTL_MS * 0.8)) : 0
);
const DEBUG_CACHE = parseBoolEnv(process.env.DEBUG_CACHE, false);

type AltRegistryEntry = {
    address: string;
    createdAt: string;
    tx?: string;
    note?: string;
};

type AltFetchCache = {
    fetchedAt: number;
    cacheKey: string;
    altAccounts: AddressLookupTableAccount[];
    extendableAlts: AddressLookupTableAccount[];
    primaryAlt: AddressLookupTableAccount | null;
};

let altFetchCache: AltFetchCache | null = null;
let altRefreshPromise: Promise<void> | null = null;
let altRefreshKey: string | null = null;
let altRefreshEpoch = 0;
let altRefreshInterval: ReturnType<typeof setInterval> | null = null;

function buildAltCacheKey(entries: AltRegistryEntry[]): string {
    return entries.map((entry) => entry.address).sort().join(',');
}

function logCache(message: string): void {
    if (!DEBUG_CACHE) return;
    console.log(`🧠 [Cache] ${message}`);
}

function setAltFetchCache(args: {
    registry: AltRegistryEntry[];
    altAccounts: AddressLookupTableAccount[];
    extendableAlts: AddressLookupTableAccount[];
    primaryAlt: AddressLookupTableAccount | null;
}): void {
    if (ALT_CACHE_TTL_MS <= 0) return;
    if (args.registry.length === 0) return;
    const cacheKey = buildAltCacheKey(args.registry);
    altFetchCache = {
        fetchedAt: Date.now(),
        cacheKey,
        altAccounts: args.altAccounts,
        extendableAlts: args.extendableAlts,
        primaryAlt: args.primaryAlt,
    };
}

async function fetchAltAccountsFromRegistry(args: {
    connection: Connection;
    registry: AltRegistryEntry[];
    payer: Signer;
}): Promise<{
    altAccounts: AddressLookupTableAccount[];
    extendableAlts: AddressLookupTableAccount[];
    primaryAlt: AddressLookupTableAccount | null;
}> {
    const { connection, registry, payer } = args;
    const altAccounts: AddressLookupTableAccount[] = [];
    const extendableAlts: AddressLookupTableAccount[] = [];
    let primaryAlt: AddressLookupTableAccount | null = null;

    if (registry.length === 0) {
        return { altAccounts, extendableAlts, primaryAlt };
    }

    const fetches = registry.map((entry) => {
        try {
            return fetchLookupTable(connection, new PublicKey(entry.address));
        } catch {
            return Promise.resolve(null);
        }
    });

    const results = await Promise.allSettled(fetches);
    for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        const altAccount = result.value;
        if (!altAccount) continue;
        altAccounts.push(altAccount);
        if (isAltExtendable(altAccount, payer.publicKey)) {
            extendableAlts.push(altAccount);
            if (!primaryAlt) {
                primaryAlt = altAccount;
            }
        } else if (!primaryAlt) {
            primaryAlt = altAccount;
        }
    }

    return { altAccounts, extendableAlts, primaryAlt };
}

async function refreshAltCache(args: {
    connection: Connection;
    registry: AltRegistryEntry[];
    payer: Signer;
    cacheKey: string;
}): Promise<void> {
    const { connection, registry, payer, cacheKey } = args;
    if (altRefreshPromise && altRefreshKey === cacheKey) {
        return altRefreshPromise;
    }

    const refreshEpoch = ++altRefreshEpoch;
    altRefreshKey = cacheKey;

    const refreshPromise = (async () => {
        const { altAccounts, extendableAlts, primaryAlt } = await fetchAltAccountsFromRegistry({
            connection,
            registry,
            payer,
        });
        if (refreshEpoch !== altRefreshEpoch) return;
        altFetchCache = {
            fetchedAt: Date.now(),
            cacheKey,
            altAccounts,
            extendableAlts,
            primaryAlt,
        };
    })().catch((error: any) => {
        console.warn(`⚠️ ALT cache refresh failed: ${error.message}`);
    });

    altRefreshPromise = refreshPromise;
    await refreshPromise.finally(() => {
        if (altRefreshPromise === refreshPromise) {
            altRefreshPromise = null;
            altRefreshKey = null;
        }
    });
}

export async function primeAltLookupCache(args: {
    connection: Connection;
    payer: Signer;
    reason?: string;
}): Promise<void> {
    const { connection, payer, reason } = args;
    const registry = loadAltRegistry();
    if (registry.length === 0) {
        logCache(`ALT warmup skipped${reason ? ` (${reason})` : ''}: registry empty`);
        return;
    }
    const cacheKey = buildAltCacheKey(registry);
    try {
        await refreshAltCache({ connection, registry, payer, cacheKey });
        logCache(`ALT warmup complete${reason ? ` (${reason})` : ''}: alts=${altFetchCache?.altAccounts.length ?? 0}`);
    } catch (error: any) {
        console.warn(`⚠️ ALT warmup failed${reason ? ` (${reason})` : ''}: ${error.message}`);
    }
}

export function startAltCacheRefresher(args: {
    connection: Connection;
    payer: Signer;
}): void {
    const { connection, payer } = args;
    if (ALT_CACHE_TTL_MS <= 0 || ALT_CACHE_REFRESH_MS <= 0) {
        return;
    }
    if (altRefreshInterval) {
        return;
    }

    const refreshOnce = () => {
        const registry = loadAltRegistry();
        if (registry.length === 0) return;
        const cacheKey = buildAltCacheKey(registry);
        void refreshAltCache({ connection, registry, payer, cacheKey });
    };

    altRefreshInterval = setInterval(refreshOnce, ALT_CACHE_REFRESH_MS);
    refreshOnce();
    logCache(`ALT refresher started: interval=${ALT_CACHE_REFRESH_MS}ms`);
}

export function stopAltCacheRefresher(): void {
    if (!altRefreshInterval) return;
    clearInterval(altRefreshInterval);
    altRefreshInterval = null;
    logCache('ALT refresher stopped');
}

function isAltExtendable(table: AddressLookupTableAccount, authority: PublicKey): boolean {
    if (typeof table.isActive === 'function' && !table.isActive()) {
        return false;
    }
    const tableAuthority = table.state.authority;
    return !!tableAuthority && tableAuthority.equals(authority);
}

function loadCachedAltAddress(): string | null {
    try {
        if (!fs.existsSync(ALT_CACHE_FILE)) return null;
        const raw = JSON.parse(fs.readFileSync(ALT_CACHE_FILE, 'utf-8'));
        const address = typeof raw?.address === 'string' ? raw.address : null;
        return address;
    } catch {
        return null;
    }
}

function saveCachedAltAddress(address: string): void {
    try {
        fs.mkdirSync(path.dirname(ALT_CACHE_FILE), { recursive: true });
        fs.writeFileSync(ALT_CACHE_FILE, JSON.stringify({ address, updatedAt: new Date().toISOString() }, null, 2), 'utf-8');
    } catch {
        // ignore cache errors
    }
}

function loadAltRegistry(): AltRegistryEntry[] {
    try {
        if (!fs.existsSync(ALT_REGISTRY_FILE)) return [];
        const raw = JSON.parse(fs.readFileSync(ALT_REGISTRY_FILE, 'utf-8'));
        return Array.isArray(raw) ? raw : [];
    } catch {
        return [];
    }
}

function saveAltRegistry(entries: AltRegistryEntry[]): void {
    try {
        fs.mkdirSync(path.dirname(ALT_REGISTRY_FILE), { recursive: true });
        fs.writeFileSync(ALT_REGISTRY_FILE, JSON.stringify(entries, null, 2), 'utf-8');
    } catch {
        // ignore registry errors
    }
}

function recordAltAccount(entry: AltRegistryEntry): void {
    const entries = loadAltRegistry();
    const existingIndex = entries.findIndex((item) => item.address === entry.address);
    if (existingIndex >= 0) {
        const existing = entries[existingIndex];
        const updated: AltRegistryEntry = {
            ...existing,
            ...entry,
            createdAt: existing.createdAt || entry.createdAt,
            tx: existing.tx || entry.tx,
            note: existing.note || entry.note,
        };
        entries[existingIndex] = updated;
    } else {
        entries.push(entry);
    }
    saveAltRegistry(entries);
}

function collectAltCandidates(instructions: TransactionInstruction[], signerSet: Set<string>): PublicKey[] {
    const map = new Map<string, PublicKey>();
    for (const ix of instructions) {
        const programKey = ix.programId;
        const programKeyBase58 = programKey.toBase58();
        if (!signerSet.has(programKeyBase58)) {
            map.set(programKeyBase58, programKey);
        }
        for (const key of ix.keys) {
            const keyBase58 = key.pubkey.toBase58();
            if (signerSet.has(keyBase58)) continue;
            map.set(keyBase58, key.pubkey);
        }
    }
    return Array.from(map.values());
}

function chunkAddresses(addresses: PublicKey[], size: number): PublicKey[][] {
    const chunks: PublicKey[][] = [];
    for (let i = 0; i < addresses.length; i += size) {
        chunks.push(addresses.slice(i, i + size));
    }
    return chunks;
}

type AltExtendResult = {
    added: number;
    created: number;
    remaining: number;
};

async function extendAltAccounts(args: {
    connection: Connection;
    payer: Signer;
    altAccounts: AddressLookupTableAccount[];
    addresses: PublicKey[];
    config: ExecutionConfig;
    note?: string;
}): Promise<AltExtendResult> {
    const { connection, payer, altAccounts, addresses, config, note } = args;
    if (addresses.length === 0) {
        return { added: 0, created: 0, remaining: 0 };
    }

    const maxAddressesPerAlt = Math.max(1, config.altMaxTableAddresses);
    const chunkSize = Math.max(1, config.altMaxExtendAddresses);
    let totalAdded = 0;
    let created = 0;
    let currentAltIndex = 0;
    const addressesToAdd = [...addresses];

    while (addressesToAdd.length > 0) {
        const startingCount = addressesToAdd.length;
        let currentAlt = altAccounts[currentAltIndex];
        let createdHere = false;

        if (!currentAlt) {
            if (!config.altAutoCreate) break;
            const newAlt = await createNewAlt({
                connection,
                payer,
                config,
                note: note || `auto-extend ALT #${currentAltIndex + 1}`,
            });
            if (!newAlt) break;
            altAccounts.push(newAlt);
            created += 1;
            currentAlt = newAlt;
            createdHere = true;
        }

        if (!isAltExtendable(currentAlt, payer.publicKey)) {
            currentAltIndex += 1;
            continue;
        }

        const currentSize = currentAlt.state.addresses.length;
        const availableSpace = maxAddressesPerAlt - currentSize;
        if (availableSpace <= 0) {
            currentAltIndex += 1;
            continue;
        }

        let remainingSpace = availableSpace;
        let batchIndex = 0;
        while (addressesToAdd.length > 0 && remainingSpace > 0) {
            const batchSize = Math.min(chunkSize, remainingSpace, addressesToAdd.length);
            const batch = addressesToAdd.slice(0, batchSize);
            const extendIx = AddressLookupTableProgram.extendLookupTable({
                lookupTable: currentAlt.key,
                authority: payer.publicKey,
                payer: payer.publicKey,
                addresses: batch,
            });

            try {
                await sendInstructions({
                    connection,
                    payer,
                    instructions: [extendIx],
                    priorityFeeMicroLamports: config.priorityFeeMicroLamports,
                });
                totalAdded += batch.length;
                addressesToAdd.splice(0, batch.length);
                remainingSpace -= batch.length;
                batchIndex += 1;
            } catch (error: any) {
                console.error(`   ❌ Failed to extend ALT ${currentAlt.key.toBase58()}: ${error.message}`);
                break;
            }

            if (addressesToAdd.length > 0 && remainingSpace > 0) {
                await new Promise(resolve => setTimeout(resolve, 200));
            }
        }

        currentAltIndex += 1;
        if (createdHere && addressesToAdd.length === startingCount) {
            break;
        }
    }

    return {
        added: totalAdded,
        created,
        remaining: addressesToAdd.length,
    };
}

async function sendInstructions(args: {
    connection: Connection;
    payer: Signer;
    instructions: TransactionInstruction[];
    priorityFeeMicroLamports?: number;
}): Promise<string> {
    const { connection, payer, instructions, priorityFeeMicroLamports } = args;
    const computeIxs: TransactionInstruction[] = [];
    if (Number.isFinite(priorityFeeMicroLamports) && (priorityFeeMicroLamports ?? 0) > 0) {
        computeIxs.push(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: priorityFeeMicroLamports! }));
    }

    for (let attempt = 0; attempt <= ALT_SETUP_MAX_RETRIES; attempt += 1) {
        const tx = new Transaction().add(...computeIxs, ...instructions);
        tx.feePayer = payer.publicKey;
        const latest = await connection.getLatestBlockhash('confirmed');
        tx.recentBlockhash = latest.blockhash;
        tx.sign(payer);
        try {
            const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 2 });
            await connection.confirmTransaction(
                {
                    signature,
                    blockhash: latest.blockhash,
                    lastValidBlockHeight: latest.lastValidBlockHeight,
                },
                'confirmed'
            );
            return signature;
        } catch (error: any) {
            const message = String(error?.message || '').toLowerCase();
            const isExpired = message.includes('block height exceeded') || message.includes('blockhash not found');
            if (isExpired && attempt < ALT_SETUP_MAX_RETRIES) {
                continue;
            }
            throw error;
        }
    }

    throw new Error('ALT setup failed after retries');
}

async function fetchLookupTable(connection: Connection, address: PublicKey): Promise<AddressLookupTableAccount | null> {
    const result = await connection.getAddressLookupTable(address);
    return result.value ?? null;
}

export async function prepareAltLookupTables(args: {
    connection: Connection;
    payer: Signer;
    instructions: TransactionInstruction[];
    signers: Signer[];
    config: ExecutionConfig;
}): Promise<AltPreparationResult> {
    const { connection, payer, instructions, signers, config } = args;
    if (!config.altEnabled) {
        return { setupPerformed: false };
    }

    const signerSet = new Set(signers.map((s) => s.publicKey.toBase58()));

    // Load ALL ALTs from registry (not just primary)
    const registry = loadAltRegistry();
    const cacheKey = buildAltCacheKey(registry);
    const now = Date.now();
    let altAccounts: AddressLookupTableAccount[] = [];
    let extendableAlts: AddressLookupTableAccount[] = [];
    let primaryAlt: AddressLookupTableAccount | null = null;

    const cacheAllowed = ALT_CACHE_TTL_MS > 0;
    const cacheValid = cacheAllowed
        && altFetchCache
        && altFetchCache.cacheKey === cacheKey
        && (now - altFetchCache.fetchedAt) < ALT_CACHE_TTL_MS;

    if (cacheValid && altFetchCache) {
        logCache(`ALT hit (fresh): alts=${altFetchCache.altAccounts.length}`);
        altAccounts = altFetchCache.altAccounts;
        extendableAlts = altFetchCache.extendableAlts;
        primaryAlt = altFetchCache.primaryAlt;
    } else if (cacheAllowed && altFetchCache && altFetchCache.cacheKey === cacheKey) {
        logCache(`ALT hit (stale): alts=${altFetchCache.altAccounts.length}, refreshing`);
        altAccounts = altFetchCache.altAccounts;
        extendableAlts = altFetchCache.extendableAlts;
        primaryAlt = altFetchCache.primaryAlt;
        void refreshAltCache({ connection, registry, payer, cacheKey });
    } else {
        logCache('ALT miss: fetching lookup tables');
        if (cacheAllowed) {
            await refreshAltCache({ connection, registry, payer, cacheKey });
            if (altFetchCache && altFetchCache.cacheKey === cacheKey) {
                altAccounts = altFetchCache.altAccounts;
                extendableAlts = altFetchCache.extendableAlts;
                primaryAlt = altFetchCache.primaryAlt;
            }
        }

        if (!cacheAllowed || altAccounts.length === 0) {
            const fetched = await fetchAltAccountsFromRegistry({ connection, registry, payer });
            altAccounts = fetched.altAccounts;
            extendableAlts = fetched.extendableAlts;
            primaryAlt = fetched.primaryAlt;
            if (cacheAllowed) {
                altFetchCache = {
                    fetchedAt: now,
                    cacheKey,
                    altAccounts,
                    extendableAlts,
                    primaryAlt,
                };
            }
        }
    }

    // If no ALTs exist, create one
    if (altAccounts.length === 0) {
        if (!config.altAutoCreate) {
            return {
                setupPerformed: true,
                reason: 'ALT missing (set ALT_ADDRESS or enable ALT_AUTO_CREATE)',
            };
        }

        const recentSlot = await connection.getSlot('confirmed');
        const [createIx, lookupTableAddress] = AddressLookupTableProgram.createLookupTable({
            authority: payer.publicKey,
            payer: payer.publicKey,
            recentSlot,
        });

        const signature = await sendInstructions({
            connection,
            payer,
            instructions: [createIx],
            priorityFeeMicroLamports: config.priorityFeeMicroLamports,
        });

        saveCachedAltAddress(lookupTableAddress.toBase58());
        recordAltAccount({
            address: lookupTableAddress.toBase58(),
            createdAt: new Date().toISOString(),
            tx: signature,
            note: 'created',
        });
        return {
            setupPerformed: true,
            reason: 'ALT created, retry next cycle',
            details: `alt=${lookupTableAddress.toBase58()}, tx=${signature}`,
        };
    }

    // Record primary ALT usage
    if (primaryAlt) {
        recordAltAccount({
            address: primaryAlt.key.toBase58(),
            createdAt: new Date().toISOString(),
            note: 'observed',
        });
    }

    // Check if addresses exist in ANY of the ALTs
    const candidates = collectAltCandidates(instructions, signerSet);
    const allExistingAddresses = new Set<string>();
    for (const alt of altAccounts) {
        for (const addr of alt.state.addresses) {
            allExistingAddresses.add(addr.toBase58());
        }
    }
    const missing = candidates.filter((addr) => !allExistingAddresses.has(addr.toBase58()));
    if (missing.length === 0) {
        // All addresses present across all ALTs - return all ALTs for transaction
        return {
            setupPerformed: false,
            lookupTable: primaryAlt ?? undefined, // Backward compatibility
            lookupTables: altAccounts,
        };
    }

    if (config.altAutoExtend) {
        console.log(`⚠️ Missing ${missing.length} addresses; extending ALTs before execution...`);
        const extendResult = await extendAltAccounts({
            connection,
            payer,
            altAccounts: extendableAlts,
            addresses: missing,
            config,
            note: 'execution-time extension',
        });

        if (extendResult.added > 0 || extendResult.created > 0) {
            return {
                setupPerformed: true,
                reason: 'ALT extended, retry next cycle',
                details: `added=${extendResult.added}, created=${extendResult.created}, remaining=${extendResult.remaining}`,
            };
        }

        return {
            setupPerformed: true,
            reason: 'ALT missing addresses (extension failed)',
            details: `missing=${missing.length}`,
        };
    }

    // Some addresses are missing - but still return all ALTs for transaction
    // Let executor handle the missing addresses (will add them inline if needed)
    // This allows transaction to proceed with existing ALTs rather than blocking
    const missingAddressesPreview = missing.slice(0, 3).map(addr => addr.toBase58().slice(0, 8)).join(', ');
    const previewSuffix = missing.length > 3 ? `, +${missing.length - 3} more` : '';
    console.log(`⚠️ Note: ${missing.length} addresses not in ALTs: [${missingAddressesPreview}${previewSuffix}]`);
    console.log(`   Total ALTs loaded: ${altAccounts.length}, Total addresses in ALTs: ${allExistingAddresses.size}`);

    return {
        setupPerformed: false,
        lookupTable: primaryAlt ?? undefined,
        lookupTables: altAccounts,
    };
}

/**
 * Create a new ALT and record it
 */
async function createNewAlt(args: {
    connection: Connection;
    payer: Signer;
    config: ExecutionConfig;
    note?: string;
}): Promise<AddressLookupTableAccount | null> {
    const { connection, payer, config, note } = args;

    console.log('\n📦 Creating new ALT...');

    // Retry logic for slot expiration - use finalized slot for better stability
    const maxRetries = 5;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            // Get fresh finalized slot each attempt (more stable than confirmed)
            // Use getSlot with 'finalized' to get older but guaranteed-valid slot
            const recentSlot = await connection.getSlot('finalized');

            // Small delay to ensure slot is propagated
            await new Promise(resolve => setTimeout(resolve, 500));

            const [createIx, lookupTableAddress] = AddressLookupTableProgram.createLookupTable({
                authority: payer.publicKey,
                payer: payer.publicKey,
                recentSlot,
            });

            const signature = await sendInstructions({
                connection,
                payer,
                instructions: [createIx],
                priorityFeeMicroLamports: config.priorityFeeMicroLamports,
            });

            recordAltAccount({
                address: lookupTableAddress.toBase58(),
                createdAt: new Date().toISOString(),
                tx: signature,
                note: note || 'created for pre-population',
            });

            console.log(`   ✅ ALT created: ${lookupTableAddress.toBase58()}`);
            console.log(`   📝 Tx: ${signature}\n`);

            // Wait for ALT to be available
            await new Promise(resolve => setTimeout(resolve, 2000));

            const altAccount = await fetchLookupTable(connection, lookupTableAddress);
            return altAccount;
        } catch (error: any) {
            const errorMsg = error.message || String(error);
            const isSlotError = errorMsg.includes('is not a recent slot') || errorMsg.includes('InvalidInstructionData');

            if (isSlotError && attempt < maxRetries) {
                const retryDelay = 3000 * attempt; // Progressive delay: 3s, 6s, 9s, 12s
                console.warn(`   ⚠️ Slot expired, retrying (${attempt}/${maxRetries}) after ${retryDelay}ms...`);
                await new Promise(resolve => setTimeout(resolve, retryDelay));
                continue;
            }

            // Non-slot error or max retries reached
            console.error(`   ❌ Failed to create ALT: ${errorMsg}`);
            throw error;
        }
    }

    return null;
}

/**
 * Pre-populate ALT with all addresses from route pools
 * Creates multiple ALTs if needed to fit all addresses
 */
export async function prepopulateAltWithRoutes(args: {
    connection: Connection;
    payer: Signer;
    adapters: any[]; // DexAdapter[]
    config: ExecutionConfig;
}): Promise<{ success: boolean; addressesAdded: number; details: string }> {
    const { connection, payer, adapters, config } = args;

    if (!config.altEnabled) {
        return { success: false, addressesAdded: 0, details: 'ALT disabled' };
    }

    // Load existing ALTs from blockchain (could be multiple)
    const registry = loadAltRegistry();
    const existingAltAddresses = registry.map(entry => entry.address);
    const altAccounts: AddressLookupTableAccount[] = [];
    const extendableAlts: AddressLookupTableAccount[] = [];

    console.log(`\n📋 Found ${existingAltAddresses.length} ALT(s) in registry`);

    // Fetch all existing ALTs
    for (const altAddress of existingAltAddresses) {
        try {
            const altAccount = await fetchLookupTable(connection, new PublicKey(altAddress));
            if (altAccount) {
                altAccounts.push(altAccount);
                if (isAltExtendable(altAccount, payer.publicKey)) {
                    extendableAlts.push(altAccount);
                }
                console.log(`   ✅ Loaded ALT: ${altAddress} (${altAccount.state.addresses.length} addresses)`);
            }
        } catch (error: any) {
            console.warn(`   ⚠️ Failed to load ALT ${altAddress}: ${error.message}`);
        }
    }
    console.log();

    // Create at least one ALT if none exist
    if (altAccounts.length === 0) {
        if (!config.altAutoCreate) {
            return { success: false, addressesAdded: 0, details: 'No ALTs found and auto-create disabled' };
        }

        const newAlt = await createNewAlt({ connection, payer, config });
        if (!newAlt) {
            return { success: false, addressesAdded: 0, details: 'Failed to create ALT' };
        }
        altAccounts.push(newAlt);
        extendableAlts.push(newAlt);
        saveCachedAltAddress(newAlt.key.toBase58()); // Save first ALT as primary
    }

    // Collect all unique addresses from all pools
    console.log('\n🔍 Collecting addresses from all pools...');
    const addressSet = new Set<string>();

    for (const adapter of adapters) {
        const pools = adapter.getAllPools();
        console.log(`   - [${adapter.name}] Processing ${pools.length} pools`);

        for (const pool of pools) {
            // Add token mint addresses
            addressSet.add(pool.tokenA.address);
            addressSet.add(pool.tokenB.address);

            // Add pool ID
            addressSet.add(pool.id);

            // Add adapter-specific program IDs
            if (adapter.name === 'Raydium') {
                addressSet.add('675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8'); // AMM v4
                addressSet.add('5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h'); // AMM v5
                addressSet.add('CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK'); // CLMM
                addressSet.add('CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C'); // CPMM
            } else if (adapter.name === 'Orca') {
                addressSet.add(ORCA_WHIRLPOOL_PROGRAM_ID); // Whirlpool program
            } else if (adapter.name === 'Meteora') {
                addressSet.add('LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo'); // DLMM program
            }
        }
    }

    // Add common addresses
    addressSet.add('So11111111111111111111111111111111111111112'); // WSOL
    addressSet.add('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'); // Token Program
    addressSet.add('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'); // Associated Token Program
    addressSet.add('11111111111111111111111111111111'); // System Program
    addressSet.add('ComputeBudget111111111111111111111111111111'); // Compute Budget Program
    addressSet.add(ARB_ROUTER_PROGRAM_ID.toBase58()); // Arb Router Program
    const [routerConfig] = deriveRouterConfigPda(payer.publicKey);
    addressSet.add(routerConfig.toBase58()); // Router config PDA

    const allAddresses = Array.from(addressSet).map(addr => new PublicKey(addr));
    console.log(`📊 Total unique addresses: ${allAddresses.length}\n`);

    // Collect all addresses already in all ALTs
    const allExistingAddresses = new Set<string>();
    for (const alt of altAccounts) {
        for (const addr of alt.state.addresses) {
            allExistingAddresses.add(addr.toBase58());
        }
    }

    const missing = allAddresses.filter((addr) => !allExistingAddresses.has(addr.toBase58()));

    if (missing.length === 0) {
        console.log('✅ All ALTs already contain all addresses');
        return { success: true, addressesAdded: 0, details: `All addresses present in ${altAccounts.length} ALT(s)` };
    }

    console.log(`\n📦 Adding ${missing.length} new addresses across ${altAccounts.length} ALT(s)...\n`);

    const maxAddressesPerAlt = Math.max(1, config.altMaxTableAddresses);
    const chunkSize = Math.max(1, config.altMaxExtendAddresses);
    let totalAdded = 0;
    let createdAltCount = 0;
    let addressesToAdd = [...missing];
    let currentAltIndex = 0;

    // Distribute addresses across existing and new ALTs
    while (addressesToAdd.length > 0) {
        // Get current ALT or create new one if needed
        let currentAlt: AddressLookupTableAccount;
        const startingCount = addressesToAdd.length;
        let createdHere = false;

        if (currentAltIndex < extendableAlts.length) {
            currentAlt = extendableAlts[currentAltIndex];
        } else {
            // Need to create a new ALT
            if (!config.altAutoCreate) {
                console.warn(`⚠️ Need ${addressesToAdd.length} more addresses but auto-create is disabled`);
                break;
            }

            console.log(`\n📦 Creating additional ALT #${currentAltIndex + 1} for remaining addresses...`);
            const newAlt = await createNewAlt({
                connection,
                payer,
                config,
                note: `pre-population ALT #${currentAltIndex + 1}`,
            });

            if (!newAlt) {
                console.error(`❌ Failed to create ALT #${currentAltIndex + 1}`);
                break;
            }

            altAccounts.push(newAlt);
            extendableAlts.push(newAlt);
            currentAlt = newAlt;
            createdHere = true;
            createdAltCount += 1;

            // Update primary ALT cache if this is the first one
            if (currentAltIndex === 0) {
                saveCachedAltAddress(newAlt.key.toBase58());
            }
        }

        // Calculate available space in current ALT
        const currentSize = currentAlt.state.addresses.length;
        const availableSpace = maxAddressesPerAlt - currentSize;

        if (availableSpace <= 0) {
            console.log(`⚠️  ALT #${currentAltIndex + 1} is full (${currentSize}/${maxAddressesPerAlt}), moving to next...`);
            currentAltIndex++;
            continue;
        }

        const planned = Math.min(availableSpace, addressesToAdd.length);
        console.log(`🔧 ALT #${currentAltIndex + 1}: ${currentAlt.key.toBase58()}`);
        console.log(`   Current: ${currentSize}/${maxAddressesPerAlt}, Adding: ${planned}`);

        let remainingSpace = availableSpace;
        const totalBatches = Math.ceil(planned / chunkSize);
        let batchIndex = 0;

        while (addressesToAdd.length > 0 && remainingSpace > 0) {
            const batchSize = Math.min(chunkSize, remainingSpace, addressesToAdd.length);
            const batch = addressesToAdd.slice(0, batchSize);
            batchIndex += 1;
            console.log(`   - Batch ${batchIndex}/${totalBatches}: Adding ${batch.length} addresses...`);

            const extendIx = AddressLookupTableProgram.extendLookupTable({
                lookupTable: currentAlt.key,
                authority: payer.publicKey,
                payer: payer.publicKey,
                addresses: batch,
            });

            try {
                const signature = await sendInstructions({
                    connection,
                    payer,
                    instructions: [extendIx],
                    priorityFeeMicroLamports: config.priorityFeeMicroLamports,
                });
                totalAdded += batch.length;
                addressesToAdd.splice(0, batch.length);
                remainingSpace -= batch.length;
                console.log(`     ✅ Tx: ${signature}`);
            } catch (error: any) {
                console.error(`     ❌ Failed: ${error.message}`);
                break;
            }

            // Delay between batches
            if (addressesToAdd.length > 0 && remainingSpace > 0) {
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }

        // Move to next ALT for remaining addresses
        currentAltIndex++;
        if (createdHere && addressesToAdd.length === startingCount) {
            break;
        }
    }

    const altsUsed = Math.min(currentAltIndex + 1, extendableAlts.length);
    console.log(`\n✅ Pre-population complete: ${totalAdded} addresses added across ${altsUsed} ALT(s)`);

    // Save all ALT addresses to cache (will be used during execution)
    const allAltAddresses = altAccounts.map(alt => alt.key.toBase58());
    console.log(`📋 ALT addresses: ${allAltAddresses.join(', ')}`);

    const finalRegistry = loadAltRegistry();
    const primaryAlt = extendableAlts[0] ?? altAccounts[0] ?? null;
    setAltFetchCache({
        registry: finalRegistry,
        altAccounts,
        extendableAlts,
        primaryAlt,
    });
    if (finalRegistry.length > 0 && (totalAdded > 0 || createdAltCount > 0)) {
        const cacheKey = buildAltCacheKey(finalRegistry);
        void refreshAltCache({ connection, registry: finalRegistry, payer, cacheKey });
    }

    return {
        success: true,
        addressesAdded: totalAdded,
        details: `Added ${totalAdded}/${missing.length} addresses across ${altsUsed} ALT(s)`,
    };
}
