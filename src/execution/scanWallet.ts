import { AccountInfo, Connection, PublicKey, clusterApiUrl } from '@solana/web3.js';
import {
    AccountLayout,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID,
    getAssociatedTokenAddressSync,
} from '@solana/spl-token';
import { OpenOrders } from '@project-serum/serum';
import { owner } from '../raydium/config';
import { RentAccountRecord } from './types';
import { recordRentAccounts } from './rentRegistry';
import { sleep } from '../utils';
import { parseNumberEnv } from '../utils/env';

const DEFAULT_OPENBOOK_PROGRAM_ID = 'srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX';
const OPENBOOK_SCAN_PAGE_LIMIT = parseNumberEnv(process.env.OPENBOOK_SCAN_PAGE_LIMIT, 1000);
const OPENBOOK_SCAN_MAX_PAGES = parseNumberEnv(process.env.OPENBOOK_SCAN_MAX_PAGES, 50);
const OPENBOOK_SCAN_PAGE_DELAY_MS = parseNumberEnv(process.env.OPENBOOK_SCAN_PAGE_DELAY_MS, 200);

function toPublicKey(value: PublicKey | Uint8Array | Buffer): PublicKey {
    if (value instanceof PublicKey) return value;
    return new PublicKey(value);
}

function decodeMint(data: Buffer): PublicKey | null {
    try {
        const decoded = AccountLayout.decode(data);
        return toPublicKey(decoded.mint);
    } catch {
        return null;
    }
}

function buildAtaRecord(args: {
    address: PublicKey;
    owner: PublicKey;
    mint: PublicKey;
    programId: PublicKey;
    rentLamports: number;
}): RentAccountRecord {
    return {
        type: 'ata',
        address: args.address,
        owner: args.owner,
        mint: args.mint,
        programId: args.programId,
        rentLamports: args.rentLamports,
        note: 'scan',
    };
}

function buildOpenOrdersRecord(args: {
    address: PublicKey;
    owner: PublicKey;
    market: PublicKey;
    programId: PublicKey;
    rentLamports?: number;
}): RentAccountRecord {
    return {
        type: 'openorders',
        address: args.address,
        owner: args.owner,
        market: args.market,
        programId: args.programId,
        rentLamports: args.rentLamports,
        note: 'scan',
    };
}

async function fetchTokenAccounts(args: {
    connection: Connection;
    wallet: PublicKey;
    programId: PublicKey;
}): Promise<{ pubkey: PublicKey; account: AccountInfo<Buffer> }[]> {
    const { connection, wallet, programId } = args;
    const result = await connection.getTokenAccountsByOwner(wallet, { programId });
    return result.value.map(({ pubkey, account }) => ({
        pubkey,
        account,
    }));
}

function decodeRpcAccountData(data: any): Buffer | null {
    if (!data) return null;
    if (Array.isArray(data) && typeof data[0] === 'string') {
        return Buffer.from(data[0], 'base64');
    }
    if (typeof data === 'string') {
        return Buffer.from(data, 'base64');
    }
    return null;
}

async function fetchOpenOrdersPaginated(args: {
    connection: Connection;
    owner: PublicKey;
    programId: PublicKey;
}): Promise<OpenOrders[]> {
    const { connection, owner, programId } = args;
    const layout = OpenOrders.getLayout(programId);
    const filters = [
        {
            memcmp: {
                offset: layout.offsetOf('owner'),
                bytes: owner.toBase58(),
            },
        },
        {
            dataSize: layout.span,
        },
    ];

    const openOrders: OpenOrders[] = [];
    let paginationKey: string | undefined = undefined;

    const pageLimit = Math.max(1, OPENBOOK_SCAN_PAGE_LIMIT);
    const maxPages = Math.max(1, OPENBOOK_SCAN_MAX_PAGES);

    for (let page = 0; page < maxPages; page += 1) {
        const config: any = {
            encoding: 'base64',
            withContext: true,
            filters,
            limit: pageLimit,
        };
        if (paginationKey) {
            config.paginationKey = paginationKey;
        }

        const response = await (connection as any)._rpcRequest('getProgramAccountsV2', [
            programId.toBase58(),
            config,
        ]);

        if (response?.error) {
            throw new Error(response.error?.message || 'getProgramAccountsV2 failed');
        }

        const value = response?.result?.value;
        const accounts = value?.accounts;
        if (!Array.isArray(accounts) || accounts.length === 0) {
            break;
        }

        for (const item of accounts) {
            try {
                const data = decodeRpcAccountData(item.account?.data);
                if (!data) continue;
                const info: AccountInfo<Buffer> = {
                    data,
                    executable: item.account?.executable ?? false,
                    lamports: item.account?.lamports ?? 0,
                    owner: new PublicKey(item.account?.owner),
                    rentEpoch: item.account?.rentEpoch ?? 0,
                };
                const account = OpenOrders.fromAccountInfo(new PublicKey(item.pubkey), info, programId);
                openOrders.push(account);
            } catch {
                // skip invalid accounts
            }
        }

        paginationKey = value?.paginationKey ?? undefined;
        if (!paginationKey || accounts.length < pageLimit) {
            break;
        }
        if (OPENBOOK_SCAN_PAGE_DELAY_MS > 0) {
            await sleep(OPENBOOK_SCAN_PAGE_DELAY_MS);
        }
    }

    return openOrders;
}

async function fetchOpenOrdersWithFallback(args: {
    connection: Connection;
    owner: PublicKey;
    programId: PublicKey;
}): Promise<OpenOrders[]> {
    try {
        return await fetchOpenOrdersPaginated(args);
    } catch (error: any) {
        console.warn(`⚠️ Openbook paginated scan failed: ${error.message}`);
        return await OpenOrders.findForOwner(args.connection, args.owner, args.programId);
    }
}

function dedupeRentAccounts(records: RentAccountRecord[]): RentAccountRecord[] {
    const unique = new Map<string, RentAccountRecord>();
    for (const record of records) {
        const key = record.address.toBase58();
        if (!unique.has(key)) {
            unique.set(key, record);
        }
    }
    return Array.from(unique.values());
}

export async function scanWalletAndRecord(): Promise<void> {
    const rpcUrl = process.env.SOLANA_RPC_URL || clusterApiUrl('mainnet-beta');
    const connection = new Connection(rpcUrl, 'confirmed');
    const wallet = owner.publicKey;

    console.log(`🔍 Scanning wallet ${wallet.toBase58()}...`);

    const records: RentAccountRecord[] = [];
    const tokenPrograms = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
    for (const programId of tokenPrograms) {
        const accounts = await fetchTokenAccounts({ connection, wallet, programId });
        for (const { pubkey, account } of accounts) {
            const mint = decodeMint(account.data);
            if (!mint) continue;
            const ata = getAssociatedTokenAddressSync(
                mint,
                wallet,
                true,
                programId,
                ASSOCIATED_TOKEN_PROGRAM_ID
            );
            if (!ata.equals(pubkey)) continue;
            records.push(buildAtaRecord({
                address: pubkey,
                owner: wallet,
                mint,
                programId,
                rentLamports: account.lamports,
            }));
        }
    }

    const openbookProgramId = new PublicKey(process.env.OPENBOOK_PROGRAM_ID || DEFAULT_OPENBOOK_PROGRAM_ID);
    try {
        const openOrders = await fetchOpenOrdersWithFallback({ connection, owner: wallet, programId: openbookProgramId });
        if (openOrders.length) {
            const infos = await connection.getMultipleAccountsInfo(openOrders.map((oo) => oo.address));
            openOrders.forEach((openOrdersAccount, index) => {
                const info = infos[index];
                const rentLamports = info?.lamports ?? undefined;
                const market = toPublicKey(openOrdersAccount.market);
                records.push(buildOpenOrdersRecord({
                    address: openOrdersAccount.address,
                    owner: wallet,
                    market,
                    programId: openbookProgramId,
                    rentLamports,
                }));
            });
        }
    } catch (error: any) {
        console.warn(`⚠️ Openbook scan skipped: ${error.message}`);
    }

    const deduped = dedupeRentAccounts(records);
    recordRentAccounts(deduped);

    const ataCount = deduped.filter((record) => record.type === 'ata').length;
    const openOrdersCount = deduped.filter((record) => record.type === 'openorders').length;
    console.log(`✅ Wallet scan complete. ATA: ${ataCount}, OpenOrders: ${openOrdersCount}`);
    console.log('📁 Saved to data/rent_accounts.json');
}
