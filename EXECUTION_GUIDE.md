# Arbitrage Execution System Guide

This guide explains how to use the atomic arbitrage execution system with the on-chain router and Helius submission path.

## 🏗️ System Architecture

The execution system consists of:

1. **Rust Smart Contract** (`programs/arb_router/src/lib.rs`)
   - Executes multi-hop routes via CPI
   - Enforces minimum profit on-chain
   - Reverts the entire transaction if profit check fails

2. **Centralized Swap Builders** (`src/execution/dexBuilders.ts`)
   - `buildRaydiumSwap()` - Raydium CLMM & Standard pools
   - `buildOrcaSwap()` - Orca Whirlpools
   - `buildMeteoraSwap()` - Meteora DLMM
   - `buildPhoenixSwap()` - Phoenix markets
   - `buildOpenbookSwap()` - Openbook markets
   - **CRITICAL**: Fetches fresh quotes at execution time for accurate pricing

3. **Executor Module** (`src/execution/`)
   - `executor.ts` - Main atomic arbitrage executor
   - `dexBuilders.ts` - Centralized swap instruction builders
   - `arbRouter.ts` - Router instruction encoding
   - `routerBuilder.ts` - Router hop construction
   - `tokenAccounts.ts` - ATA management
   - `alt.ts` - Address lookup table handling

4. **Scanner Integration** (`src/scanner/scanner.ts`)
   - Detects profitable routes using simulation
   - Filters stale opportunities
   - Executes atomically when profit found

5. **Submission**
   - **Helius Sender** (default): `src/execution/heliusSender.ts`
   - **Helius Rebates** (optional): `src/execution/heliusRebate.ts`
   - **RPC broadcast fallback** for redundancy
   - **Jito bundles** (legacy, disabled by default)

## 🎯 Fresh Quote Execution (Critical for Accuracy)

**Critical Flow**: The executor fetches **fresh quotes** at execution time instead of reusing scanner predictions:

1. Scanner finds profitable opportunity using simulations
2. Scanner filters out stale opportunities (`SCAN_MAX_TIME_MS`)
3. Executor builds swap1 with **fresh quote** from current account cache (stream-fed)
4. Executor builds swap2 with **fresh quote** using actual swap1 output
5. Executor enforces profit threshold on-chain via `arb_router`
6. Sender submission only happens after final checks

**Why fresh quotes instead of pre-calculated results**:
- **Price movement**: Prices can change between scan and execution
- **Accurate amounts**: swap1 actual output may differ from scanner prediction
- **No leftover tokens**: swap2 uses exact swap1 output, not stale estimates
- **Profit validation**: Fresh quotes allow accurate profit check before paying fees

**Trade-off**: Requires hot account streaming + prefetch; avoids per-route RPC while keeping quotes fresh.

Notes:
- For RPC-free execution, set `ACCOUNT_CACHE_STRICT=true` and `CONTEXT_ALLOW_RPC=false`.
- Prefetch uses scan RPC to fill missing accounts for hot pools only.

## 🚀 Quick Start

### Step 1: Install Dependencies

```bash
npm install
```

### Step 2: Deploy Smart Contract (Production Only)

For real execution on mainnet, deploy the router program (run from repo root):

```bash
anchor build --arch sbf
anchor deploy --provider.cluster mainnet
```

Keep the program ID in sync across:
- `Anchor.toml`
- `programs/arb_router/src/lib.rs`
- `src/execution/arbRouter.ts`
- `src/execution/routerBuilder.ts`
- `src/execution/alt.ts` (ALT prepopulation)

Rebuild before running.

### Step 3: Configure Environment

Copy `.env-local` to `.env` and configure:

```bash
cp .env-local .env
```

#### Execution Settings

| Variable | Description | Default | Notes |
|----------|-------------|---------|-------|
| `EXECUTE_ARBS` | Enable transaction execution | `true` | Set `false` to scan only |
| `MAX_SLIPPAGE_BPS` | Slippage tolerance (basis points) | `50` | 0.5% |
| `MIN_PROFIT_LAMPORTS` | Desired profit (lamports) | `50000` | Total threshold adds base fee + tip + priority fee + buffer |
| `COMPUTE_UNIT_LIMIT` | Max compute units | `1400000` | Used as ceiling for dynamic CU |
| `EXECUTION_DYNAMIC_COMPUTE_UNITS` | Simulate to get CU usage | `true` | Uses `simulateTransaction` |
| `EXECUTION_DYNAMIC_PRIORITY_FEE` | Dynamic priority fee | `true` | Uses Helius Priority Fee API |
| `PRIORITY_FEE_MICROLAMPORTS` | Priority fee fallback | `100000` | Fallback if API fails |
| `SKIP_PREFLIGHT` | Skip preflight | `true` | Required for Sender |
| `EXECUTION_ACCOUNT_MODE` | Account mode | `require` | Enforced for safety |
| `ALT_ENABLED` | Use ALTs | `true` | Recommended for 2+ hops |
| `ALT_AUTO_CREATE` | Auto-create ALTs | `true` | Required if ALTs missing |
| `ALT_AUTO_EXTEND` | Auto-extend ALTs | `false` | Optional; keep off for speed |
| `CIRCUIT_BREAKER_MIN_SOL` | Stop below SOL balance | `0.05` | |
| `CIRCUIT_BREAKER_MAX_FAILURES` | Stop after failed executions | `5` | |
| `GUARD_ENABLED` | Enable on-chain pool state guards | `true` | Required for DLMM/Whirlpool/CLMM guards |
| `DLMM_GUARD_ENABLED` | Enable DLMM activeBin guard | `true` | |
| `DLMM_MAX_BIN_DEVIATION` | Active bin tolerance | `5` | |
| `WHIRLPOOL_GUARD_ENABLED` | Enable Whirlpool sqrtPrice guard | `true` | |
| `WHIRLPOOL_MAX_DEVIATION_BPS` | Whirlpool sqrtPrice tolerance | `50` | 0.5% |
| `RAYDIUM_CLMM_GUARD_ENABLED` | Enable Raydium CLMM sqrtPrice guard | `true` | |
| `RAYDIUM_CLMM_MAX_DEVIATION_BPS` | Raydium CLMM sqrtPrice tolerance | `50` | 0.5% |

#### Helius Sender (recommended)

| Variable | Description | Default |
|----------|-------------|---------|
| `HELIUS_SENDER_ENABLED` | Use Helius Sender | `true` |
| `HELIUS_SENDER_URL` | Sender endpoint | `http://fra-sender.helius-rpc.com/fast` |
| `HELIUS_SENDER_MIN_TIP_LAMPORTS` | Tip floor | `200000` |

#### Helius Rebates (optional)

| Variable | Description | Default |
|----------|-------------|---------|
| `HELIUS_REBATE_ENABLED` | Enable rebate submits | `false` |
| `HELIUS_REBATE_ADDRESS` | Rebate recipient | auto (wallet pubkey) |
| `HELIUS_REBATE_RPC_URL` | Helius RPC with API key | required |

#### Legacy Jito (optional)

Jito bundle submission exists but is disabled by default.
If you re-enable it, set `JITO_ENABLED=true` and configure `JITO_*` values. See `JITO_INTEGRATION.md`.

### Step 4: Test in Scan-Only Mode

```bash
# Set in .env:
EXECUTE_ARBS=false

# Run the bot
npm run dev
```

### Step 5: Enable Live Execution (Use With Caution!)

```bash
# In .env (already true by default):
EXECUTE_ARBS=true

# Run in production
npm run prod
```

## 📋 Execution Flow

When a profitable route is detected:

```
1. Scanner finds profit > threshold
   ↓
2. Send Telegram alert
   ↓
3. IF execution enabled:
   ├─ Read starting balance on-chain
   ├─ Re-simulate swaps (fresh data)
   ├─ Calculate minAmountOut with slippage
   ├─ Require existing ATAs (pre-created at startup)
   ├─ Build transaction:
   │  ├─ Compute budget instructions (FIRST)
   │  ├─ Deposit to router vault
   │  ├─ execute_route (2 hops)
   │  ├─ Withdraw back to owner
   │  └─ Optional Sender tip transfer
   ├─ Sign and send transaction
   └─ Send Telegram result (success/failure)
```

## 🛡️ Safety Features

### 1. **Atomic Router Profit Guard**
- Smart contract checks final balance
- Entire transaction reverts if profit < threshold
- No partial executions

### 2. **On-chain Pool State Guards**
- DLMM guard checks `activeBin` against expected bin range
- Whirlpool guard checks `sqrtPrice` deviation in BPS
- Raydium CLMM guard checks `sqrtPriceX64` deviation in BPS
- Protects against price movement between quote and execution

### 3. **Per-Swap Slippage Protection**
- Each swap has `minAmountOut` parameter
- Protects against excessive slippage
- Double protection (swap-level + guard-level)

### 4. **ATA Pre-creation**
- Creates missing ATAs at startup and per scan cycle
- Execution requires existing ATAs and fails fast if missing

### 5. **Fresh Quote Execution**
- Executor fetches fresh quotes instead of reusing stale scanner predictions
- swap1 gets current market price, swap2 uses actual swap1 output
- Profit revalidated before submission

### 5. **Stale Opportunity Filter**
- Opportunities taking too long to find are skipped
- Prevents executing on prices that likely already moved

### 6. **Compute Budget Management**
- Uses dynamic CU simulation to avoid overpaying
- Priority fee uses Helius Priority Fee API

### 7. **ALT Guardrails**
- ALTs are prepopulated at startup
- If `ALT_AUTO_EXTEND=false`, missing addresses are inlined (larger tx)

## 💰 Fee Calculations

The executor accounts for all fees:

| Fee Type | Amount | Notes |
|----------|--------|-------|
| Base transaction fee | ~5,000 lamports | Estimated via `getFeeForMessage` |
| Priority fee | Variable | Compute units × price |
| Sender tip | ≥ 200,000 lamports | Required by Helius Sender |
| ATA creation | 2,039,280 lamports | Startup only; execution requires existing ATAs |
| LP swap fees | ~0.25-1% | Depends on DEX/pool |

**Net profit formula (conceptual)**:
```
netProfit = amountOut - amountIn - txFee - tip - buffer
```

Execution only proceeds if desired profit is met after fees.

## 📊 Transaction Structure

Example transaction (order may include additional compute budget instructions):

```
1. ComputeBudgetProgram.setComputeUnitLimit(...)
2. ComputeBudgetProgram.setComputeUnitPrice(...)
3. Router.deposit(amountIn)
4. Router.execute_route(minProfit, hops)
5. Router.withdraw(all)
6. SystemProgram.transfer(SenderTipAccount, minTip)
```

## 🛑 Router Pause & Migration

- `Router.set_paused(true|false)` toggles execution (deposit + execute blocked; withdraw still allowed).
- `TradeExecuted` events are emitted after successful routes for monitoring.
- **Migration for existing configs**: if a config PDA was created before the pause flag existed, it must be resized once.
  - Startup will auto-migrate via `ensureRouterConfig` when it detects the smaller account size.
  - Manual fallback: send `Router.migrate_config` (owner signer) to expand the account size.

## ⚠️ Important Warnings

1. **Use a dedicated wallet** with limited funds.
2. **Never commit `.env`** with real private keys.
3. **Test thoroughly** in scan-only mode first (`EXECUTE_ARBS=false`).
