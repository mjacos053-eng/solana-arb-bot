import { AccountMeta, PublicKey } from '@solana/web3.js';
import { Route } from '../types';
import { RouterHop } from './arbRouter';

export type TxTemplateHop = {
    hop: RouterHop;
    accounts: AccountMeta[];
    inputMint: PublicKey;
    outputMint: PublicKey;
    dex: string;
    poolId: string;
};

export type TxTemplate = {
    routeKey: string;
    hops: TxTemplateHop[];
    remainingAccounts: AccountMeta[];
    poolIds: string[];
    estimatedComputeUnits?: number;
    createdAt: number;
    lastUsedAt: number;
};

export function getRouteKey(route: Route): string {
    return route.hops
        .map((hop) => `${hop.poolId}:${hop.inputMint}>${hop.outputMint}`)
        .join('|');
}
