# 16. Implementation of 3-Hop Arbitrage Routes

## Overview

Current: A → B → A (2 hops)
Target: A → B → C → A (3 hops)

3-hop routes increase combinatorial space significantly, finding opportunities missed by 2-hop.

## Components to Modify

### 1. Route Generation (`src/scanner/routes.ts`)

```typescript
// Current 2-hop generation
function generate2HopRoutes(pools: Pool[], baseToken: string): Route[] {
    // A → B → A
}

// New 3-hop generation
function generate3HopRoutes(pools: Pool[], baseToken: string): Route[] {
    const routes: Route[] = [];
    const poolsByToken = groupPoolsByToken(pools);

    // For each pool containing base token (hop 1: A → B)
    for (const pool1 of poolsByToken.get(baseToken) || []) {
        const tokenB = getOtherToken(pool1, baseToken);

        // For each pool containing B (hop 2: B → C)
        for (const pool2 of poolsByToken.get(tokenB) || []) {
            if (pool2.id === pool1.id) continue; // Skip same pool
            const tokenC = getOtherToken(pool2, tokenB);
            if (tokenC === baseToken) continue; // Would be 2-hop

            // For each pool containing C and base (hop 3: C → A)
            for (const pool3 of poolsByToken.get(tokenC) || []) {
                if (pool3.id === pool1.id || pool3.id === pool2.id) continue;
                if (!poolContainsToken(pool3, baseToken)) continue;

                routes.push({
                    hops: [
                        { poolId: pool1.id, tokenIn: baseToken, tokenOut: tokenB },
                        { poolId: pool2.id, tokenIn: tokenB, tokenOut: tokenC },
                        { poolId: pool3.id, tokenIn: tokenC, tokenOut: baseToken },
                    ],
                    baseToken,
                });
            }
        }
    }

    return deduplicateRoutes(routes);
}
```

### 2. Scanner (`src/scanner/scanner.ts`)

#### Update MAX_HOPS config
```typescript
const MAX_HOPS = parseNumberEnv(process.env.MAX_HOPS, 2);
const MIN_HOPS = parseNumberEnv(process.env.MIN_HOPS, 2);
```

#### Update route loading
```typescript
function loadRoutes(): Route[] {
    let routes: Route[] = [];

    if (MIN_HOPS <= 2 && MAX_HOPS >= 2) {
        routes.push(...generate2HopRoutes(pools, baseToken));
    }

    if (MIN_HOPS <= 3 && MAX_HOPS >= 3) {
        routes.push(...generate3HopRoutes(pools, baseToken));
    }

    return routes;
}
```

#### Update hybrid scanner (3-hop supported)
```typescript
// Update golden search to handle 3 swaps
async function goldenSearchOptimalAmount(route: Route, ...): Promise<OptimalResult> {
    // Same algorithm, just iterate over 3 hops instead of 2
}
```

### 3. Quote Engine (`src/quote/`)

No changes needed - already handles N hops via loop.

### 4. On-Chain Router (`programs/arb_router/src/lib.rs`)

#### Option A: Add dedicated 3-hop instruction

```rust
pub fn execute_route_3hop(
    ctx: Context<ExecuteRoute3Hop>,
    amount_in: u64,
    minimum_out: u64,
    swap_data_1: Vec<u8>,
    swap_data_2: Vec<u8>,
    swap_data_3: Vec<u8>,
) -> Result<()> {
    // Similar to execute_route but with 3 CPI calls
    let mid1 = execute_swap_cpi(&ctx.accounts.swap1_accounts, amount_in, &swap_data_1)?;
    let mid2 = execute_swap_cpi(&ctx.accounts.swap2_accounts, mid1, &swap_data_2)?;
    let final_out = execute_swap_cpi(&ctx.accounts.swap3_accounts, mid2, &swap_data_3)?;

    require!(final_out >= minimum_out, RouterError::SlippageExceeded);
    require!(final_out > amount_in, RouterError::NotProfitable);

    Ok(())
}

#[derive(Accounts)]
pub struct ExecuteRoute3Hop<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,

    // Swap 1 accounts
    pub swap1_program: AccountInfo<'info>,
    // ... swap1 accounts

    // Swap 2 accounts
    pub swap2_program: AccountInfo<'info>,
    // ... swap2 accounts

    // Swap 3 accounts
    pub swap3_program: AccountInfo<'info>,
    // ... swap3 accounts
}
```

#### Option B: Dynamic N-hop instruction (more complex)

```rust
pub fn execute_route_dynamic(
    ctx: Context<ExecuteRouteDynamic>,
    amount_in: u64,
    minimum_out: u64,
    hop_count: u8,
    swap_data: Vec<Vec<u8>>,
) -> Result<()> {
    require!(hop_count >= 2 && hop_count <= 4, RouterError::InvalidHopCount);

    let mut current_amount = amount_in;

    for i in 0..hop_count {
        current_amount = execute_swap_by_index(
            &ctx.remaining_accounts,
            i as usize,
            current_amount,
            &swap_data[i as usize],
        )?;
    }

    require!(current_amount >= minimum_out, RouterError::SlippageExceeded);
    require!(current_amount > amount_in, RouterError::NotProfitable);

    Ok(())
}
```

### 5. Transaction Builder (`src/execution/executor.ts`)

```typescript
function buildArbTransaction(route: Route, ...): Transaction {
    const instructions: TransactionInstruction[] = [];

    // Compute budget
    instructions.push(setComputeUnitLimit(route.hops.length === 3 ? 800_000 : 600_000));
    instructions.push(setComputeUnitPrice(priorityFee));

    // Guards for each hop
    for (const [index, hop] of route.hops.entries()) {
        const guard = buildGuardInstruction(hop, swapResults[index]);
        if (guard) instructions.push(guard);
    }

    // Execute route instruction
    if (route.hops.length === 2) {
        instructions.push(buildExecuteRoute2HopInstruction(...));
    } else if (route.hops.length === 3) {
        instructions.push(buildExecuteRoute3HopInstruction(...));
    }

    return buildVersionedTransaction(instructions, alts);
}
```

### 6. CU Estimation (`src/execution/cuEstimator.ts`)

```typescript
function estimateCU(route: Route): number {
    let cu = 50_000; // Base overhead

    for (const hop of route.hops) {
        cu += estimateSwapCU(hop.poolType);
    }

    // 3-hop typically needs more due to additional account lookups
    if (route.hops.length === 3) {
        cu *= 1.1; // 10% buffer for 3-hop
    }

    return Math.min(cu, 1_400_000);
}
```

## Configuration

Add to `.env`:
```bash
# Route generation
MIN_HOPS=2
MAX_HOPS=3

# 3-hop specific
THREE_HOP_ENABLED=true
THREE_HOP_MIN_PROFIT_MULTIPLIER=1.5  # Require 50% more profit for 3-hop
THREE_HOP_MAX_ROUTES=500             # Limit 3-hop route count
THREE_HOP_MIN_POOL_TVL=10000
THREE_HOP_FILTER_SAME_TYPE=false
THREE_HOP_WHITELIST_ONLY=true
THREE_HOP_TRIANGLES=USDC-USDT,USDC-mSOL,USDC-jitoSOL,mSOL-jitoSOL
```

## Transaction Size Considerations

### Account Count Estimation

| Pool Type | Accounts per Swap |
|-----------|-------------------|
| Raydium AMM | 12-15 |
| Raydium CLMM | 15-20 |
| Orca Whirlpool | 12-18 |
| Meteora DLMM | 15-20 |

3-hop worst case: 20 × 3 = 60 accounts
With ALT: Fits in single transaction

### CU Budget

| Route Type | Typical CU |
|------------|------------|
| AMM + AMM | 150-200k |
| CLMM + CLMM | 250-400k |
| AMM + CLMM + DLMM | 350-500k |
| CLMM × 3 | 450-700k |

Safe limit: 800k CU for 3-hop

## Route Filtering Strategy

```typescript
function filter3HopRoutes(routes: Route[]): Route[] {
    return routes.filter(route => {
        // Skip if all pools are same type (likely same liquidity source)
        const types = new Set(route.hops.map(h => h.poolType));
        if (types.size === 1) return false;

        // Skip if combined TVL too low
        const totalTvl = route.hops.reduce((sum, h) => sum + h.pool.tvl, 0);
        if (totalTvl < 100_000) return false;

        // Skip if any pool has very low liquidity
        if (route.hops.some(h => h.pool.tvl < 20_000)) return false;

        return true;
    });
}
```

## Priority: 2-hop vs 3-hop

When both are profitable:
```typescript
function selectBestRoute(routes: ProfitableRoute[]): ProfitableRoute {
    // Sort by net profit (after fees)
    const sorted = routes.sort((a, b) => b.netProfit - a.netProfit);

    // If top route is 3-hop, verify it's significantly better
    const best = sorted[0];
    if (best.hops.length === 3) {
        const best2Hop = sorted.find(r => r.hops.length === 2);
        if (best2Hop && best.netProfit < best2Hop.netProfit * 1.3) {
            // 3-hop not 30% better, prefer 2-hop for speed
            return best2Hop;
        }
    }

    return best;
}
```

## Testing Plan

1. **Unit tests**: Route generation produces valid 3-hop routes
2. **Simulation**: All 3-hop routes simulate successfully
3. **Devnet**: Deploy router, test 3-hop execution
4. **Mainnet dry-run**: Log opportunities without executing
5. **Production**: Enable with conservative limits

## Expected Impact

- Route count: 68 → ~500-1000 (with 3-hop)
- Opportunity frequency: +50-100% (more combinations)
- Profit per trade: Similar or slightly lower (more fees)
- Latency: +20-40ms per scan cycle (more routes)

## Risks

1. **Higher CU cost** - may hit limits on complex routes
2. **More failed txs** - 3 points of failure vs 2
3. **Slower execution** - larger transactions
4. **MEV vulnerability** - more time for frontrunning

## Implementation Order

1. Route generation (generate3HopRoutes)
2. Scanner support (remove warning, update config)
3. On-chain router (execute_route_3hop)
4. Transaction builder
5. Testing on devnet
6. Production deployment
