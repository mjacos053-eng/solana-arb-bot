import { Connection } from '@solana/web3.js';

function parseListEnv(value: string): string[] {
    return value
        .split(/[,\s]+/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
}

const BROADCAST_RPC_URLS = parseListEnv(process.env.EXECUTE_RPC_BROADCAST_URLS || '');
const broadcastConnectionCache = new Map<string, Connection[]>();

export function getBroadcastConnections(primary: Connection): Connection[] {
    const primaryUrl = primary.rpcEndpoint;
    const cached = broadcastConnectionCache.get(primaryUrl);
    if (cached) return cached;

    const urls = BROADCAST_RPC_URLS.filter((url) => url !== primaryUrl);
    const uniqueUrls = Array.from(new Set(urls));
    const connections = uniqueUrls.map((url) => new Connection(url, 'processed'));
    broadcastConnectionCache.set(primaryUrl, connections);
    return connections;
}

export async function broadcastRawTransaction(args: {
    rawTx: Buffer;
    signature: string;
    connections: Connection[];
    skipPreflight: boolean;
    maxRetries?: number;
}): Promise<{ successes: number; failures: number }> {
    const { rawTx, signature, connections, skipPreflight, maxRetries = 0 } = args;

    if (connections.length === 0) {
        throw new Error('No RPC connections available for broadcast');
    }

    const sendResults = await Promise.allSettled(
        connections.map((connection) =>
            connection.sendRawTransaction(rawTx, { skipPreflight, maxRetries })
        )
    );

    let successes = 0;
    let failures = 0;
    let lastError: string | undefined;

    for (const result of sendResults) {
        if (result.status === 'fulfilled') {
            successes += 1;
            continue;
        }

        const message = result.reason?.message ? String(result.reason.message) : String(result.reason);
        const normalized = message.toLowerCase();
        if (normalized.includes('already processed') || normalized.includes('already known')) {
            successes += 1;
            continue;
        }

        failures += 1;
        lastError = message;
    }

    if (successes === 0) {
        throw new Error(`All RPC broadcasts failed for ${signature}: ${lastError ?? 'unknown error'}`);
    }

    return { successes, failures };
}
