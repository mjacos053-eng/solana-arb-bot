import BN from 'bn.js';
import { PublicKey, Signer, TransactionInstruction } from '@solana/web3.js';

export type SwapBuildResult = {
    dex: string;
    poolId: string;
    inputMint: PublicKey;
    outputMint: PublicKey;
    amountIn: BN;
    expectedOut: BN;
    minOut: BN;
    preInstructions: TransactionInstruction[];
    instructions: TransactionInstruction[];
    postInstructions: TransactionInstruction[];
    signers: Signer[];
    lookupTableAddresses: PublicKey[];
    rentAccounts?: RentAccountRecord[];
};

export type RentAccountRecord = {
    type: 'ata' | 'openorders';
    address: PublicKey;
    owner?: PublicKey;
    mint?: PublicKey;
    programId?: PublicKey;
    market?: PublicKey;
    rentLamports?: number;
    note?: string;
};

export type ExecutionResult = {
    attempted: boolean;
    submitted: boolean;
    reverted?: boolean;
    confirmation?: 'pending' | 'confirmed' | 'failed' | 'expired';
    signature?: string;
    reason?: string;
    details?: string;
    ignoreCircuitBreaker?: boolean;
    expectedOut?: BN;
    minOut?: BN;
    minProfitLamports?: BN;
    estimatedFeesLamports?: number;
    timings?: Record<string, number>;
    totalTimeMs?: number;
    computeUnitLimit?: number;
    priorityFeeLamports?: number;
    jito?: {
        enabled: boolean;
        tipLamports?: number;
        bundleId?: string;
    };
    sender?: {
        enabled: boolean;
        submitted?: boolean;
        endpoint?: string;
        error?: string;
    };
    rebate?: {
        enabled: boolean;
        submitted?: boolean;
        endpoint?: string;
        address?: string;
        error?: string;
    };
};
