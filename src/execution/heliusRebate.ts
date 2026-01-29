import axios from 'axios';
import { owner } from '../raydium/config';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

export type HeliusRebateConfig = {
    enabled: boolean;
    endpoint?: string;
    address?: string;
    timeoutMs: number;
};

const DEFAULT_TIMEOUT_MS = 1500;
const DEFAULT_RPC_ENDPOINT = 'https://mainnet.helius-rpc.com';

function safeStringify(value: unknown, maxLength: number): string {
    if (value === undefined) return '';
    let output = '';
    if (typeof value === 'string') {
        output = value;
    } else {
        try {
            output = JSON.stringify(value);
        } catch (error) {
            output = String(error ?? value);
        }
    }
    if (output.length > maxLength) {
        return `${output.slice(0, maxLength)}...`;
    }
    return output;
}

function formatRebateError(error: unknown, endpoint: string): string {
    if (!axios.isAxiosError(error)) {
        return error instanceof Error ? error.message : String(error);
    }

    const status = error.response?.status;
    const statusText = error.response?.statusText;
    const headers = error.response?.headers || {};
    const requestId =
        headers['x-request-id'] ||
        headers['x-amzn-requestid'] ||
        headers['x-amzn-trace-id'] ||
        headers['x-correlation-id'];
    const bodyText = safeStringify(error.response?.data, 800);
    const code = error.code;

    const details: string[] = [];
    if (status || statusText) {
        details.push(`HTTP ${status ?? ''}${statusText ? ` ${statusText}` : ''}`.trim());
    }
    if (code) details.push(code);
    if (requestId) details.push(`requestId=${requestId}`);

    const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
    if (bodyText) {
        return `Helius rebate request failed${suffix} at ${endpoint}: ${bodyText}`;
    }
    return `Helius rebate request failed${suffix} at ${endpoint}: ${error.message}`;
}

function isHeliusEndpoint(endpoint: string): boolean {
    const normalized = endpoint.toLowerCase();
    return normalized.includes('helius');
}

function appendRebateAddress(endpoint: string, address: string): string {
    try {
        const url = new URL(endpoint);
        url.searchParams.set('rebate-address', address);
        return url.toString();
    } catch {
        const separator = endpoint.includes('?') ? '&' : '?';
        return `${endpoint}${separator}rebate-address=${address}`;
    }
}

function resolveRebateAddress(): string | undefined {
    const explicit = process.env.HELIUS_REBATE_ADDRESS;
    if (explicit && explicit.trim().length > 0) return explicit.trim();

    try {
        return owner.publicKey.toBase58();
    } catch {
        return undefined;
    }
}

function resolveRebateEndpoint(): string | undefined {
    const explicit = process.env.HELIUS_REBATE_RPC_URL;
    if (explicit && explicit.trim().length > 0) return explicit.trim();

    const heliusRpcUrl = process.env.HELIUS_RPC_URL;
    if (heliusRpcUrl && heliusRpcUrl.trim().length > 0) return heliusRpcUrl.trim();

    const apiKey = process.env.HELIUS_API_KEY;
    if (apiKey && apiKey.trim().length > 0) {
        return `${DEFAULT_RPC_ENDPOINT}/?api-key=${apiKey.trim()}`;
    }

    return undefined;
}

export function getHeliusRebateConfig(): HeliusRebateConfig {
    const enabled = parseBoolEnv(process.env.HELIUS_REBATE_ENABLED, false);
    const timeoutMs = parseNumberEnv(process.env.HELIUS_REBATE_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    if (!enabled) {
        return { enabled: false, timeoutMs };
    }

    const address = resolveRebateAddress();
    if (!address) {
        console.warn('⚠️ [Rebate] Helius rebate enabled but no rebate address available');
        return { enabled: false, timeoutMs };
    }

    const endpoint = resolveRebateEndpoint();
    if (!endpoint) {
        console.warn('⚠️ [Rebate] Helius rebate enabled but no RPC endpoint configured');
        return { enabled: false, timeoutMs };
    }

    if (!isHeliusEndpoint(endpoint)) {
        console.warn('⚠️ [Rebate] Rebate endpoint does not look like Helius RPC');
    }

    const rebateEndpoint = appendRebateAddress(endpoint, address);
    return {
        enabled: true,
        endpoint: rebateEndpoint,
        address,
        timeoutMs,
    };
}

export async function sendRawTransactionViaHeliusRebate(args: {
    rawTx: Buffer;
    signature: string;
    endpoint?: string;
    timeoutMs?: number;
}): Promise<{ signature: string; endpoint: string; address?: string }> {
    const config = getHeliusRebateConfig();
    const endpoint = args.endpoint || config.endpoint;
    const timeoutMs = args.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!endpoint) {
        throw new Error('Helius rebate endpoint is not configured');
    }

    const encodedTx = args.rawTx.toString('base64');

    let response;
    try {
        response = await axios.post(
            endpoint,
            {
                jsonrpc: '2.0',
                id: Date.now().toString(),
                method: 'sendTransaction',
                params: [
                    encodedTx,
                    {
                        encoding: 'base64',
                        skipPreflight: true,
                        maxRetries: 0,
                    },
                ],
            },
            {
                timeout: timeoutMs,
                headers: { 'Content-Type': 'application/json' },
            }
        );
    } catch (error) {
        throw new Error(formatRebateError(error, endpoint));
    }

    const result = response.data;
    if (result?.error?.message) {
        throw new Error(`Helius rebate error: ${result.error.message}`);
    }

    const signature = result?.result;
    if (typeof signature !== 'string' || signature.length === 0) {
        throw new Error(`Helius rebate invalid response for ${args.signature}`);
    }

    return {
        signature,
        endpoint,
        address: config.address,
    };
}
