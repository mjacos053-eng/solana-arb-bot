import fs from 'fs';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { bundle as jitoBundle, searcher as jitoSearcher } from 'jito-ts';
import { createCachedFetcher } from '../utils/staleWhileRevalidate';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

export interface JitoConfig {
    enabled: boolean;
    blockEngineUrl: string;
    grpcUrl: string;
    authKeypair?: Keypair;
    tipAccount: string;
    tipPercentage: number;
    minTipLamports: number;
    maxTipLamports: number;
    defaultFloorLamports: number;
    tipPerCuMicroLamports: number;
    profitCapPct: number;
    competitiveMultiplier: number;
    adaptiveEnabled: boolean;
    adaptiveSampleSize: number;
    adaptivePercentile: number;
}

const TIP_ACCOUNT_CACHE_TTL_MS = parseNumberEnv(process.env.JITO_TIP_ACCOUNT_TTL_MS, 5 * 60 * 1000);
const DEBUG_CACHE = parseBoolEnv(process.env.DEBUG_CACHE, false);

// Jito tip accounts (from official docs - fetched from getTipAccounts)
const JITO_TIP_ACCOUNTS = [
    '96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5',
    'HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe',
    'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY',
    'ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49',
    'DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh',
    'ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt',
    'DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL',
    '3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT',
];

export class JitoClient {
    private config: JitoConfig;
    private httpEndpoint: string;
    private grpcClient: jitoSearcher.SearcherClient | null;
    private tipAccountsCache: ReturnType<typeof createCachedFetcher<string[]>> | null;

    constructor(config: JitoConfig) {
        this.config = config;
        // Use HTTP JSON-RPC endpoint (no auth required)
        // Strip any existing scheme from blockEngineUrl to avoid double https://
        const host = config.blockEngineUrl.replace(/^https?:\/\//, '');
        this.httpEndpoint = `https://${host}/api/v1/bundles`;
        this.grpcClient = config.authKeypair
            ? jitoSearcher.searcherClient(config.grpcUrl, config.authKeypair)
            : null;
        if (!this.grpcClient) {
            console.warn('⚠️ [Jito] gRPC auth keypair not configured, using HTTP bundle submission');
        }

        this.tipAccountsCache = null;
        if (this.grpcClient && TIP_ACCOUNT_CACHE_TTL_MS > 0) {
            this.tipAccountsCache = createCachedFetcher(
                TIP_ACCOUNT_CACHE_TTL_MS,
                async () => {
                    const result = await this.grpcClient!.getTipAccounts();
                    if (!result.ok) {
                        throw new Error(result.error.message);
                    }
                    return result.value || [];
                },
                { name: 'jito-tip-accounts', debug: DEBUG_CACHE }
            );
        }
    }

    hasGrpc(): boolean {
        return !!this.grpcClient;
    }

    subscribeBundleResults(
        onResult: (result: any) => void,
        onError: (error: Error) => void
    ): (() => void) | null {
        if (!this.grpcClient) return null;
        return this.grpcClient.onBundleResult(onResult, onError);
    }

    /**
     * Send a bundle of transactions to Jito (gRPC if configured, else HTTP)
     * @param transactions - Array of transactions to bundle
     * @returns Bundle ID
     */
    async sendBundle(transactions: VersionedTransaction[]): Promise<string> {
        if (!this.config.enabled) {
            throw new Error('Jito is not enabled');
        }

        if (this.grpcClient) {
            const bundleLimit = Math.max(1, transactions.length);
            const bundle = new jitoBundle.Bundle(transactions, bundleLimit);
            const result = await this.grpcClient.sendBundle(bundle);
            if (!result.ok) {
                throw new Error(`Jito gRPC bundle failed: ${result.error.message}`);
            }
            const bundleId = result.value;
            console.log(`📦 [Jito] Bundle submitted (gRPC): ${bundleId}`);
            console.log(`🔗 [Jito] Explorer URL: https://jito.wtf/bundle/${bundleId}`);
            return bundleId;
        }

        // Jito HTTP API expects base64-encoded serialized transactions.
        const encodedTransactions = transactions.map(tx =>
            Buffer.from(tx.serialize()).toString('base64')
        );

        const payload = {
            jsonrpc: '2.0',
            id: 1,
            method: 'sendBundle',
            params: [encodedTransactions],
        };

        // Debug: log request details
        if (process.env.DEBUG_JITO === 'true') {
            console.log(`🔍 [Jito Debug] Endpoint: ${this.httpEndpoint}`);
            console.log(`🔍 [Jito Debug] Transactions count: ${encodedTransactions.length}`);
            console.log(`🔍 [Jito Debug] First tx length: ${encodedTransactions[0]?.length || 0} chars`);
            console.log(`🔍 [Jito Debug] Payload:`, JSON.stringify({
                ...payload,
                params: [encodedTransactions.map((tx, i) => `tx${i}: ${tx.length} chars`)],
            }, null, 2));
        }

        const response = await fetch(this.httpEndpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
        });

        // Debug: log response status
        if (process.env.DEBUG_JITO === 'true') {
            console.log(`🔍 [Jito Debug] Response status: ${response.status} ${response.statusText}`);
        }

        if (!response.ok) {
            const errorText = await response.text();
            let errorData: any;
            try {
                errorData = JSON.parse(errorText);
            } catch {
                errorData = { message: errorText };
            }

            // Handle rate limiting (429) - fail immediately, don't retry
            // Arbitrage opportunities are time-sensitive, retrying is pointless
            if (response.status === 429) {
                throw new Error(
                    `HTTP 429: Jito rate limited. Skipping opportunity.`
                );
            }

            // For other HTTP errors, throw immediately
            throw new Error(`HTTP error ${response.status}: ${errorText}`);
        }

        const result = await response.json() as { error?: { message?: string; code?: number }; result?: string | { bundleId?: string; uuid?: string } };

        // Debug: log full response
        if (process.env.DEBUG_JITO === 'true') {
            console.log(`🔍 [Jito Debug] Full API response:`, JSON.stringify(result, null, 2));
        }

        if (result.error) {
            // Handle rate limiting in JSON-RPC error response - fail immediately
            if (result.error.code === -32097 || result.error.message?.includes('rate limited')) {
                throw new Error(
                    `Jito rate limited: ${result.error.message}. Skipping opportunity.`
                );
            }
            throw new Error(`Jito bundle failed: ${result.error.message || JSON.stringify(result.error)}`);
        }

        // Handle different response formats
        let bundleId: string | undefined;

        if (typeof result.result === 'string') {
            bundleId = result.result;
        } else if (result.result && typeof result.result === 'object') {
            bundleId = result.result.bundleId || result.result.uuid;
        }

        if (!bundleId) {
            console.error(`❌ [Jito] Unexpected response format:`, JSON.stringify(result, null, 2));
            console.error(`❌ [Jito] This might indicate the API format has changed or bundle was rejected.`);
            throw new Error(`No bundle ID in response. Response: ${JSON.stringify(result)}`);
        }

        // Validate bundle ID format (should be base58 string, typically 64 chars for hex or variable for base58)
        if (bundleId.length < 32 || bundleId.length > 128) {
            console.warn(`⚠️ [Jito] Bundle ID length seems unusual: ${bundleId.length} chars. ID: ${bundleId}`);
        }

        console.log(`📦 [Jito] Bundle submitted: ${bundleId}`);
        console.log(`🔗 [Jito] Explorer URL: https://jito.wtf/bundle/${bundleId}`);
        console.log(`💡 [Jito] If bundle doesn't appear in explorer, it may have been rejected by Jito.`);
        return bundleId;
    }

    /**
     * Get bundle status via HTTP API (single bundle)
     * @param bundleId - Bundle ID to check
     * @returns Bundle status
     */
    async getBundleStatus(bundleId: string): Promise<any> {
        const statuses = await this.getBundleStatuses([bundleId]);
        return statuses?.[0] || null;
    }

    /**
     * Get bundle statuses via HTTP API (batch)
     * @param bundleIds - Array of bundle IDs to check
     * @returns Array of bundle statuses
     */
    async getBundleStatuses(bundleIds: string[]): Promise<any[]> {
        const payload = {
            jsonrpc: '2.0',
            id: 1,
            method: 'getBundleStatuses',
            params: [bundleIds],
        };

        try {
            const response = await fetch(this.httpEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
            });

            if (!response.ok) {
                return [];
            }

            const result = await response.json() as { error?: any; result?: { value?: any[] } };

            if (result.error) {
                return [];
            }

            return result.result?.value || [];
        } catch (error: any) {
            console.warn(`⚠️ [Jito] Failed to get bundle statuses: ${error.message}`);
            return [];
        }
    }

    /**
     * Get inflight bundle statuses (returns status within 5 min window)
     * Returns: Landed, Pending, Failed, Invalid
     * @param bundleIds - Array of bundle IDs to check
     * @returns Array of inflight bundle statuses with detailed info
     */
    async getInflightBundleStatuses(bundleIds: string[]): Promise<any[]> {
        const payload = {
            jsonrpc: '2.0',
            id: 1,
            method: 'getInflightBundleStatuses',
            params: [bundleIds],
        };

        try {
            const response = await fetch(this.httpEndpoint, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
            });

            if (!response.ok) {
                const errorText = await response.text();
                console.error(`❌ [Jito] getInflightBundleStatuses HTTP error: ${response.status} ${errorText}`);
                return [];
            }

            const result = await response.json() as { error?: any; result?: { value?: any[] } };

            if (result.error) {
                console.error(`❌ [Jito] getInflightBundleStatuses error:`, JSON.stringify(result.error, null, 2));
                return [];
            }

            return result.result?.value || [];
        } catch (error: any) {
            console.warn(`⚠️ [Jito] Failed to get inflight bundle statuses: ${error.message}`);
            return [];
        }
    }

    /**
     * Simulate bundle before sending (for debugging)
     * Uses Helius RPC which supports simulateBundle (not available on Jito block engine)
     * @param transactions - Array of transactions to simulate
     * @returns Simulation result or null on error
     */
    async simulateBundle(transactions: VersionedTransaction[]): Promise<any> {
        // Use Helius RPC for simulation (block engine doesn't support simulateBundle)
        const heliusApiKey = process.env.HELIUS_API_KEY;
        if (!heliusApiKey) {
            console.warn('⚠️ [Jito] HELIUS_API_KEY not set, skipping bundle simulation');
            return null;
        }

        const heliusRpcUrl = `https://mainnet.helius-rpc.com/?api-key=${heliusApiKey}`;

        // Helius expects base64 encoding
        const encodedTransactions = transactions.map(tx =>
            Buffer.from(tx.serialize()).toString('base64')
        );

        // Create empty configs for each transaction (required by Helius API)
        const emptyConfigs = transactions.map(() => null);

        const payload = {
            jsonrpc: '2.0',
            id: 1,
            method: 'simulateBundle',
            params: [
                { encodedTransactions },
                {
                    preExecutionAccountsConfigs: emptyConfigs,
                    postExecutionAccountsConfigs: emptyConfigs,
                    skipSigVerify: true,
                    replaceRecentBlockhash: true,
                }
            ],
        };

        try {
            const response = await fetch(heliusRpcUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(payload),
            });

            if (!response.ok) {
                const errorText = await response.text();
                console.error(`❌ [Jito] simulateBundle HTTP error: ${response.status} ${errorText}`);
                return null;
            }

            const result = await response.json() as any;

            if (result.error) {
                console.error(`❌ [Jito] simulateBundle error:`, JSON.stringify(result.error, null, 2));
                return null;
            }

            return result.result;
        } catch (error: any) {
            console.error(`❌ [Jito] simulateBundle exception: ${error.message}`);
            return null;
        }
    }

    /**
     * Get tip account (randomly select one from known accounts)
     * @returns Tip account address
     */
    async getTipAccount(): Promise<string> {
        if (this.grpcClient) {
            if (TIP_ACCOUNT_CACHE_TTL_MS > 0) {
                try {
                    const accounts = await this.tipAccountsCache?.get();
                    if (accounts && accounts.length > 0) {
                        const randomIndex = Math.floor(Math.random() * accounts.length);
                        return accounts[randomIndex];
                    }
                } catch (error: any) {
                    console.warn(`⚠️ [Jito] Tip account cache refresh failed: ${error.message}`);
                }
            } else {
                const result = await this.grpcClient.getTipAccounts();
                if (result.ok && result.value.length > 0) {
                    const randomIndex = Math.floor(Math.random() * result.value.length);
                    return result.value[randomIndex];
                }
                if (!result.ok) {
                    console.warn(`⚠️ [Jito] Failed to fetch tip accounts via gRPC: ${result.error.message}`);
                }
            }
        }
        // Just return a random tip account from the known list
        const randomIndex = Math.floor(Math.random() * JITO_TIP_ACCOUNTS.length);
        return JITO_TIP_ACCOUNTS[randomIndex];
    }

    /**
     * Get tip percentage from config
     * @returns Tip percentage (0-100)
     */
    getTipPercentage(): number {
        return this.config.tipPercentage;
    }

    /**
     * Close the client (no-op for HTTP)
     */
    close(): void {
        // Nothing to close for HTTP client
    }
}

/**
 * Get Jito configuration from environment variables
 */
export function getJitoConfig(): JitoConfig {
    const enabled = parseBoolEnv(process.env.JITO_ENABLED ?? process.env.JITO_ENABLE, true);
    const blockEngineUrl = process.env.JITO_BLOCK_ENGINE_URL || 'https://frankfurt.mainnet.block-engine.jito.wtf';
    const grpcUrl = normalizeGrpcUrl(
        process.env.JITO_BLOCK_ENGINE_GRPC_URL || 'frankfurt.mainnet.block-engine.jito.wtf:443'
    );
    const authKeypair = loadAuthKeypair(process.env.JITO_AUTH_KEYPAIR_PATH);

    const tipAccount = process.env.JITO_TIP_ACCOUNT || 'Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY';
    const tipPercentage = parseFloat(process.env.JITO_TIP_PERCENTAGE || '0');
    const minTipLamports = parseInt(process.env.JITO_MIN_TIP_LAMPORTS || '100000', 10); // Default 0.0001 SOL
    const maxTipLamports = parseInt(process.env.JITO_MAX_TIP_LAMPORTS || '10000000', 10); // Default 0.01 SOL
    const defaultFloorLamports = parseNumberEnv(process.env.JITO_DEFAULT_FLOOR_LAMPORTS, minTipLamports);
    const tipPerCuMicroLamports = parseNumberEnv(process.env.JITO_TIP_PER_CU_MICROLAMPORTS, 150);
    const profitCapPct = parseNumberEnv(process.env.JITO_PROFIT_CAP_PCT, 50);
    const competitiveMultiplier = parseNumberEnv(process.env.JITO_COMPETITIVE_MULTIPLIER, 1.5);
    const adaptiveEnabled = parseBoolEnv(process.env.JITO_ADAPTIVE_ENABLED, true);
    const adaptiveSampleSize = Math.max(10, parseNumberEnv(process.env.JITO_ADAPTIVE_SAMPLE_SIZE, 100));
    const adaptivePercentile = Math.max(0, Math.min(100, parseNumberEnv(process.env.JITO_ADAPTIVE_PERCENTILE, 75)));

    return {
        enabled,
        blockEngineUrl,
        grpcUrl,
        authKeypair,
        tipAccount,
        tipPercentage,
        minTipLamports,
        maxTipLamports,
        defaultFloorLamports,
        tipPerCuMicroLamports,
        profitCapPct,
        competitiveMultiplier,
        adaptiveEnabled,
        adaptiveSampleSize,
        adaptivePercentile,
    };
}

function normalizeGrpcUrl(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return '';
    const withoutScheme = trimmed.replace(/^https?:\/\//, '');
    const host = withoutScheme.split('/')[0];
    return host.includes(':') ? host : `${host}:443`;
}

function loadAuthKeypair(pathValue: string | undefined): Keypair | undefined {
    if (!pathValue) return undefined;
    const raw = JSON.parse(fs.readFileSync(pathValue, 'utf-8')) as number[];
    return Keypair.fromSecretKey(new Uint8Array(raw));
}
