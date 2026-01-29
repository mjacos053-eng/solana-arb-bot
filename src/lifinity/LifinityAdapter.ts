import { Connection } from '@solana/web3.js';
import { DexAdapter } from '../DexAdapter';
import { PoolAccountSnapshot, PoolInfo, SimulateSwapResult, Token } from '../types';
import BN from 'bn.js';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import Decimal from 'decimal.js';
import { isExecutionQuiet, simulateSwapByPrice } from '../utils';

const CACHE_FILE = path.join(__dirname, '../../data/lifinity_pools.json');
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_FEE_BPS = Number.isFinite(Number(process.env.FIXED_DEX_FEE_BPS))
    ? Number(process.env.FIXED_DEX_FEE_BPS)
    : 25;
const LIFINITY_POOLS_URL = process.env.LIFINITY_POOLS_URL || 'https://api.lifinity.io/v1/pools';
const MIN_TVL = Number(process.env.FILTER_MIN_TVL || 0);
const MIN_VOLUME = Number(process.env.FILTER_MIN_VOLUME_24H || 0);

// Lifinity V2 program IDs
const LIFINITY_V2_PROGRAM = '2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c';

// IMPORTANT: Lifinity DEX shut down in December 2025
// All pools return "ProgramIsFrozen" error - do not use
// Keeping adapter code in case they relaunch
const LIFINITY_DEFUNCT = true;

function isCacheValid(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    const stats = fs.statSync(filePath);
    return Date.now() - stats.mtimeMs < CACHE_TTL_MS;
}

function getNumber(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
}

function normalizeToken(raw: any, fallbackSymbol = 'UNKNOWN', fallbackDecimals = 9): Token {
    return {
        address: raw?.address || raw?.mint || '',
        symbol: raw?.symbol || fallbackSymbol,
        decimals: getNumber(raw?.decimals) ?? fallbackDecimals,
    };
}

function parsePrice(pool: any, tokenA: Token, tokenB: Token): number | null {
    const direct = getNumber(pool.price) ?? getNumber(pool.price_ema) ?? getNumber(pool.currentPrice) ?? getNumber(pool.lastPrice);
    if (direct && direct > 0) return direct;

    const reserveA =
        getNumber(pool.reserveA) ??
        getNumber(pool.tokenAReserve) ??
        getNumber(pool.baseReserve) ??
        getNumber(pool.tokenA?.reserve) ??
        getNumber(pool.tokenA?.amount);

    const reserveB =
        getNumber(pool.reserveB) ??
        getNumber(pool.tokenBReserve) ??
        getNumber(pool.quoteReserve) ??
        getNumber(pool.tokenB?.reserve) ??
        getNumber(pool.tokenB?.amount);

    if (reserveA && reserveB) {
        const reserveADec = new Decimal(reserveA).div(new Decimal(10).pow(tokenA.decimals));
        const reserveBDec = new Decimal(reserveB).div(new Decimal(10).pow(tokenB.decimals));
        if (reserveADec.gt(0)) {
            return reserveBDec.div(reserveADec).toNumber();
        }
    }

    return null;
}

export class LifinityAdapter extends DexAdapter {
    name = 'Lifinity';
    private connection!: Connection;
    private pools: PoolInfo[] = [];

    async init(rpcUrl: string): Promise<void> {
        this.connection = new Connection(rpcUrl, 'confirmed');
        console.log('Lifinity Adapter initialized successfully.');
    }

    async loadAllPools(): Promise<void> {
        // Lifinity shut down in December 2025 - all pools return ProgramIsFrozen
        if (LIFINITY_DEFUNCT) {
            console.log('⚠️  [Lifinity] DEX shut down Dec 2025 - skipping pool load');
            this.pools = [];
            return;
        }

        try {
            if (isCacheValid(CACHE_FILE)) {
                const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
                this.pools = cached as PoolInfo[];
                console.log(`📁 [Lifinity] Loaded pools from cache: ${this.pools.length}`);
                return;
            }

            // No API available - would need to fetch from on-chain
            console.log('🌐 [Lifinity] No pool source available');
            this.pools = [];
        } catch (error: any) {
            console.error(`❌ [Lifinity] Failed to load pools: ${error.message}`);
            this.pools = [];
        }
    }

    getAllPools(): PoolInfo[] {
        return this.pools;
    }

    async prepareSwapContext(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
        poolAccount?: PoolAccountSnapshot | null;
        allowRpc?: boolean;
    }): Promise<any> {
        try {
            // Для Lifinity просто повертаємо pool info
            const pool = this.pools.find(p => p.id === args.poolId);

            if (!pool) {
                return null;
            }

            return {
                pool,
            };
        } catch (error: any) {
            if (!isExecutionQuiet()) {
                console.error(`❌ [Lifinity] prepareSwapContext error: ${error.message}`);
            }
            return null;
        }
    }

    simulateWithContext(
        context: any,
        poolId: string,
        inputMint: string,
        amountIn: BN,
        typePool?: string
    ): SimulateSwapResult {
        try {
            if (!context || !context.pool) {
                return {
                    expectedOut: new BN(0),
                    executionPrice: new BN(0),
                    feeAmount: new BN(0),
                };
            }

            const { pool } = context;

            const feeBps = pool.feeRate !== undefined
                ? Math.round(pool.feeRate * 10000)
                : DEFAULT_FEE_BPS;

            return simulateSwapByPrice({
                amountIn,
                inputMint,
                tokenA: pool.tokenA,
                tokenB: pool.tokenB,
                price: pool.price ?? 0,
                feeBps,
            });
        } catch (error: any) {
            if (!isExecutionQuiet()) {
                console.error(`❌ [Lifinity] simulateWithContext error: ${error.message}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }

    async simulateSwap(args: {
        poolId: string;
        inputMint: string;
        amountIn: BN;
        typePool?: string;
    }): Promise<SimulateSwapResult> {
        try {
            const context = await this.prepareSwapContext(args);
            return this.simulateWithContext(
                context,
                args.poolId,
                args.inputMint,
                args.amountIn,
                args.typePool
            );
        } catch (error: any) {
            if (!isExecutionQuiet()) {
                console.error(`❌ [Lifinity] simulateSwap error: ${error.message}`);
            }
            return {
                expectedOut: new BN(0),
                executionPrice: new BN(0),
                feeAmount: new BN(0),
            };
        }
    }
}
