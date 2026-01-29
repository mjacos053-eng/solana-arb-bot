import { Connection, PublicKey, TransactionInstruction } from '@solana/web3.js';
import {
    ASSOCIATED_TOKEN_PROGRAM_ID,
    TOKEN_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID,
    createAssociatedTokenAccountIdempotentInstruction,
    getAssociatedTokenAddressSync,
} from '@solana/spl-token';

const tokenProgramCache = new Map<string, PublicKey>();
const ataExistenceCache = new Map<string, boolean>();

export type AtaPlan = {
    address: PublicKey;
    tokenProgramId: PublicKey;
    instructions: TransactionInstruction[];
    rentLamports: number;
    isNew: boolean;
};

export type AtaMode = 'create' | 'require' | 'assume';

export async function getTokenProgramId(connection: Connection, mint: PublicKey): Promise<PublicKey> {
    const key = mint.toBase58();
    const cached = tokenProgramCache.get(key);
    if (cached) return cached;

    const info = await connection.getAccountInfo(mint);
    if (!info) {
        throw new Error(`Mint account not found: ${key}`);
    }

    const owner = info.owner;
    if (!owner.equals(TOKEN_PROGRAM_ID) && !owner.equals(TOKEN_2022_PROGRAM_ID)) {
        throw new Error(`Unsupported token program for mint ${key}`);
    }

    tokenProgramCache.set(key, owner);
    return owner;
}

export async function getOrCreateAtaPlan(args: {
    connection?: Connection;
    owner: PublicKey;
    payer: PublicKey;
    mint: PublicKey;
    mode?: AtaMode;
    tokenProgramId?: PublicKey;
}): Promise<AtaPlan> {
    const { connection, owner, payer, mint } = args;
    const mode: AtaMode = args.mode ?? 'create';
    const tokenProgramId = args.tokenProgramId ?? (
        mode === 'assume'
            ? TOKEN_PROGRAM_ID
            : await getTokenProgramId(connection as Connection, mint)
    );
    const ata = getAssociatedTokenAddressSync(
        mint,
        owner,
        true,
        tokenProgramId,
        ASSOCIATED_TOKEN_PROGRAM_ID
    );

    if (mode === 'assume') {
        return { address: ata, tokenProgramId, instructions: [], rentLamports: 0, isNew: false };
    }

    if (!connection) {
        throw new Error('Connection required for ATA existence check');
    }

    const cacheKey = ata.toBase58();
    if (ataExistenceCache.get(cacheKey) !== true) {
        const info = await connection.getAccountInfo(ata);
        if (info) {
            ataExistenceCache.set(cacheKey, true);
        }
    }

    if (ataExistenceCache.get(cacheKey)) {
        return { address: ata, tokenProgramId, instructions: [], rentLamports: 0, isNew: false };
    }

    if (mode === 'require') {
        throw new Error(`ATA missing for mint ${mint.toBase58()}`);
    }

    const ix = createAssociatedTokenAccountIdempotentInstruction(
        payer,
        ata,
        owner,
        mint,
        tokenProgramId,
        ASSOCIATED_TOKEN_PROGRAM_ID
    );
    const rentLamports = await connection.getMinimumBalanceForRentExemption(165);
    return { address: ata, tokenProgramId, instructions: [ix], rentLamports, isNew: true };
}
