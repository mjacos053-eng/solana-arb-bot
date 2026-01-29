# Optimization 03: Prebuilt Transaction Templates

## Priority: MEDIUM
## Complexity: 2-3 days
## Expected Impact: -30-50ms per transaction build
## Status: Implemented (txTemplate cache + patcher)

---

## Problem

Currently, every execution builds the transaction from scratch:
1. Fetch all account metas
2. Serialize instruction data
3. Build transaction message
4. Sign transaction

Most of this is static and can be precomputed for each route.

## Goal

Pre-build transaction templates for hot routes. At execution time, only patch the dynamic values (amountIn, minAmountOut) into the template.

---

## Technical Specification

Current implementation lives in:
- `src/execution/txTemplate.ts`
- `src/execution/txTemplateBuilder.ts`
- `src/execution/txTemplatePatcher.ts`
- `src/execution/txTemplateCache.ts`

### 1. Transaction Template Structure

```typescript
// src/execution/txTemplate.ts

import { PublicKey, TransactionInstruction, MessageV0 } from '@solana/web3.js';

export interface TxTemplate {
    routeKey: string;  // Unique identifier for the route

    // Static parts
    accountMetas: Array<{
        pubkey: PublicKey;
        isSigner: boolean;
        isWritable: boolean;
    }>;
    programIds: PublicKey[];

    // Instruction data with placeholders
    instructionDataTemplates: Array<{
        data: Buffer;
        // Offsets where dynamic values will be patched
        amountInOffset: number | null;
        minAmountOutOffset: number | null;
        // Additional dynamic fields if needed
        dynamicOffsets: Array<{
            name: string;
            offset: number;
            size: number;  // 8 for u64, 16 for u128
        }>;
    }>;

    // For ALT usage
    addressLookupTableAccounts: PublicKey[];

    // Metadata
    estimatedComputeUnits: number;
    createdAt: number;
    lastUsedAt: number;
}
```

### 2. Template Builder

```typescript
// src/execution/txTemplateBuilder.ts

import { Route, PoolInfo } from '../types';
import { DexAdapter } from '../DexAdapter';

export async function buildRouteTemplate(args: {
    route: Route;
    hopAdapters: DexAdapter[];
    hopPools: PoolInfo[];
    hopContexts: any[];
    baseMint: string;
}): Promise<TxTemplate> {
    const { route, hopAdapters, hopPools, hopContexts, baseMint } = args;

    // Use a placeholder amount to build the instruction
    const PLACEHOLDER_AMOUNT = new BN(1_000_000_000); // 1 SOL
    const PLACEHOLDER_MIN_OUT = new BN(1);

    const instructions: TransactionInstruction[] = [];
    const allAccountMetas: AccountMeta[] = [];
    const instructionDataTemplates: TxTemplate['instructionDataTemplates'] = [];

    for (let i = 0; i < route.hops.length; i++) {
        const adapter = hopAdapters[i];
        const pool = hopPools[i];
        const context = hopContexts[i];
        const hop = route.hops[i];

        // Build instruction with placeholder values
        const ix = await adapter.buildSwapInstruction({
            poolId: pool.id,
            inputMint: hop.inputMint,
            outputMint: hop.outputMint,
            amountIn: PLACEHOLDER_AMOUNT,
            minAmountOut: PLACEHOLDER_MIN_OUT,
            context,
        });

        instructions.push(ix);

        // Find offsets of placeholder values in instruction data
        const amountInOffset = findU64Offset(ix.data, PLACEHOLDER_AMOUNT);
        const minAmountOutOffset = findU64Offset(ix.data, PLACEHOLDER_MIN_OUT);

        instructionDataTemplates.push({
            data: Buffer.from(ix.data),
            amountInOffset,
            minAmountOutOffset,
            dynamicOffsets: [],
        });
    }

    // Collect all unique accounts
    const accountSet = new Map<string, AccountMeta>();
    for (const ix of instructions) {
        for (const meta of ix.keys) {
            const key = meta.pubkey.toBase58();
            const existing = accountSet.get(key);
            if (!existing) {
                accountSet.set(key, meta);
            } else {
                // Merge permissions (most permissive wins)
                accountSet.set(key, {
                    pubkey: meta.pubkey,
                    isSigner: existing.isSigner || meta.isSigner,
                    isWritable: existing.isWritable || meta.isWritable,
                });
            }
        }
    }

    return {
        routeKey: getRouteKey(route),
        accountMetas: Array.from(accountSet.values()),
        programIds: [...new Set(instructions.map(ix => ix.programId))],
        instructionDataTemplates,
        addressLookupTableAccounts: [],  // Will be populated separately
        estimatedComputeUnits: 0,  // Will be set after simulation
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
    };
}

function findU64Offset(data: Buffer, value: BN): number | null {
    const valueBuffer = value.toArrayLike(Buffer, 'le', 8);
    for (let i = 0; i <= data.length - 8; i++) {
        if (data.slice(i, i + 8).equals(valueBuffer)) {
            return i;
        }
    }
    return null;
}
```

### 3. Template Patcher (Fast Path)

```typescript
// src/execution/txTemplatePatcher.ts

export function patchTemplate(
    template: TxTemplate,
    values: {
        amountsIn: BN[];
        minAmountsOut: BN[];
    },
): Buffer[] {
    const patchedData: Buffer[] = [];

    for (let i = 0; i < template.instructionDataTemplates.length; i++) {
        const tmpl = template.instructionDataTemplates[i];
        const data = Buffer.from(tmpl.data);  // Copy

        // Patch amountIn
        if (tmpl.amountInOffset !== null && values.amountsIn[i]) {
            values.amountsIn[i].toArrayLike(Buffer, 'le', 8).copy(data, tmpl.amountInOffset);
        }

        // Patch minAmountOut
        if (tmpl.minAmountOutOffset !== null && values.minAmountsOut[i]) {
            values.minAmountsOut[i].toArrayLike(Buffer, 'le', 8).copy(data, tmpl.minAmountOutOffset);
        }

        patchedData.push(data);
    }

    return patchedData;
}
```

### 4. Template Cache

```typescript
// src/execution/txTemplateCache.ts

const templateCache = new Map<string, TxTemplate>();
const MAX_TEMPLATES = 1000;
const TEMPLATE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export function getTemplate(routeKey: string): TxTemplate | null {
    const template = templateCache.get(routeKey);
    if (!template) return null;

    // Check TTL
    if (Date.now() - template.createdAt > TEMPLATE_TTL_MS) {
        templateCache.delete(routeKey);
        return null;
    }

    template.lastUsedAt = Date.now();
    return template;
}

export function setTemplate(template: TxTemplate): void {
    // Evict oldest if at capacity
    if (templateCache.size >= MAX_TEMPLATES) {
        let oldestKey: string | null = null;
        let oldestTime = Infinity;
        for (const [key, tmpl] of templateCache) {
            if (tmpl.lastUsedAt < oldestTime) {
                oldestTime = tmpl.lastUsedAt;
                oldestKey = key;
            }
        }
        if (oldestKey) templateCache.delete(oldestKey);
    }

    templateCache.set(template.routeKey, template);
}

export function invalidateTemplate(routeKey: string): void {
    templateCache.delete(routeKey);
}
```

---

## Integration with Executor

```typescript
// In executor.ts

export async function executeAtomicArb(args: ExecuteArgs): Promise<ExecuteResult> {
    const routeKey = getRouteKey(args.route);

    // Try to use cached template
    let template = getTemplate(routeKey);

    if (!template) {
        // Build new template
        template = await buildRouteTemplate({
            route: args.route,
            hopAdapters: args.hopAdapters,
            hopPools: args.hopPools,
            hopContexts: args.hopContexts,
            baseMint: args.baseMint,
        });
        setTemplate(template);
    }

    // Calculate actual amounts
    const amountsIn = calculateAmountsIn(args);
    const minAmountsOut = calculateMinAmountsOut(args);

    // FAST PATH: Just patch the template
    const patchedData = patchTemplate(template, { amountsIn, minAmountsOut });

    // Build transaction from patched data
    const tx = buildTransactionFromTemplate(template, patchedData);

    // Sign and send
    // ...
}
```

---

## Files to Create

```
src/execution/
├── txTemplate.ts           # Template types
├── txTemplateBuilder.ts    # Build templates from routes
├── txTemplatePatcher.ts    # Patch dynamic values
└── txTemplateCache.ts      # Cache management
```

## Files to Modify

1. `src/execution/executor.ts` - Use templates instead of building from scratch

---

## ENV Variables

```bash
# Enable transaction templates
TX_TEMPLATE_ENABLED=true

# Max templates to cache
TX_TEMPLATE_MAX_CACHE=1000

# Template TTL in ms
TX_TEMPLATE_TTL_MS=600000
```

---

## Acceptance Criteria

1. [ ] Templates are built correctly for all supported DEXes
2. [ ] Patching produces identical transactions to building from scratch
3. [ ] Transaction build time reduced by 30-50ms
4. [ ] Cache eviction works correctly (LRU)
5. [ ] Templates are invalidated when pool state changes significantly

---

## Testing

1. **Correctness**: Build transaction with template vs without, compare bytes
2. **Performance**: Benchmark transaction build time with/without templates
3. **Edge cases**: Test with different route lengths, pool types

---

## Risks

- **Stale templates**: Pool accounts might change, making template invalid
- **Mitigation**:
  - Short TTL (10 min)
  - Invalidate on pool update events
  - Always re-validate account metas match current state before sending
