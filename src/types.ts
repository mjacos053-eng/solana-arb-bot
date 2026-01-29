import BN from 'bn.js';

export type Token = {
    symbol: string;
    address: string;
    decimals: number;
};

export type PoolInfo = {
    id: string;                    // адрес аккаунта пула
    type: 'Concentrated' | 'Standard' | 'Orderbook' | 'Cpmm';  // тип пула
    programId: string;            // ID программы Raydium
    tokenA: Token;
    tokenB: Token;
    vaultA?: string;
    vaultB?: string;
    vault0?: string;
    vault1?: string;
    tokenVaultA?: string;
    tokenVaultB?: string;
    reserveA?: string;
    reserveB?: string;
    reserveX?: string;
    reserveY?: string;
    price?: number;               // текущая цена A/B
    feeRate?: number;             // комиссия (например, 0.0025)
    tvl?: number;                 // Total Value Locked
    volume24h?: number;           // объём за 24ч
};

export type AccountSnapshot = {
    data: Buffer;
    updatedAt: number;
    slot?: number;
    owner?: string;
    lamports?: number;
    executable?: boolean;
};

export type PoolAccountSnapshot = AccountSnapshot;

export interface SimulateSwapResult {
    expectedOut: BN
    executionPrice: BN
    feeAmount: BN
    coverageComplete?: boolean
    binArraysUsed?: number
    binsCrossed?: number
    binArraysTouched?: number
    tickArraysTouched?: number
    hasToken2022?: boolean
    hasTransferHook?: boolean
    activeBinId?: number
    sqrtPrice?: BN
    sqrtPriceX64?: BN
}

export type RouteHop = {
    dex: string;
    poolId: string;
    inputMint: string;
    outputMint: string;
    inputSymbol: string;
    outputSymbol: string;
};

export type Route = {
    hops: RouteHop[];
    fromSymbol: string;
    totalPools: number;
};
