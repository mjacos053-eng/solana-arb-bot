import BN from 'bn.js';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult } from './types'
import { PublicKey, TransactionInstruction } from '@solana/web3.js';

export abstract class DexAdapter {
    abstract name: string

    /**
     * Initialize adapter using existing RPC connection.
     * @param connection Solana Connection instance.
     */
    abstract init(connection: string): Promise<void>

    /**
     * Load all active DEX pools
     */
    abstract loadAllPools(): Promise<void>

    /**
     * Get list of all pools
     */
    abstract getAllPools(): PoolInfo[]

    /**
     * Prepare swap context
     */
    abstract prepareSwapContext(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
        poolAccount?: PoolAccountSnapshot | null;
        allowRpc?: boolean;
    }): Promise<any>;


    /**
     * Simulate swap using context
     */
    abstract simulateWithContext(
        context: any,
        poolId: string,
        inputMint: string,
        amountIn: BN,
        typePool?: string,
    ): SimulateSwapResult;

    /**
     * Simulate swap input → output
     */
    abstract simulateSwap(args: {
        poolId: string,
        inputMint: string,
        amountIn: BN,
        typePool?: string,
    }): Promise<SimulateSwapResult>
}
