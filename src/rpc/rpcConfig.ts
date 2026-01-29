import { clusterApiUrl } from '@solana/web3.js';
import dotenv from 'dotenv';

dotenv.config();

export type RpcProvider = 'helius' | 'alchemy' | 'quicknode' | 'chainstack' | 'public';

export interface RpcEndpoints {
    scan: string;
    execute: string;
}

/**
 * Get RPC URL for a specific provider
 */
function getRpcUrl(provider: RpcProvider): string {
    switch (provider) {
        case 'helius': {
            const explicitUrl = process.env.HELIUS_RPC_URL;
            if (explicitUrl) {
                return explicitUrl;
            }
            const apiKey = process.env.HELIUS_API_KEY;
            if (!apiKey) {
                console.warn('⚠️ HELIUS_API_KEY not set, falling back to public RPC');
                return clusterApiUrl('mainnet-beta');
            }
            return `https://mainnet.helius-rpc.com/?api-key=${apiKey}`;
        }

        case 'alchemy': {
            const apiKey = process.env.ALCHEMY_API_KEY;
            if (!apiKey) {
                console.warn('⚠️ ALCHEMY_API_KEY not set, falling back to public RPC');
                return clusterApiUrl('mainnet-beta');
            }
            return `https://solana-mainnet.g.alchemy.com/v2/${apiKey}`;
        }

        case 'quicknode': {
            const endpoint = process.env.QUICKNODE_ENDPOINT;
            if (!endpoint) {
                console.warn('⚠️ QUICKNODE_ENDPOINT not set, falling back to public RPC');
                return clusterApiUrl('mainnet-beta');
            }
            return endpoint;
        }

        case 'chainstack': {
            const endpoint = process.env.CHAINSTACK_ENDPOINT;
            if (!endpoint) {
                console.warn('⚠️ CHAINSTACK_ENDPOINT not set, falling back to public RPC');
                return clusterApiUrl('mainnet-beta');
            }
            return endpoint;
        }

        case 'public':
            return clusterApiUrl('mainnet-beta');

        default:
            console.warn(`⚠️ Unknown RPC provider: ${provider}, using public RPC`);
            return clusterApiUrl('mainnet-beta');
    }
}

/**
 * Get configured RPC endpoints for scanning and execution
 */
export function getRpcEndpoints(): RpcEndpoints {
    const defaultProvider = (process.env.RPC_PROVIDER || 'helius') as RpcProvider;
    const scanProvider = (process.env.RPC_PROVIDER_SCAN || defaultProvider) as RpcProvider;
    const executeProvider = (process.env.RPC_PROVIDER_EXECUTE || defaultProvider) as RpcProvider;

    const scanUrl = getRpcUrl(scanProvider);
    const executeUrl = getRpcUrl(executeProvider);

    console.log(`🌐 RPC Configuration:`);
    console.log(`   Scanning: ${getProviderDisplayName(scanProvider, scanUrl)}`);
    if (scanProvider !== executeProvider) {
        console.log(`   Execution: ${getProviderDisplayName(executeProvider, executeUrl)}`);
    } else {
        console.log(`   Using same RPC for both scanning and execution`);
    }

    return {
        scan: scanUrl,
        execute: executeUrl,
    };
}

/**
 * Get display name for provider
 */
function getProviderDisplayName(provider: RpcProvider, url: string): string {
    if (url.includes('helius')) return `Helius RPC (custom limits)`;
    if (url.includes('alchemy')) return `Alchemy RPC (25 RPS, 30M CU/month)`;
    if (url.includes('quicknode')) return `QuickNode RPC (15 RPS, 10M credits/month)`;
    if (url.includes('chainstack')) return `Chainstack RPC (10-15 RPS, 3M req/month)`;
    return `Public RPC (rate limited)`;
}

/**
 * Get recommended batch settings for current RPC provider
 */
export function getRecommendedBatchSettings(provider: RpcProvider): {
    batchSize: number;
    batchDelay: number;
} {
    switch (provider) {
        case 'alchemy':
            return { batchSize: 3, batchDelay: 1000 }; // 25 RPS - most generous

        case 'quicknode':
            return { batchSize: 2, batchDelay: 1000 }; // 15 RPS

        case 'helius':
        case 'chainstack':
            return { batchSize: 1, batchDelay: 2000 }; // 10 RPS - conservative

        case 'public':
            return { batchSize: 1, batchDelay: 3000 }; // Very conservative

        default:
            return { batchSize: 1, batchDelay: 2000 };
    }
}
