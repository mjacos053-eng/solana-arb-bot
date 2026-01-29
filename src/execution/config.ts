import { parseBoolEnv, parseNumberEnv } from '../utils/env';

export type ExecutionConfig = {
    enabled: boolean;
    executeLifinity: boolean;
    maxSlippageBps: number;
    minProfitLamports: number;
    computeUnitLimit: number;
    priorityFeeMicroLamports: number;
    skipPreflight: boolean;
    feeBufferLamports: number;
    fastMode: boolean;
    accountMode: 'create' | 'require' | 'assume';
    skipFeeCheck: boolean;
    skipAltSetup: boolean;
    quiet: boolean;
    altEnabled: boolean;
    altAddress?: string;
    altAutoCreate: boolean;
    altAutoExtend: boolean;
    altMaxExtendAddresses: number;
    altMaxTableAddresses: number;
    circuitBreakerMinSol: number;
    circuitBreakerMaxFailures: number;
};

function parseAccountMode(value: string | undefined, fallback: 'create' | 'require' | 'assume'): 'create' | 'require' | 'assume' {
    if (!value) return fallback;
    const normalized = value.trim().toLowerCase();
    if (['create', 'auto', 'new'].includes(normalized)) return 'create';
    if (['require', 'existing', 'strict'].includes(normalized)) return 'require';
    if (['assume', 'blind', 'fast'].includes(normalized)) return 'assume';
    return fallback;
}

export function getExecutionConfig(): ExecutionConfig {
    const fastMode = parseBoolEnv(process.env.EXECUTION_FAST_MODE, false);
    const configuredAccountMode = parseAccountMode(
        process.env.EXECUTION_ACCOUNT_MODE,
        'require'
    );
    if (process.env.EXECUTION_ACCOUNT_MODE && configuredAccountMode !== 'require') {
        console.error(`❌ EXECUTION_ACCOUNT_MODE must be 'require' for safe execution (got '${configuredAccountMode}')`);
        process.exit(1);
    }
    const accountMode: 'require' = 'require';

    // Calculate minimum profit threshold including Jito tip, base fees, and buffer
    const baseFee = 5000; // ~0.000005 SOL base transaction fee
    const feeBuffer = parseNumberEnv(process.env.EXECUTION_FEE_BUFFER_LAMPORTS, 0);
    const jitoTip = parseNumberEnv(process.env.JITO_MIN_TIP_LAMPORTS, 100000);
    const jitoEnabled = parseBoolEnv(process.env.JITO_ENABLED ?? process.env.JITO_ENABLE, true);
    const senderEnabled = parseBoolEnv(process.env.HELIUS_SENDER_ENABLED, false);
    const senderMinTip = parseNumberEnv(process.env.HELIUS_SENDER_MIN_TIP_LAMPORTS, 0);
    const desiredProfit = parseNumberEnv(process.env.MIN_PROFIT_LAMPORTS, 0);
    if (desiredProfit < 0) {
        console.error('❌ MIN_PROFIT_LAMPORTS must be >= 0 in production (test mode disabled)');
        process.exit(1);
    }
    const computeUnitLimit = parseNumberEnv(process.env.COMPUTE_UNIT_LIMIT, 1_400_000);
    const priorityFeeMicroLamports = parseNumberEnv(process.env.PRIORITY_FEE_MICROLAMPORTS, 0);
    const priorityFeeLamports = (jitoEnabled && !senderEnabled)
        ? 0
        : Math.ceil((computeUnitLimit * priorityFeeMicroLamports) / 1_000_000);

    const tipFloor = (jitoEnabled ? jitoTip : 0) + (senderEnabled ? senderMinTip : 0);

    // Total threshold = desired profit + tip floor (if enabled) + base fee + priority fee + buffer
    const totalMinProfit = desiredProfit + tipFloor + baseFee + priorityFeeLamports + feeBuffer;

    const altEnabled = parseBoolEnv(process.env.ALT_ENABLED, false);
    const altAutoCreate = parseBoolEnv(process.env.ALT_AUTO_CREATE, true);
    const altAutoExtend = parseBoolEnv(process.env.ALT_AUTO_EXTEND, true);
    if (altEnabled && !altAutoCreate) {
        console.warn('⚠️ ALT enabled with ALT_AUTO_CREATE=false; make sure ALTs already exist');
    }
    if (altEnabled && !altAutoExtend) {
        console.warn('⚠️ ALT auto-extend disabled; execution will not add missing ALT addresses');
    }

    return {
        enabled: parseBoolEnv(process.env.EXECUTE_ARBS, false),
        executeLifinity: parseBoolEnv(process.env.EXECUTE_LIFINITY, false),
        maxSlippageBps: parseNumberEnv(process.env.MAX_SLIPPAGE_BPS, 50),
        minProfitLamports: totalMinProfit,
        computeUnitLimit,
        priorityFeeMicroLamports,
        skipPreflight: parseBoolEnv(process.env.SKIP_PREFLIGHT, false),
        feeBufferLamports: parseNumberEnv(process.env.EXECUTION_FEE_BUFFER_LAMPORTS, 0),
        fastMode,
        accountMode,
        skipFeeCheck: parseBoolEnv(process.env.EXECUTION_SKIP_FEE_CHECK, fastMode),
        skipAltSetup: parseBoolEnv(process.env.EXECUTION_SKIP_ALT, fastMode),
        quiet: parseBoolEnv(process.env.EXECUTION_QUIET, false),
        altEnabled,
        altAddress: process.env.ALT_ADDRESS,
        altAutoCreate,
        altAutoExtend,
        altMaxExtendAddresses: parseNumberEnv(process.env.ALT_MAX_EXTEND_ADDRESSES, 20),
        altMaxTableAddresses: parseNumberEnv(process.env.ALT_MAX_TABLE_ADDRESSES, 240),
        circuitBreakerMinSol: parseNumberEnv(process.env.CIRCUIT_BREAKER_MIN_SOL, 0.05),
        circuitBreakerMaxFailures: parseNumberEnv(process.env.CIRCUIT_BREAKER_MAX_FAILURES, 3),
    };
}
