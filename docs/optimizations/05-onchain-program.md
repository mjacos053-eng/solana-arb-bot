# Optimization 05: On-Chain Arbitrage Program (Rust/Anchor)

## Priority: VERY HIGH
## Complexity: 1-2 weeks
## Expected Impact: Guaranteed profit or revert (no gas loss on failed arbs)
## Status: Implemented (arb_router) + ongoing hardening

---

## Problem

Current architecture:
1. Off-chain: Detect opportunity
2. Off-chain: Build transaction with expected amounts
3. On-chain: Execute swaps
4. Risk: Price moves between detection and execution → **loss**

Even with fresh quotes, there's a race condition. If another bot takes the opportunity first, or price moves, the transaction succeeds but with a loss.

## Goal

Create an on-chain Solana program that:
1. Receives swap instructions
2. Executes all swaps atomically
3. **Checks final balance > initial balance**
4. **Reverts entire transaction if no profit**

This guarantees: either profit or no execution (and no wasted gas beyond simulation).

Current implementation:
- `programs/arb_router/src/lib.rs` already enforces `minProfitLamports`.
- Client encodes hops via `src/execution/arbRouter.ts` and builds CPI accounts in `src/execution/routerBuilder.ts`.

---

## Technical Specification

### 1. Program Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Arbitrage Router Program                  │
├─────────────────────────────────────────────────────────────┤
│                                                             │
│  ┌─────────────┐    ┌─────────────┐    ┌─────────────┐     │
│  │  Initialize │    │   Execute   │    │  Withdraw   │     │
│  │   Config    │    │  Arbitrage  │    │   Profits   │     │
│  └─────────────┘    └─────────────┘    └─────────────┘     │
│                            │                                │
│                            ▼                                │
│  ┌──────────────────────────────────────────────────────┐  │
│  │                   CPI to DEX Programs                 │  │
│  │  ┌─────────┐  ┌─────────┐  ┌─────────┐  ┌─────────┐  │  │
│  │  │ Raydium │  │  Orca   │  │ Meteora │  │  ...    │  │  │
│  │  └─────────┘  └─────────┘  └─────────┘  └─────────┘  │  │
│  └──────────────────────────────────────────────────────┘  │
│                            │                                │
│                            ▼                                │
│  ┌──────────────────────────────────────────────────────┐  │
│  │              Profit Check & Revert Logic              │  │
│  │                                                        │  │
│  │   final_balance >= initial_balance + min_profit       │  │
│  │   OR REVERT                                           │  │
│  └──────────────────────────────────────────────────────┘  │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### 2. Program Instructions

```rust
// programs/arb-router/src/lib.rs

use anchor_lang::prelude::*;
use anchor_spl::token::{Token, TokenAccount, Transfer};

declare_id!("ArbRouter111111111111111111111111111111111");

#[program]
pub mod arb_router {
    use super::*;

    /// Initialize router config (owner, allowed tokens, etc.)
    pub fn initialize(ctx: Context<Initialize>, min_profit_lamports: u64) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.owner = ctx.accounts.owner.key();
        config.min_profit_lamports = min_profit_lamports;
        config.total_profit = 0;
        config.total_trades = 0;
        Ok(())
    }

    /// Execute arbitrage with profit guarantee
    pub fn execute_arbitrage(
        ctx: Context<ExecuteArbitrage>,
        swap_data: Vec<SwapInstruction>,
        min_profit: u64,
    ) -> Result<()> {
        // 1. Record initial balance
        let initial_balance = ctx.accounts.base_token_account.amount;

        // 2. Execute all swaps via CPI
        for swap in swap_data.iter() {
            match swap.dex {
                Dex::Raydium => execute_raydium_swap(ctx, swap)?,
                Dex::Orca => execute_orca_swap(ctx, swap)?,
                Dex::Meteora => execute_meteora_swap(ctx, swap)?,
            }
        }

        // 3. Reload account to get final balance
        ctx.accounts.base_token_account.reload()?;
        let final_balance = ctx.accounts.base_token_account.amount;

        // 4. CRITICAL: Check profit
        require!(
            final_balance >= initial_balance.checked_add(min_profit).unwrap(),
            ArbError::InsufficientProfit
        );

        // 5. Update stats
        let config = &mut ctx.accounts.config;
        config.total_profit += final_balance - initial_balance;
        config.total_trades += 1;

        emit!(ArbitrageExecuted {
            initial_balance,
            final_balance,
            profit: final_balance - initial_balance,
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Withdraw accumulated profits to owner
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        // Transfer from router's token account to owner
        let cpi_accounts = Transfer {
            from: ctx.accounts.router_token_account.to_account_info(),
            to: ctx.accounts.owner_token_account.to_account_info(),
            authority: ctx.accounts.config.to_account_info(),
        };

        let seeds = &[b"config".as_ref(), &[ctx.bumps.config]];
        let signer = &[&seeds[..]];

        let cpi_ctx = CpiContext::new_with_signer(
            ctx.accounts.token_program.to_account_info(),
            cpi_accounts,
            signer,
        );

        anchor_spl::token::transfer(cpi_ctx, amount)?;

        Ok(())
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct SwapInstruction {
    pub dex: Dex,
    pub pool_id: Pubkey,
    pub amount_in: u64,
    pub min_amount_out: u64,
    pub a_to_b: bool,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, PartialEq)]
pub enum Dex {
    Raydium,
    Orca,
    Meteora,
}

#[account]
pub struct RouterConfig {
    pub owner: Pubkey,
    pub min_profit_lamports: u64,
    pub total_profit: u64,
    pub total_trades: u64,
}

#[error_code]
pub enum ArbError {
    #[msg("Insufficient profit - reverting")]
    InsufficientProfit,
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid swap configuration")]
    InvalidSwap,
}

#[event]
pub struct ArbitrageExecuted {
    pub initial_balance: u64,
    pub final_balance: u64,
    pub profit: u64,
    pub timestamp: i64,
}
```

### 3. CPI to DEX Programs

```rust
// programs/arb-router/src/cpi/raydium.rs

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::Instruction;

pub fn execute_raydium_swap<'info>(
    ctx: &Context<'_, '_, '_, 'info, ExecuteArbitrage<'info>>,
    swap: &SwapInstruction,
) -> Result<()> {
    // Build Raydium swap instruction
    let ix = build_raydium_swap_ix(
        swap.pool_id,
        ctx.accounts.user.key(),
        swap.amount_in,
        swap.min_amount_out,
        swap.a_to_b,
        ctx.remaining_accounts,
    )?;

    // Execute via CPI
    anchor_lang::solana_program::program::invoke(
        &ix,
        &ctx.remaining_accounts.iter().map(|a| a.to_account_info()).collect::<Vec<_>>(),
    )?;

    Ok(())
}

fn build_raydium_swap_ix(
    pool_id: Pubkey,
    user: Pubkey,
    amount_in: u64,
    min_amount_out: u64,
    a_to_b: bool,
    accounts: &[AccountInfo],
) -> Result<Instruction> {
    // Raydium CPMM swap instruction layout
    // This varies by pool type (AMM, CPMM, CLMM)

    // For CPMM:
    let discriminator = [0x8f, 0x4e, 0x0d, 0x93, 0x71, 0xce, 0xc4, 0x2a]; // swap_base_input

    let mut data = discriminator.to_vec();
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_amount_out.to_le_bytes());

    Ok(Instruction {
        program_id: raydium_cpmm::ID,
        accounts: build_raydium_account_metas(accounts, a_to_b),
        data,
    })
}
```

### 4. Off-chain Integration

```typescript
// src/execution/arbRouter.ts

import { Program, AnchorProvider } from '@coral-xyz/anchor';
import { PublicKey, Transaction } from '@solana/web3.js';
import { ArbRouter, IDL } from '../idl/arb_router';

export async function executeViaRouter(args: {
    route: Route;
    hopAdapters: DexAdapter[];
    hopPools: PoolInfo[];
    amountIn: BN;
    minProfit: BN;
    connection: Connection;
    payer: Keypair;
}): Promise<string> {
    const { route, amountIn, minProfit, connection, payer } = args;

    const provider = new AnchorProvider(connection, wallet, {});
    const program = new Program<ArbRouter>(IDL, ARB_ROUTER_PROGRAM_ID, provider);

    // Build swap instructions data
    const swapData = route.hops.map((hop, i) => ({
        dex: getDexEnum(hop.dex),
        poolId: new PublicKey(hop.poolId),
        amountIn: i === 0 ? amountIn : new BN(0), // Only first hop has explicit amount
        minAmountOut: new BN(1), // Router checks final profit, not intermediate
        aToB: hop.inputMint < hop.outputMint, // Determine direction
    }));

    // Collect all accounts needed for CPIs
    const remainingAccounts = collectSwapAccounts(route, args.hopPools);

    // Build and send transaction
    const tx = await program.methods
        .executeArbitrage(swapData, minProfit)
        .accounts({
            config: configPda,
            owner: payer.publicKey,
            baseTokenAccount: baseAta,
            tokenProgram: TOKEN_PROGRAM_ID,
        })
        .remainingAccounts(remainingAccounts)
        .transaction();

    const signature = await sendAndConfirmTransaction(connection, tx, [payer]);

    return signature;
}
```

---

## Files to Create

```
programs/arb-router/
├── Cargo.toml
├── Xargo.toml
└── src/
    ├── lib.rs              # Main program
    ├── state.rs            # Account structures
    ├── instructions/
    │   ├── mod.rs
    │   ├── initialize.rs
    │   ├── execute.rs
    │   └── withdraw.rs
    └── cpi/
        ├── mod.rs
        ├── raydium.rs
        ├── orca.rs
        └── meteora.rs

src/execution/
├── arbRouter.ts            # Off-chain client for the program
└── arbRouterIdl.ts         # Generated IDL types
```

## Files to Modify

1. `src/execution/executor.ts` - Option to use router program
2. `Anchor.toml` - Add program configuration

---

## ENV Variables

```bash
# On-chain router program
ARB_ROUTER_ENABLED=true
ARB_ROUTER_PROGRAM_ID=ArbRouter111111111111111111111111111111111
ARB_ROUTER_CONFIG_PDA=<derived>

# Minimum profit to accept (in lamports)
ARB_ROUTER_MIN_PROFIT=10000
```

---

## Deployment Steps

1. Build program: `anchor build`
2. Deploy to devnet: `anchor deploy --provider.cluster devnet`
3. Initialize config: `ts-node scripts/init-router.ts`
4. Test on devnet with small amounts
5. Deploy to mainnet after testing

---

## Acceptance Criteria

1. [ ] Program compiles and deploys successfully
2. [ ] Initialize instruction creates config PDA
3. [ ] Execute instruction performs swaps via CPI
4. [ ] Transaction reverts if final_balance < initial_balance + min_profit
5. [ ] Withdraw instruction works for owner only
6. [ ] Off-chain client integrates with executor
7. [ ] No gas lost on unprofitable attempts (simulation catches)

---

## Testing

1. **Unit tests**: Test each instruction in isolation
2. **Integration tests**: Test full arbitrage flow on devnet
3. **Profit check**: Verify revert on unprofitable swap
4. **Gas efficiency**: Measure CU usage vs direct swaps

---

## Risks

- **CPI complexity**: Each DEX has different instruction format
- **Account ordering**: Must match exactly what DEX expects
- **Mitigation**: Test extensively on devnet, start with one DEX (Raydium)

- **Upgrade risk**: Program is immutable once deployed
- **Mitigation**: Use upgradeable program pattern (proxy)

---

## Notes

- This is the **most impactful** optimization for profitability
- Eliminates all "negative profit" scenarios
- Used by all serious MEV bots on Solana
- Consider security audit before mainnet deployment with significant funds
