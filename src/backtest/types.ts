export type BacktestScanType = 'reactive' | 'fallback' | 'loop';

export type BacktestRouteHopLog = {
    dex: 'Raydium' | 'Orca' | 'Meteora';
    poolType: 'Standard' | 'Concentrated' | 'CLMM' | 'DLMM' | 'Whirlpool' | 'Cpmm' | string;
    poolId: string;
    inputMint: string;
    outputMint: string;
    inputSymbol: string;
    outputSymbol: string;
    poolTvl: number;
    poolVolume24h: number;
    feeRate: number;
    amountIn: number;
    amountOut: number;
    priceImpactBps: number;
    activeBinId?: number;
    ticksCrossed?: number;
    binArraysUsed?: number;
};

export type RouteScanLog = {
    id: string;
    timestamp: string;
    slot: number;
    scanType: BacktestScanType;
    route: {
        hops: BacktestRouteHopLog[];
        totalHops: number;
        uniqueDexes: number;
        hasToken2022: boolean;
    };
    calculation: {
        amountIn: number;
        amountOut: number;
        grossProfit: number;
        fees: {
            swapFeesTotal: number;
            priorityFee: number;
            networkFee: number;
            totalFees: number;
        };
        netProfit: number;
        netProfitBps: number;
        theoreticalEdgeBps: number;
        expectedSlippageBps: number;
        worstCaseProfit: number;
    };
    decision: {
        action: 'skipped_prefilter' | 'skipped_profit' | 'skipped_slippage' | 'skipped_cache' | 'attempted' | 'executed';
        reason?: string;
        thresholds: {
            minProfitLamports: number;
            minEdgeBps: number;
            maxSlippageBps: number;
        };
        profitVsThreshold: number;
        edgeVsThreshold: number;
    };
    context: {
        cacheHit: boolean;
        cacheAge: number;
        accountsStale: number;
        quoteSource: 'local' | 'sdk' | 'rpc' | 'none';
    };
};

export type ExecutionLog = {
    routeScanId: string;
    timestamp: string;
    preExecution: {
        walletBalance: number;
        expectedProfit: number;
        priorityFeeUsed: number;
        computeUnitsRequested: number;
    };
    result: {
        status: 'success' | 'failed' | 'timeout' | 'slippage_exceeded';
        signature?: string;
        slot?: number;
        actualAmountOut?: number;
        actualProfit?: number;
        actualSlippageBps?: number;
        buildTimeMs: number;
        sendTimeMs: number;
        confirmTimeMs: number;
        totalTimeMs: number;
        errorCode?: string;
        errorMessage?: string;
        failedAtHop?: number;
    };
    postExecution?: {
        walletBalance: number;
        balanceChange: number;
    };
};

export type MarketSnapshotLog = {
    timestamp: string;
    slot: number;
    stats: {
        totalPools: number;
        activePools: number;
        totalRoutes: number;
        poolsByDex: Record<string, number>;
        routesByHops: Record<number, number>;
    };
    topOpportunities: Array<{
        routeId: string;
        profitBps: number;
        pools: string[];
    }>;
    network: {
        avgSlot: number;
        blockTime: number;
        priorityFeePercentiles: {
            p25: number;
            p50: number;
            p75: number;
            p90: number;
        };
    };
};

export type BacktestLogConfig = {
    enabled: boolean;
    logDir: string;
    logRoutes: boolean;
    logRoutesMinEdgeBps: number;
    logExecutions: boolean;
    logSnapshots: boolean;
    snapshotIntervalMs: number;
    compression: boolean;
    retentionDays: number;
};
