# Optimization 04: Aggressive Transaction Rebroadcast

## Priority: MEDIUM
## Complexity: 1 day
## Expected Impact: +10-20% landing rate
## Status: Implemented (rebroadcast loop + multi-RPC)

---

## Problem

Currently, transactions are sent once and then monitored. If the transaction doesn't land, we wait for the blockhash to expire before giving up.

In reality, transactions can be dropped at various stages:
1. Network congestion
2. Leader not receiving the transaction
3. Transaction queue overflow

Rebroadcasting the same signed transaction multiple times increases the chance of landing.

## Goal

Implement aggressive rebroadcast strategy that sends the same signed transaction multiple times until:
1. Transaction is confirmed, OR
2. Blockhash expires

---

## Technical Specification

### 1. Rebroadcast Configuration

```typescript
// src/execution/rebroadcast.ts

export interface RebroadcastConfig {
    enabled: boolean;
    intervalMs: number;       // Time between rebroadcasts (e.g., 400ms = every slot)
    maxAttempts: number;      // Max rebroadcast attempts (0 = unlimited until expiry)
    useMultipleEndpoints: boolean;  // Send to multiple RPCs in parallel
    endpoints: string[];      // List of RPC endpoints
    stopOnConfirm: boolean;   // Stop rebroadcasting once confirmed
}

const DEFAULT_CONFIG: RebroadcastConfig = {
    enabled: true,
    intervalMs: 400,          // Every slot
    maxAttempts: 0,           // Until blockhash expires
    useMultipleEndpoints: true,
    endpoints: [],            // Will use EXECUTE_RPC_BROADCAST_URLS
    stopOnConfirm: true,
};
```

### 2. Rebroadcast Loop

```typescript
// src/execution/rebroadcast.ts

import { Connection, Transaction, VersionedTransaction } from '@solana/web3.js';

export async function rebroadcastUntilConfirmed(args: {
    signedTx: Buffer;
    signature: string;
    lastValidBlockHeight: number;
    connections: Connection[];
    config: RebroadcastConfig;
    onStatusChange?: (status: 'pending' | 'confirmed' | 'failed' | 'expired') => void;
}): Promise<{
    confirmed: boolean;
    attempts: number;
    finalStatus: 'confirmed' | 'failed' | 'expired';
}> {
    const { signedTx, signature, lastValidBlockHeight, connections, config, onStatusChange } = args;

    let attempts = 0;
    let confirmed = false;
    let stopped = false;

    // Start confirmation listener
    const confirmationPromise = waitForConfirmation(connections[0], signature);

    // Rebroadcast loop
    const rebroadcastLoop = async () => {
        while (!stopped) {
            // Check blockhash expiry
            const currentBlockHeight = await connections[0].getBlockHeight('processed');
            if (currentBlockHeight > lastValidBlockHeight) {
                onStatusChange?.('expired');
                return 'expired';
            }

            // Check max attempts
            if (config.maxAttempts > 0 && attempts >= config.maxAttempts) {
                return 'max_attempts';
            }

            // Broadcast to all endpoints
            const broadcastPromises = connections.map(conn =>
                conn.sendRawTransaction(signedTx, {
                    skipPreflight: true,
                    maxRetries: 0,  // We handle retries ourselves
                }).catch(err => {
                    // Log but don't fail - transaction might already be in flight
                    console.debug(`[Rebroadcast] Send failed: ${err.message}`);
                    return null;
                })
            );

            await Promise.allSettled(broadcastPromises);
            attempts++;

            // Wait for next slot
            await sleep(config.intervalMs);
        }
        return 'stopped';
    };

    // Race between confirmation and expiry
    const result = await Promise.race([
        confirmationPromise.then(() => {
            stopped = true;
            confirmed = true;
            onStatusChange?.('confirmed');
            return 'confirmed' as const;
        }),
        rebroadcastLoop(),
    ]);

    return {
        confirmed: result === 'confirmed',
        attempts,
        finalStatus: result === 'confirmed' ? 'confirmed' : result === 'expired' ? 'expired' : 'failed',
    };
}

async function waitForConfirmation(
    connection: Connection,
    signature: string,
    timeoutMs: number = 60000,
): Promise<void> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error('Confirmation timeout'));
        }, timeoutMs);

        // Use WebSocket subscription for faster confirmation
        const subscriptionId = connection.onSignature(
            signature,
            (result) => {
                clearTimeout(timeout);
                if (result.err) {
                    reject(new Error(`Transaction failed: ${JSON.stringify(result.err)}`));
                } else {
                    resolve();
                }
            },
            'confirmed',
        );

        // Cleanup on timeout
        setTimeout(() => {
            connection.removeSignatureListener(subscriptionId);
        }, timeoutMs);
    });
}
```

### 3. Integration with Executor

```typescript
// In executor.ts

async function sendAndConfirmTransaction(args: {
    signedTx: Buffer;
    signature: string;
    lastValidBlockHeight: number;
}): Promise<SendResult> {
    const { signedTx, signature, lastValidBlockHeight } = args;

    const config = getRebroadcastConfig();
    const connections = getExecutionConnections();

    // First send
    await broadcastToAll(signedTx, connections);

    if (!config.enabled) {
        // Old behavior: just wait for confirmation
        return waitForConfirmationWithTimeout(connections[0], signature);
    }

    // New behavior: aggressive rebroadcast
    const result = await rebroadcastUntilConfirmed({
        signedTx,
        signature,
        lastValidBlockHeight,
        connections,
        config,
        onStatusChange: (status) => {
            if (status === 'confirmed') {
                console.log(`✅ [TX] ${signature.slice(0, 8)}... confirmed after ${result.attempts} broadcasts`);
            }
        },
    });

    return {
        success: result.confirmed,
        signature,
        attempts: result.attempts,
        status: result.finalStatus,
    };
}
```

### 4. Multiple Endpoint Support

```typescript
// src/execution/connections.ts

let executionConnections: Connection[] | null = null;

export function getExecutionConnections(): Connection[] {
    if (executionConnections) return executionConnections;

    const urls: string[] = [];

    // Primary execute RPC
    const primaryUrl = process.env.EXECUTE_RPC_URL;
    if (primaryUrl) urls.push(primaryUrl);

    // Additional broadcast URLs
    const broadcastUrls = process.env.EXECUTE_RPC_BROADCAST_URLS?.split(',')
        .map(url => url.trim())
        .filter(url => url.length > 0) || [];
    urls.push(...broadcastUrls);

    // Deduplicate
    const uniqueUrls = [...new Set(urls)];

    executionConnections = uniqueUrls.map(url => new Connection(url, 'confirmed'));

    console.log(`📡 [TX] Initialized ${executionConnections.length} broadcast connections`);

    return executionConnections;
}
```

---

## Files to Create

```
src/execution/
├── rebroadcast.ts      # Rebroadcast logic
└── connections.ts      # Multi-connection management (if not exists)
```

## Files to Modify

1. `src/execution/executor.ts` - Use rebroadcast instead of single send
2. `src/execution/txMonitor.ts` - Integrate with rebroadcast (avoid duplicate work)

---

## ENV Variables

```bash
# Rebroadcast configuration
REBROADCAST_ENABLED=true
REBROADCAST_INTERVAL_MS=400      # Every slot (400ms)
REBROADCAST_MAX_ATTEMPTS=0       # 0 = unlimited until blockhash expiry

# Multiple broadcast endpoints (comma-separated)
EXECUTE_RPC_BROADCAST_URLS=https://rpc1.example.com,https://rpc2.example.com

# Stop rebroadcasting once confirmed
REBROADCAST_STOP_ON_CONFIRM=true
```

---

## Acceptance Criteria

1. [ ] Transactions are rebroadcast every ~400ms until confirmed or expired
2. [ ] Rebroadcast stops immediately when transaction is confirmed
3. [ ] Rebroadcast stops when blockhash expires
4. [ ] Multiple RPC endpoints are used in parallel
5. [ ] Logging shows number of broadcast attempts
6. [ ] No duplicate transactions (same signature = same tx)

---

## Testing

1. **Simulated congestion**: Test during high network activity
2. **Confirmation speed**: Measure time to confirm with vs without rebroadcast
3. **Landing rate**: Compare landing rate over 100 transactions

---

## Risks

- **Rate limits**: Aggressive sending might hit RPC rate limits
- **Mitigation**: Use multiple RPC endpoints, respect rate limits per endpoint

- **Network spam**: Too aggressive could be seen as spam
- **Mitigation**: 400ms interval is reasonable (1 per slot), don't go lower

---

## Notes

- The transaction signature stays the same across rebroadcasts (same signed tx)
- This is safe because Solana deduplicates by signature
- This is a well-known technique used by Jito and other MEV infrastructure
