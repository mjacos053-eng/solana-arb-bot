import { AccountMeta, PublicKey } from '@solana/web3.js';

export function collectWritableAccountsFromMetas(metas: AccountMeta[]): PublicKey[] {
    const seen = new Set<string>();
    const accounts: PublicKey[] = [];
    for (const meta of metas) {
        if (!meta.isWritable) continue;
        const key = meta.pubkey.toBase58();
        if (seen.has(key)) continue;
        seen.add(key);
        accounts.push(meta.pubkey);
    }
    return accounts;
}
