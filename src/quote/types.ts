import BN from 'bn.js';
import { AccountSnapshot, PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from '../types';

export type AccountSnapshotGetter = (account: string, maxAgeMs?: number) => AccountSnapshot | null;

export type LocalQuoteRequest = {
    adapterName: string;
    pool: PoolInfo;
    poolAccount: PoolAccountSnapshot | null;
    inputMint: string;
    outputMint: string;
    amountIn: BN;
    dependencyAccounts?: string[];
    getAccountSnapshot: AccountSnapshotGetter;
    accountMaxAgeMs?: number;
    prefetchAccounts?: (accounts: string[]) => void | Promise<void>;
};

export type LocalQuoteResult = SimulateSwapResult;

export interface LocalQuoter {
    name: string;
    supports(adapterName: string, poolType: string): boolean;
    quote(request: LocalQuoteRequest): LocalQuoteResult | null | Promise<LocalQuoteResult | null>;
}
