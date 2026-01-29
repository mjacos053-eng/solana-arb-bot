import axios from 'axios';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';

export type HeliusSenderConfig = {
    enabled: boolean;
    endpoint: string;
    timeoutMs: number;
    minTipLamports: number;
};

const DEFAULT_ENDPOINT = 'https://sender.helius-rpc.com/fast';
const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_MIN_TIP_LAMPORTS = 200000;
const DEFAULT_TIP_ACCOUNTS = [
    '4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE',
    'D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ',
    '9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta',
    '5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn',
    '2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD',
    '2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ',
    'wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF',
    '3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT',
    '4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey',
    '4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or',
];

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

function formatSenderError(error: unknown, endpoint: string): string {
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
        return `Helius Sender request failed${suffix} at ${endpoint}: ${bodyText}`;
    }
    return `Helius Sender request failed${suffix} at ${endpoint}: ${error.message}`;
}

function parseAccountList(value: string | undefined): string[] {
    if (!value) return [];
    const entries = value
        .split(/[,\s]+/)
        .map(entry => entry.trim())
        .filter(entry => entry.length > 0);
    return Array.from(new Set(entries));
}

export function getHeliusSenderConfig(): HeliusSenderConfig {
    const enabled = parseBoolEnv(process.env.HELIUS_SENDER_ENABLED, false);
    const endpoint = process.env.HELIUS_SENDER_URL || DEFAULT_ENDPOINT;
    const timeoutMs = parseNumberEnv(process.env.HELIUS_SENDER_TIMEOUT_MS, DEFAULT_TIMEOUT_MS);
    const minTipLamports = Math.max(0, parseNumberEnv(process.env.HELIUS_SENDER_MIN_TIP_LAMPORTS, DEFAULT_MIN_TIP_LAMPORTS));
    return {
        enabled,
        endpoint,
        timeoutMs,
        minTipLamports,
    };
}

export function getHeliusSenderTipAccounts(): string[] {
    const envAccounts = parseAccountList(process.env.HELIUS_SENDER_TIP_ACCOUNTS);
    return envAccounts.length > 0 ? envAccounts : DEFAULT_TIP_ACCOUNTS;
}

export function pickHeliusSenderTipAccount(): string | null {
    const accounts = getHeliusSenderTipAccounts();
    if (accounts.length === 0) return null;
    const index = Math.floor(Math.random() * accounts.length);
    return accounts[index] || null;
}

export async function sendRawTransactionViaHeliusSender(args: {
    rawTx: Buffer;
    signature: string;
    endpoint?: string;
    timeoutMs?: number;
}): Promise<{ signature: string; endpoint: string }> {
    const endpoint = args.endpoint || DEFAULT_ENDPOINT;
    const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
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
        throw new Error(formatSenderError(error, endpoint));
    }

    const result = response.data;
    if (result?.error?.message) {
        throw new Error(`Helius Sender error: ${result.error.message}`);
    }

    const signature = result?.result;
    if (typeof signature !== 'string' || signature.length === 0) {
        throw new Error(`Helius Sender invalid response for ${args.signature}`);
    }

    return {
        signature,
        endpoint,
    };
}
