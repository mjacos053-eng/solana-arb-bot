use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::{invoke, invoke_signed};
use anchor_lang::solana_program::program_pack::Pack;
use anchor_lang::solana_program::system_instruction;
use anchor_lang::solana_program::sysvar::rent::Rent;
use anchor_lang::solana_program::sysvar::Sysvar;
use anchor_spl::token::{self, Mint, Token, TokenAccount, Transfer};
use std::io::Cursor;
use std::str::FromStr;

declare_id!("8Vyogk2Gq8nidQrhDJ7h9atZ3Ki9rhuGT8U3zVoU4EvZ");

const DEX_RAYDIUM_AMM_V4: &str = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const DEX_RAYDIUM_AMM_V5: &str = "5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h";
const DEX_RAYDIUM_CLMM: &str = "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK";
const DEX_RAYDIUM_CPMM: &str = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const DEX_ORCA_WHIRLPOOL: &str = "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc";
const DEX_METEORA_DLMM: &str = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
const TOKEN_2022_PROGRAM_ID: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const RAYDIUM_CPMM_SWAP_IN_DISCRIMINATOR: [u8; 8] = [143, 190, 90, 218, 196, 30, 51, 222];
const RAYDIUM_CLMM_SWAP_DISCRIMINATOR: [u8; 8] = [43, 4, 237, 11, 26, 201, 30, 98];
const ORCA_SWAP_DISCRIMINATOR: [u8; 8] = [248, 198, 158, 145, 225, 117, 135, 200];
const ORCA_SWAP_V2_DISCRIMINATOR: [u8; 8] = [114, 113, 45, 226, 179, 239, 106, 225];
const METEORA_SWAP2_DISCRIMINATOR: [u8; 8] = [65, 75, 63, 76, 235, 91, 91, 136];
// Meteora lbPair layout: activeId offset = 68 bytes from account start (IDL), plus 8 discriminator bytes.
const METEORA_ACTIVE_ID_OFFSET: usize = 76;
// Whirlpool layout: sqrtPrice offset = 8 discriminator + 24 bytes.
const WHIRLPOOL_SQRT_PRICE_OFFSET: usize = 32;
// Raydium CLMM PoolState layout: sqrtPriceX64 offset.
const RAYDIUM_CLMM_SQRT_PRICE_OFFSET: usize = 253;

#[program]
pub mod arb_router {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, base_mint: Pubkey, min_profit_lamports: u64) -> Result<()> {
        let config = &mut ctx.accounts.config;
        config.owner = ctx.accounts.owner.key();
        config.base_mint = base_mint;
        config.bump = ctx.bumps.config;
        config.is_paused = false;
        config.min_profit_lamports = min_profit_lamports;
        config.total_profit = 0;
        config.total_trades = 0;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, RouterError::InvalidAmount);
        require_keys_eq!(ctx.accounts.config.owner, ctx.accounts.owner.key(), RouterError::Unauthorized);
        require!(!ctx.accounts.config.is_paused, RouterError::Paused);
        require_keys_eq!(ctx.accounts.owner_base_ata.mint, ctx.accounts.config.base_mint, RouterError::InvalidMint);
        require_keys_eq!(ctx.accounts.vault_base_ata.mint, ctx.accounts.config.base_mint, RouterError::InvalidMint);
        require_keys_eq!(ctx.accounts.vault_base_ata.owner, ctx.accounts.config.key(), RouterError::InvalidOwner);

        let cpi_accounts = Transfer {
            from: ctx.accounts.owner_base_ata.to_account_info(),
            to: ctx.accounts.vault_base_ata.to_account_info(),
            authority: ctx.accounts.owner.to_account_info(),
        };
        token::transfer(CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts), amount)?;
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        require_keys_eq!(ctx.accounts.config.owner, ctx.accounts.owner.key(), RouterError::Unauthorized);
        require_keys_eq!(ctx.accounts.owner_base_ata.mint, ctx.accounts.config.base_mint, RouterError::InvalidMint);
        require_keys_eq!(ctx.accounts.vault_base_ata.mint, ctx.accounts.config.base_mint, RouterError::InvalidMint);
        require_keys_eq!(ctx.accounts.vault_base_ata.owner, ctx.accounts.config.key(), RouterError::InvalidOwner);

        let amount = if amount == 0 {
            ctx.accounts.vault_base_ata.amount
        } else {
            amount
        };
        require!(amount > 0, RouterError::InvalidAmount);

        let bump_seed = [ctx.accounts.config.bump];
        let seeds = &[b"config", ctx.accounts.config.owner.as_ref(), &bump_seed];
        let cpi_accounts = Transfer {
            from: ctx.accounts.vault_base_ata.to_account_info(),
            to: ctx.accounts.owner_base_ata.to_account_info(),
            authority: ctx.accounts.config.to_account_info(),
        };
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                &[seeds],
            ),
            amount,
        )?;
        Ok(())
    }

    pub fn execute_route(ctx: Context<ExecuteRoute>, min_profit: u64, hops: Vec<Hop>) -> Result<()> {
        require_keys_eq!(ctx.accounts.config.owner, ctx.accounts.owner.key(), RouterError::Unauthorized);
        require!(!ctx.accounts.config.is_paused, RouterError::Paused);
        require!((2..=3).contains(&hops.len()), RouterError::InvalidHopCount);
        require_keys_eq!(ctx.accounts.base_ata.mint, ctx.accounts.config.base_mint, RouterError::InvalidMint);
        require_keys_eq!(ctx.accounts.base_ata.owner, ctx.accounts.config.key(), RouterError::InvalidOwner);

        let start_balance = ctx.accounts.base_ata.amount;
        let effective_min_profit = min_profit.max(ctx.accounts.config.min_profit_lamports);
        let bump_seed = [ctx.accounts.config.bump];
        let seeds = &[b"config", ctx.accounts.config.owner.as_ref(), &bump_seed];
        let mut cursor = 0usize;
        let remaining = &ctx.remaining_accounts;

        for hop in hops.iter() {
            let count = hop.account_count as usize;
            require!(count > 0, RouterError::InvalidAccountCount);
            require!(cursor + count <= remaining.len(), RouterError::RemainingAccountsMismatch);

            let hop_accounts = &remaining[cursor..cursor + count];
            cursor += count;

            let min_accounts = minimum_accounts(hop)?;
            require!(count >= min_accounts, RouterError::InvalidAccountCount);

            let input_index = hop.input_account_index as usize;
            require!(input_index < hop_accounts.len(), RouterError::InvalidAccountIndex);

            let amount_in = if hop.amount_in == 0 {
                let amount = read_token_amount(&hop_accounts[input_index])?;
                require!(amount > 0, RouterError::InvalidAmount);
                amount
            } else {
                hop.amount_in
            };

            let data = build_swap_data(hop, amount_in)?;
            let program_id = dex_program_id(hop)?;
            let metas = build_metas(hop_accounts, ctx.accounts.config.key());
            let ix = Instruction {
                program_id,
                accounts: metas,
                data,
            };

            invoke_signed(&ix, hop_accounts, &[seeds])?;
        }

        require!(cursor == remaining.len(), RouterError::RemainingAccountsMismatch);
        ctx.accounts.base_ata.reload()?;

        let end_balance = ctx.accounts.base_ata.amount;
        let min_end = start_balance
            .checked_add(effective_min_profit)
            .ok_or(RouterError::MathOverflow)?;
        require!(end_balance >= min_end, RouterError::NotProfitable);
        let profit = end_balance
            .checked_sub(start_balance)
            .ok_or(RouterError::MathOverflow)?;
        let config = &mut ctx.accounts.config;
        config.total_profit = config
            .total_profit
            .checked_add(profit)
            .ok_or(RouterError::MathOverflow)?;
        config.total_trades = config
            .total_trades
            .checked_add(1)
            .ok_or(RouterError::MathOverflow)?;
        emit!(TradeExecuted {
            owner: ctx.accounts.owner.key(),
            amount_in: start_balance,
            amount_out: end_balance,
            profit,
            timestamp: Clock::get()?.unix_timestamp,
        });
        Ok(())
    }

    pub fn assert_dlmm_state(
        ctx: Context<AssertDlmmState>,
        expected_active_bin: i32,
        max_bin_deviation: u16,
    ) -> Result<()> {
        let expected_owner = Pubkey::from_str(DEX_METEORA_DLMM).map_err(|_| RouterError::InvalidProgram)?;
        require_keys_eq!(*ctx.accounts.lb_pair.owner, expected_owner, RouterError::InvalidProgram);
        let data = ctx
            .accounts
            .lb_pair
            .try_borrow_data()
            .map_err(|_| RouterError::PoolStateChanged)?;
        require!(
            data.len() >= METEORA_ACTIVE_ID_OFFSET + 4,
            RouterError::PoolStateChanged
        );
        let active_bytes: [u8; 4] = data[METEORA_ACTIVE_ID_OFFSET..METEORA_ACTIVE_ID_OFFSET + 4]
            .try_into()
            .map_err(|_| RouterError::PoolStateChanged)?;
        let current_active_bin = i32::from_le_bytes(active_bytes);
        let deviation = (current_active_bin as i64 - expected_active_bin as i64).abs();
        require!(
            deviation <= max_bin_deviation as i64,
            RouterError::ActiveBinOutOfBounds
        );
        Ok(())
    }

    pub fn assert_whirlpool_state(
        ctx: Context<AssertWhirlpoolState>,
        expected_sqrt_price: u128,
        max_deviation_bps: u16,
    ) -> Result<()> {
        let expected_owner = Pubkey::from_str(DEX_ORCA_WHIRLPOOL).map_err(|_| RouterError::InvalidProgram)?;
        require_keys_eq!(*ctx.accounts.whirlpool.owner, expected_owner, RouterError::InvalidProgram);
        let data = ctx
            .accounts
            .whirlpool
            .try_borrow_data()
            .map_err(|_| RouterError::PoolStateChanged)?;
        require!(
            data.len() >= WHIRLPOOL_SQRT_PRICE_OFFSET + 16,
            RouterError::PoolStateChanged
        );
        let current_sqrt_price = read_u128_at(&data, WHIRLPOOL_SQRT_PRICE_OFFSET)?;
        validate_price_deviation(current_sqrt_price, expected_sqrt_price, max_deviation_bps)?;
        Ok(())
    }

    pub fn assert_raydium_clmm_state(
        ctx: Context<AssertRaydiumClmmState>,
        expected_sqrt_price: u128,
        max_deviation_bps: u16,
    ) -> Result<()> {
        let expected_owner = Pubkey::from_str(DEX_RAYDIUM_CLMM).map_err(|_| RouterError::InvalidProgram)?;
        require_keys_eq!(*ctx.accounts.pool_state.owner, expected_owner, RouterError::InvalidProgram);
        let data = ctx
            .accounts
            .pool_state
            .try_borrow_data()
            .map_err(|_| RouterError::PoolStateChanged)?;
        require!(
            data.len() >= RAYDIUM_CLMM_SQRT_PRICE_OFFSET + 16,
            RouterError::PoolStateChanged
        );
        let current_sqrt_price = read_u128_at(&data, RAYDIUM_CLMM_SQRT_PRICE_OFFSET)?;
        validate_price_deviation(current_sqrt_price, expected_sqrt_price, max_deviation_bps)?;
        Ok(())
    }

    pub fn set_paused(ctx: Context<SetPaused>, is_paused: bool) -> Result<()> {
        require_keys_eq!(ctx.accounts.config.owner, ctx.accounts.owner.key(), RouterError::Unauthorized);
        ctx.accounts.config.is_paused = is_paused;
        Ok(())
    }

    pub fn migrate_config(ctx: Context<MigrateConfig>) -> Result<()> {
        require_keys_eq!(*ctx.accounts.config.owner, crate::ID, RouterError::InvalidOwner);
        let data = ctx
            .accounts
            .config
            .try_borrow_data()
            .map_err(|_| RouterError::InvalidConfig)?;
        let header_len_v1 = 8 + RouterConfigV1::SIZE;
        let header_len_v2 = 8 + RouterConfigV2::SIZE;
        require!(data.len() >= header_len_v1, RouterError::InvalidConfig);
        require!(data.len() < 8 + RouterConfig::SIZE, RouterError::InvalidConfig);
        let (owner, base_mint, bump, is_paused) = if data.len() >= header_len_v2 {
            let config_v2 =
                RouterConfigV2::try_from_slice(&data[8..header_len_v2]).map_err(|_| RouterError::InvalidConfig)?;
            (config_v2.owner, config_v2.base_mint, config_v2.bump, config_v2.is_paused)
        } else {
            let config_v1 =
                RouterConfigV1::try_from_slice(&data[8..header_len_v1]).map_err(|_| RouterError::InvalidConfig)?;
            (config_v1.owner, config_v1.base_mint, config_v1.bump, false)
        };
        require_keys_eq!(owner, ctx.accounts.owner.key(), RouterError::Unauthorized);
        drop(data);

        let new_len = 8 + RouterConfig::SIZE;
        let current_len = ctx.accounts.config.data_len();
        if current_len < new_len {
            let rent = Rent::get()?;
            let required_lamports = rent.minimum_balance(new_len);
            let current_lamports = ctx.accounts.config.lamports();
            if required_lamports > current_lamports {
                let diff = required_lamports - current_lamports;
                let transfer_ix = system_instruction::transfer(
                    &ctx.accounts.owner.key(),
                    ctx.accounts.config.key,
                    diff,
                );
                invoke(
                    &transfer_ix,
                    &[
                        ctx.accounts.owner.to_account_info(),
                        ctx.accounts.config.clone(),
                        ctx.accounts.system_program.to_account_info(),
                    ],
                )?;
            }
            ctx.accounts.config.realloc(new_len, true)?;
        }

        let mut data = ctx
            .accounts
            .config
            .try_borrow_mut_data()
            .map_err(|_| RouterError::InvalidConfig)?;
        let mut cursor = Cursor::new(&mut data[8..]);
        let new_config = RouterConfig {
            owner,
            base_mint,
            bump,
            is_paused,
            min_profit_lamports: 0,
            total_profit: 0,
            total_trades: 0,
        };
        new_config
            .try_serialize(&mut cursor)
            .map_err(|_| RouterError::InvalidConfig)?;
        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    pub base_mint: Account<'info, Mint>,
    #[account(
        init,
        payer = owner,
        space = 8 + RouterConfig::SIZE,
        seeds = [b"config", owner.key().as_ref()],
        bump
    )]
    pub config: Account<'info, RouterConfig>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"config", owner.key().as_ref()],
        bump = config.bump
    )]
    pub config: Account<'info, RouterConfig>,
    #[account(mut)]
    pub owner_base_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub vault_base_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"config", owner.key().as_ref()],
        bump = config.bump
    )]
    pub config: Account<'info, RouterConfig>,
    #[account(mut)]
    pub owner_base_ata: Account<'info, TokenAccount>,
    #[account(mut)]
    pub vault_base_ata: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExecuteRoute<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"config", owner.key().as_ref()],
        bump = config.bump
    )]
    pub config: Account<'info, RouterConfig>,
    #[account(mut)]
    pub base_ata: Account<'info, TokenAccount>,
}

#[derive(Accounts)]
pub struct AssertDlmmState<'info> {
    /// CHECK: Read-only access to lbPair account
    pub lb_pair: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct AssertWhirlpoolState<'info> {
    /// CHECK: Read-only access to Whirlpool account
    pub whirlpool: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct AssertRaydiumClmmState<'info> {
    /// CHECK: Read-only access to Raydium CLMM PoolState account
    pub pool_state: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct SetPaused<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(
        mut,
        seeds = [b"config", owner.key().as_ref()],
        bump = config.bump
    )]
    pub config: Account<'info, RouterConfig>,
}

#[derive(Accounts)]
pub struct MigrateConfig<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    /// CHECK: PDA config account, validated by seeds and owner in handler
    #[account(
        mut,
        seeds = [b"config", owner.key().as_ref()],
        bump
    )]
    pub config: AccountInfo<'info>,
    pub system_program: Program<'info, System>,
}

#[account]
pub struct RouterConfig {
    pub owner: Pubkey,
    pub base_mint: Pubkey,
    pub bump: u8,
    pub is_paused: bool,
    pub min_profit_lamports: u64,
    pub total_profit: u64,
    pub total_trades: u64,
}

impl RouterConfig {
    pub const SIZE: usize = 32 + 32 + 1 + 1 + 8 + 8 + 8;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct RouterConfigV1 {
    pub owner: Pubkey,
    pub base_mint: Pubkey,
    pub bump: u8,
}

impl RouterConfigV1 {
    pub const SIZE: usize = 32 + 32 + 1;
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct RouterConfigV2 {
    pub owner: Pubkey,
    pub base_mint: Pubkey,
    pub bump: u8,
    pub is_paused: bool,
}

impl RouterConfigV2 {
    pub const SIZE: usize = 32 + 32 + 1 + 1;
}

#[event]
pub struct TradeExecuted {
    pub owner: Pubkey,
    pub amount_in: u64,
    pub amount_out: u64,
    pub profit: u64,
    pub timestamp: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq)]
pub enum DexType {
    RaydiumAmm,
    RaydiumClmm,
    RaydiumCpmm,
    OrcaWhirlpool,
    MeteoraDlmm,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub enum MeteoraAccountsType {
    TransferHookX,
    TransferHookY,
    TransferHookReward,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MeteoraRemainingAccountsSlice {
    pub accounts_type: MeteoraAccountsType,
    pub length: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct Hop {
    pub dex: DexType,
    pub amount_in: u64,
    pub min_out: u64,
    pub sqrt_price_limit: u128,
    pub a_to_b: bool,
    pub amm_version: u8,
    pub orca_is_v2: bool,
    pub meteora_has_bitmap: bool,
    pub meteora_has_host_fee: bool,
    pub meteora_slices: Vec<MeteoraRemainingAccountsSlice>,
    pub account_count: u8,
    pub input_account_index: u8,
}

fn dex_program_id(hop: &Hop) -> Result<Pubkey> {
    match hop.dex {
        DexType::RaydiumAmm => {
            if hop.amm_version == 5 {
                Ok(Pubkey::from_str(DEX_RAYDIUM_AMM_V5).map_err(|_| RouterError::InvalidProgram)?)
            } else {
                Ok(Pubkey::from_str(DEX_RAYDIUM_AMM_V4).map_err(|_| RouterError::InvalidProgram)?)
            }
        }
        DexType::RaydiumClmm => Ok(Pubkey::from_str(DEX_RAYDIUM_CLMM).map_err(|_| RouterError::InvalidProgram)?),
        DexType::RaydiumCpmm => Ok(Pubkey::from_str(DEX_RAYDIUM_CPMM).map_err(|_| RouterError::InvalidProgram)?),
        DexType::OrcaWhirlpool => Ok(Pubkey::from_str(DEX_ORCA_WHIRLPOOL).map_err(|_| RouterError::InvalidProgram)?),
        DexType::MeteoraDlmm => Ok(Pubkey::from_str(DEX_METEORA_DLMM).map_err(|_| RouterError::InvalidProgram)?),
    }
}

fn minimum_accounts(hop: &Hop) -> Result<usize> {
    // +1 for program ID at index 0 (used for CPI but skipped in metas)
    Ok(match hop.dex {
        DexType::RaydiumAmm => 19,    // 18 + 1 program ID
        DexType::RaydiumCpmm => 14,   // 13 + 1 program ID
        DexType::RaydiumClmm => 14,   // 13 + 1 program ID
        DexType::OrcaWhirlpool => 12, // 11 + 1 program ID
        DexType::MeteoraDlmm => {
            17usize // 16 base accounts + 1 program ID
        }
    })
}

fn read_token_amount(account_info: &AccountInfo) -> Result<u64> {
    let data = account_info.try_borrow_data().map_err(|_| RouterError::InvalidTokenAccount)?;
    if account_info.owner == &anchor_spl::token::spl_token::id() {
        let account = anchor_spl::token::spl_token::state::Account::unpack(&data)
            .map_err(|_| RouterError::InvalidTokenAccount)?;
        Ok(account.amount)
    } else if account_info.owner == &token_2022_program_id()? {
        if data.len() < 72 {
            return Err(RouterError::InvalidTokenAccount.into());
        }
        let amount_bytes: [u8; 8] = data[64..72].try_into().map_err(|_| RouterError::InvalidTokenAccount)?;
        Ok(u64::from_le_bytes(amount_bytes))
    } else {
        Err(RouterError::InvalidTokenAccount.into())
    }
}

fn token_2022_program_id() -> Result<Pubkey> {
    Pubkey::from_str(TOKEN_2022_PROGRAM_ID).map_err(|_| RouterError::InvalidProgram.into())
}

fn read_u128_at(data: &[u8], offset: usize) -> Result<u128> {
    let slice = data
        .get(offset..offset + 16)
        .ok_or(RouterError::PoolStateChanged)?;
    let bytes: [u8; 16] = slice
        .try_into()
        .map_err(|_| RouterError::PoolStateChanged)?;
    Ok(u128::from_le_bytes(bytes))
}

fn validate_price_deviation(current: u128, expected: u128, max_deviation_bps: u16) -> Result<()> {
    require!(expected > 0, RouterError::InvalidAmount);
    let diff = if current > expected {
        current - expected
    } else {
        expected - current
    };
    let deviation_bps = diff
        .checked_mul(10000)
        .and_then(|value| value.checked_div(expected))
        .unwrap_or(u128::MAX);
    require!(
        deviation_bps <= max_deviation_bps as u128,
        RouterError::PriceMovedTooMuch
    );
    Ok(())
}

fn build_swap_data(hop: &Hop, amount_in: u64) -> Result<Vec<u8>> {
    match hop.dex {
        DexType::RaydiumAmm => build_raydium_amm_data(amount_in, hop.min_out),
        DexType::RaydiumCpmm => build_raydium_cpmm_data(amount_in, hop.min_out),
        DexType::RaydiumClmm => build_raydium_clmm_data(amount_in, hop.min_out, hop.sqrt_price_limit),
        DexType::OrcaWhirlpool => build_orca_data(
            amount_in,
            hop.min_out,
            hop.sqrt_price_limit,
            hop.a_to_b,
            hop.orca_is_v2,
        ),
        DexType::MeteoraDlmm => build_meteora_data(amount_in, hop.min_out, &hop.meteora_slices),
    }
}

fn build_raydium_amm_data(amount_in: u64, min_out: u64) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(1 + 8 + 8);
    data.push(9);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    Ok(data)
}

fn build_raydium_cpmm_data(amount_in: u64, min_out: u64) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(8 + 8 + 8);
    data.extend_from_slice(&RAYDIUM_CPMM_SWAP_IN_DISCRIMINATOR);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    Ok(data)
}

fn build_raydium_clmm_data(amount_in: u64, min_out: u64, sqrt_price_limit: u128) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(8 + 8 + 8 + 16 + 1);
    data.extend_from_slice(&RAYDIUM_CLMM_SWAP_DISCRIMINATOR);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    data.extend_from_slice(&sqrt_price_limit.to_le_bytes());
    data.push(1);
    Ok(data)
}

fn build_orca_data(
    amount_in: u64,
    min_out: u64,
    sqrt_price_limit: u128,
    a_to_b: bool,
    orca_is_v2: bool,
) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(8 + 8 + 8 + 16 + 1 + 1);
    let discriminator = if orca_is_v2 {
        ORCA_SWAP_V2_DISCRIMINATOR
    } else {
        ORCA_SWAP_DISCRIMINATOR
    };
    data.extend_from_slice(&discriminator);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());
    data.extend_from_slice(&sqrt_price_limit.to_le_bytes());
    data.push(1);
    data.push(if a_to_b { 1 } else { 0 });
    Ok(data)
}

fn build_meteora_data(
    amount_in: u64,
    min_out: u64,
    slices: &[MeteoraRemainingAccountsSlice],
) -> Result<Vec<u8>> {
    let mut data = Vec::with_capacity(8 + 8 + 8);
    data.extend_from_slice(&METEORA_SWAP2_DISCRIMINATOR);
    data.extend_from_slice(&amount_in.to_le_bytes());
    data.extend_from_slice(&min_out.to_le_bytes());

    let remaining = MeteoraRemainingAccountsInfo {
        slices: slices.to_vec(),
    };
    let mut encoded = remaining
        .try_to_vec()
        .map_err(|_| RouterError::SerializationFailed)?;
    data.append(&mut encoded);
    Ok(data)
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct MeteoraRemainingAccountsInfo {
    pub slices: Vec<MeteoraRemainingAccountsSlice>,
}

fn build_metas(accounts: &[AccountInfo], signer_key: Pubkey) -> Vec<AccountMeta> {
    // Skip first account (program ID) - it's passed for CPI but not included in instruction metas
    accounts
        .iter()
        .skip(1)
        .map(|account| {
            let is_signer = account.key() == signer_key;
            if account.is_writable {
                AccountMeta::new(*account.key, is_signer)
            } else {
                AccountMeta::new_readonly(*account.key, is_signer)
            }
        })
        .collect()
}

#[error_code]
pub enum RouterError {
    #[msg("Unauthorized")]
    Unauthorized,
    #[msg("Invalid amount")]
    InvalidAmount,
    #[msg("Invalid mint")]
    InvalidMint,
    #[msg("Invalid owner")]
    InvalidOwner,
    #[msg("Router is paused")]
    Paused,
    #[msg("Invalid hop count")]
    InvalidHopCount,
    #[msg("Invalid account count")]
    InvalidAccountCount,
    #[msg("Invalid account index")]
    InvalidAccountIndex,
    #[msg("Remaining accounts mismatch")]
    RemainingAccountsMismatch,
    #[msg("Invalid program id")]
    InvalidProgram,
    #[msg("Not profitable")]
    NotProfitable,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Missing PDA bump")]
    MissingBump,
    #[msg("Invalid token account")]
    InvalidTokenAccount,
    #[msg("Serialization failed")]
    SerializationFailed,
    #[msg("Invalid config account")]
    InvalidConfig,
    #[msg("Active bin out of bounds")]
    ActiveBinOutOfBounds,
    #[msg("Pool state changed")]
    PoolStateChanged,
    #[msg("Price moved too much")]
    PriceMovedTooMuch,
}
