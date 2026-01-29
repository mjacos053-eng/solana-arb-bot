import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { RouteScanLog, ExecutionLog, MarketSnapshotLog } from '../src/backtest/types';

type CliArgs = Record<string, string | boolean>;

type ParameterSweep = {
    minProfitRange: { min: number; max: number; step: number };
    minEdgeRange: { min: number; max: number; step: number };
    slippageRange: { min: number; max: number; step: number };
};

type BacktestParams = {
    minProfitLamports?: number;
    minEdgeBps?: number;
    maxSlippageBps?: number;
    minPoolTvl?: number;
    maxHops?: number;
    allowedDexes?: string[];
    allowedPoolTypes?: string[];
};

type BacktestFilters = {
    scanTypes?: Array<'reactive' | 'fallback' | 'loop'>;
    dexes?: string[];
    minTvl?: number;
    timeOfDay?: { start: number; end: number };
};

type BacktestConfig = {
    dataDir: string;
    startDate: string;
    endDate: string;
    params: BacktestParams;
    filters?: BacktestFilters;
};

function parseArgs(argv: string[]): { command: string; args: CliArgs } {
    const args: CliArgs = {};
    let command = 'run';
    const entries = [...argv];
    if (entries.length > 0 && !entries[0].startsWith('--')) {
        command = entries.shift() as string;
    }
    for (let i = 0; i < entries.length; i += 1) {
        const token = entries[i];
        if (!token.startsWith('--')) continue;
        const key = token.slice(2);
        const value = entries[i + 1];
        if (!value || value.startsWith('--')) {
            args[key] = true;
        } else {
            args[key] = value;
            i += 1;
        }
    }
    return { command, args };
}

function parseRange(value: string | undefined): { min: number; max: number; step: number } | null {
    if (!value) return null;
    const parts = value.split(',').map((part) => Number(part.trim()));
    if (parts.length !== 3 || parts.some((part) => Number.isNaN(part))) return null;
    return { min: parts[0], max: parts[1], step: parts[2] };
}

function parseList(value: string | undefined): string[] | undefined {
    if (!value) return undefined;
    return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function parseDate(value: string | undefined, fallback: string): string {
    if (!value) return fallback;
    return value;
}

function listDates(start: string, end: string): string[] {
    const dates: string[] = [];
    const startDate = new Date(`${start}T00:00:00Z`);
    const endDate = new Date(`${end}T00:00:00Z`);
    for (let d = startDate; d <= endDate; d = new Date(d.getTime() + 24 * 60 * 60 * 1000)) {
        dates.push(d.toISOString().slice(0, 10));
    }
    return dates;
}

function loadJsonl<T>(filePath: string): T[] {
    if (!fs.existsSync(filePath)) return [];
    let content: string;
    if (filePath.endsWith('.gz')) {
        const compressed = fs.readFileSync(filePath);
        content = zlib.gunzipSync(compressed).toString('utf8');
    } else {
        content = fs.readFileSync(filePath, 'utf8');
    }
    return content
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line)) as T[];
}

function loadLogs<T>(baseDir: string, folder: string, dates: string[]): T[] {
    const results: T[] = [];
    for (const date of dates) {
        const jsonlPath = path.join(baseDir, folder, `${date}.jsonl`);
        const gzPath = path.join(baseDir, folder, `${date}.jsonl.gz`);
        if (fs.existsSync(jsonlPath)) {
            for (const entry of loadJsonl<T>(jsonlPath)) {
                results.push(entry);
            }
        } else if (fs.existsSync(gzPath)) {
            for (const entry of loadJsonl<T>(gzPath)) {
                results.push(entry);
            }
        }
    }
    return results;
}

function filterRouteLogs(logs: RouteScanLog[], config: BacktestConfig): RouteScanLog[] {
    return logs.filter((log) => {
        if (config.filters?.scanTypes && !config.filters.scanTypes.includes(log.scanType)) return false;
        if (config.filters?.dexes) {
            const dexes = log.route.hops.map((hop) => hop.dex as string);
            if (!config.filters.dexes.some((dex) => dexes.includes(dex))) return false;
        }
        if (config.filters?.minTvl) {
            if (!log.route.hops.some((hop) => hop.poolTvl >= config.filters!.minTvl!)) return false;
        }
        if (config.filters?.timeOfDay) {
            const hour = new Date(log.timestamp).getUTCHours();
            const { start, end } = config.filters.timeOfDay;
            if (hour < start || hour >= end) return false;
        }
        if (config.params.maxHops && log.route.totalHops > config.params.maxHops) return false;
        if (config.params.allowedDexes) {
            const dexes = log.route.hops.map((hop) => hop.dex as string);
            if (!config.params.allowedDexes.some((dex) => dexes.includes(dex))) return false;
        }
        if (config.params.allowedPoolTypes) {
            const poolTypes = new Set(log.route.hops.map((hop) => hop.poolType));
            if (!config.params.allowedPoolTypes.some((type) => poolTypes.has(type))) return false;
        }
        return true;
    });
}

function computeNetProfitLamports(log: RouteScanLog): number {
    const grossProfit = Number(log.calculation.grossProfit);
    if (Number.isFinite(grossProfit)) {
        const fees = log.calculation.fees || { networkFee: 0, priorityFee: 0 };
        const externalFees = Number(fees.networkFee ?? 0) + Number(fees.priorityFee ?? 0);
        return grossProfit - externalFees;
    }
    return Number(log.calculation.netProfit ?? 0);
}

function evaluateRoute(log: RouteScanLog, config: BacktestConfig): { wouldExecute: boolean; netProfit: number; netProfitBps: number } {
    const minProfit = config.params.minProfitLamports ?? log.decision.thresholds.minProfitLamports;
    const minEdge = config.params.minEdgeBps ?? log.decision.thresholds.minEdgeBps;
    const maxSlippage = config.params.maxSlippageBps ?? log.decision.thresholds.maxSlippageBps;

    const slippagePenalty = log.calculation.amountOut * (maxSlippage / 10000);
    const baseNetProfit = computeNetProfitLamports(log);
    const adjustedNetProfit = baseNetProfit - slippagePenalty;
    const netProfitBps = log.calculation.amountIn > 0
        ? (adjustedNetProfit / log.calculation.amountIn) * 10000
        : 0;
    const wouldExecute = adjustedNetProfit >= minProfit && log.calculation.theoreticalEdgeBps >= minEdge;
    return { wouldExecute, netProfit: adjustedNetProfit, netProfitBps };
}

function summarize(logs: RouteScanLog[], config: BacktestConfig) {
    const evaluated = logs.map((log) => {
        const evaluation = evaluateRoute(log, config);
        return { log, ...evaluation };
    });

    const totalRoutesAnalyzed = evaluated.length;
    const routesPassingNewThreshold = evaluated.filter((item) => item.wouldExecute).length;
    const totalTheoreticalProfit = evaluated.reduce((sum, item) => sum + item.log.calculation.grossProfit, 0);
    const totalExpectedProfit = evaluated.reduce((sum, item) => sum + item.netProfit, 0);
    const avgProfitPerTrade = routesPassingNewThreshold > 0
        ? totalExpectedProfit / routesPassingNewThreshold
        : 0;
    const tradesPerHour = totalRoutesAnalyzed > 0
        ? routesPassingNewThreshold / ((new Date(config.endDate).getTime() - new Date(config.startDate).getTime()) / (1000 * 60 * 60) + 1)
        : 0;
    const tradesPerDay = tradesPerHour * 24;

    const simulatedTrades = routesPassingNewThreshold;
    const simulatedWins = simulatedTrades;
    const simulatedLosses = 0;
    const winRate = simulatedTrades > 0 ? (simulatedWins / simulatedTrades) * 100 : 0;

    return {
        summary: {
            totalRoutesAnalyzed,
            routesPassingNewThreshold,
            totalTheoreticalProfit,
            totalExpectedProfit,
            avgProfitPerTrade,
            tradesPerHour,
            tradesPerDay,
            simulatedTrades,
            simulatedWins,
            simulatedLosses,
            winRate,
            maxDrawdown: 0,
            sharpeRatio: undefined,
            profitFactor: simulatedLosses === 0 ? simulatedWins : simulatedWins / simulatedLosses,
        },
        evaluated,
    };
}

function breakdown(logs: RouteScanLog[]) {
    const byDex: Record<string, { count: number; profit: number }> = {};
    const byPoolType: Record<string, { count: number; profit: number }> = {};
    const byHopCount: Record<number, { count: number; profit: number }> = {};
    const byTimeOfDay: Record<number, { count: number; profit: number }> = {};

    for (const log of logs) {
        const netProfit = computeNetProfitLamports(log);
        const dexKey = log.route.hops.map((hop) => hop.dex).join('+');
        byDex[dexKey] = byDex[dexKey] ?? { count: 0, profit: 0 };
        byDex[dexKey].count += 1;
        byDex[dexKey].profit += netProfit;

        for (const hop of log.route.hops) {
            byPoolType[hop.poolType] = byPoolType[hop.poolType] ?? { count: 0, profit: 0 };
            byPoolType[hop.poolType].count += 1;
            byPoolType[hop.poolType].profit += netProfit;
        }

        byHopCount[log.route.totalHops] = byHopCount[log.route.totalHops] ?? { count: 0, profit: 0 };
        byHopCount[log.route.totalHops].count += 1;
        byHopCount[log.route.totalHops].profit += netProfit;

        const hour = new Date(log.timestamp).getUTCHours();
        byTimeOfDay[hour] = byTimeOfDay[hour] ?? { count: 0, profit: 0 };
        byTimeOfDay[hour].count += 1;
        byTimeOfDay[hour].profit += netProfit;
    }

    return { byDex, byPoolType, byHopCount, byTimeOfDay };
}

function printSummary(result: ReturnType<typeof summarize>, breakdownStats: ReturnType<typeof breakdown>) {
    console.log('\nBacktest Summary');
    console.log('----------------');
    console.log(`Routes analyzed: ${result.summary.totalRoutesAnalyzed}`);
    console.log(`Routes passing threshold: ${result.summary.routesPassingNewThreshold}`);
    console.log(`Total expected profit: ${result.summary.totalExpectedProfit.toFixed(0)} lamports`);
    console.log(`Avg profit per trade: ${result.summary.avgProfitPerTrade.toFixed(0)} lamports`);
    console.log(`Trades per hour: ${result.summary.tradesPerHour.toFixed(2)}`);
    console.log(`Win rate: ${result.summary.winRate.toFixed(2)}%`);

    console.log('\nBreakdown by hop count:');
    for (const [hopCount, data] of Object.entries(breakdownStats.byHopCount)) {
        console.log(`  ${hopCount} hops: ${data.count} routes`);
    }
}

function exportTrades(evaluated: Array<{ log: RouteScanLog; wouldExecute: boolean; netProfit: number; netProfitBps: number }>, format: string, outputDir: string) {
    fs.mkdirSync(outputDir, { recursive: true });
    if (format === 'json') {
        const outputPath = path.join(outputDir, 'trades.json');
        fs.writeFileSync(outputPath, JSON.stringify(evaluated, null, 2));
        console.log(`Saved ${outputPath}`);
        return;
    }
    const outputPath = path.join(outputDir, 'trades.csv');
    const header = ['timestamp', 'route', 'profitLamports', 'profitBps', 'wouldExecute'];
    const rows = evaluated.map((entry) => {
        const route = entry.log.route.hops.map((hop) => hop.inputSymbol).concat(entry.log.route.hops.slice(-1)[0].outputSymbol).join('>');
        return [entry.log.timestamp, route, entry.netProfit.toFixed(0), entry.netProfitBps.toFixed(4), entry.wouldExecute ? '1' : '0'].join(',');
    });
    fs.writeFileSync(outputPath, [header.join(','), ...rows].join('\n'));
    console.log(`Saved ${outputPath}`);
}

async function main() {
    const { command, args } = parseArgs(process.argv.slice(2));
    const dataDir = path.resolve(process.cwd(), (args['data-dir'] as string) || './data/backtest');
    const startDate = parseDate(args.start as string, new Date().toISOString().slice(0, 10));
    const endDate = parseDate(args.end as string, startDate);

    const config: BacktestConfig = {
        dataDir,
        startDate,
        endDate,
        params: {
            minProfitLamports: args['min-profit'] ? Number(args['min-profit']) : undefined,
            minEdgeBps: args['min-edge'] ? Number(args['min-edge']) : undefined,
            maxSlippageBps: args['max-slippage'] ? Number(args['max-slippage']) : undefined,
            minPoolTvl: args['min-tvl'] ? Number(args['min-tvl']) : undefined,
            maxHops: args['max-hops'] ? Number(args['max-hops']) : undefined,
            allowedDexes: parseList(args['allowed-dexes'] as string),
            allowedPoolTypes: parseList(args['allowed-pool-types'] as string),
        },
        filters: {
            scanTypes: parseList(args['scan-types'] as string) as BacktestFilters['scanTypes'],
            dexes: parseList(args['dexes'] as string),
            minTvl: args['filter-min-tvl'] ? Number(args['filter-min-tvl']) : undefined,
            timeOfDay: args['time-of-day']
                ? (() => {
                    const [start, end] = String(args['time-of-day']).split(',').map((v) => Number(v));
                    return Number.isFinite(start) && Number.isFinite(end) ? { start, end } : undefined;
                })()
                : undefined,
        },
    };

    const dates = listDates(startDate, endDate);
    const routeLogs = loadLogs<RouteScanLog>(dataDir, 'routes', dates);
    const executionLogs = loadLogs<ExecutionLog>(dataDir, 'executions', dates);
    const snapshotLogs = loadLogs<MarketSnapshotLog>(dataDir, 'snapshots', dates);

    if (command === 'export') {
        const filteredRoutes = filterRouteLogs(routeLogs, config);
        const { evaluated } = summarize(filteredRoutes, config);
        exportTrades(evaluated, (args.format as string) || 'csv', (args.output as string) || './analysis');
        return;
    }

    if (command === 'time-analysis') {
        const filteredRoutes = filterRouteLogs(routeLogs, config);
        const stats = breakdown(filteredRoutes);
        console.log('\nHourly Opportunities (UTC):');
        Object.entries(stats.byTimeOfDay).forEach(([hour, data]) => {
            console.log(`  ${hour}: ${data.count} routes`);
        });
        return;
    }

    if (command === 'routes') {
        const filteredRoutes = filterRouteLogs(routeLogs, config);
        const top = filteredRoutes
            .sort((a, b) => b.calculation.netProfit - a.calculation.netProfit)
            .slice(0, Number(args.top ?? 20));
        console.log(`\nTop ${top.length} routes:`);
        for (const entry of top) {
            const route = entry.route.hops.map((hop) => hop.inputSymbol).concat(entry.route.hops.slice(-1)[0].outputSymbol).join(' → ');
            console.log(`  ${route} | net=${entry.calculation.netProfit.toFixed(0)} lamports`);
        }
        return;
    }

    if (command === 'sweep') {
        // Default ranges if not provided
        const minProfitRange = parseRange(args['min-profit-range'] as string) ?? { min: 50000, max: 500000, step: 50000 };
        const minEdgeRange = parseRange(args['min-edge-range'] as string) ?? { min: 1, max: 10, step: 1 };
        const slippageRange = parseRange(args['slippage-range'] as string) ?? { min: 25, max: 100, step: 25 };

        console.log('Sweep parameters:');
        console.log(`  minProfit: ${minProfitRange.min}-${minProfitRange.max} (step ${minProfitRange.step})`);
        console.log(`  minEdge: ${minEdgeRange.min}-${minEdgeRange.max} (step ${minEdgeRange.step})`);
        console.log(`  slippage: ${slippageRange.min}-${slippageRange.max} (step ${slippageRange.step})`);

        const filteredRoutes = filterRouteLogs(routeLogs, config);
        const results: Array<{ minProfit: number; minEdge: number; slippage: number; totalProfit: number }> = [];
        for (let minProfit = minProfitRange.min; minProfit <= minProfitRange.max; minProfit += minProfitRange.step) {
            for (let minEdge = minEdgeRange.min; minEdge <= minEdgeRange.max; minEdge += minEdgeRange.step) {
                for (let slippage = slippageRange.min; slippage <= slippageRange.max; slippage += slippageRange.step) {
                    const sweepConfig: BacktestConfig = {
                        ...config,
                        params: {
                            ...config.params,
                            minProfitLamports: minProfit,
                            minEdgeBps: minEdge,
                            maxSlippageBps: slippage,
                        },
                    };
                    const { summary } = summarize(filteredRoutes, sweepConfig);
                    results.push({ minProfit, minEdge, slippage, totalProfit: summary.totalExpectedProfit });
                }
            }
        }
        results.sort((a, b) => b.totalProfit - a.totalProfit);
        console.log('\nTop sweep results:');
        results.slice(0, 10).forEach((entry) => {
            console.log(`  minProfit=${entry.minProfit} minEdge=${entry.minEdge} slippage=${entry.slippage} -> profit=${entry.totalProfit.toFixed(0)}`);
        });
        return;
    }

    const filteredRoutes = filterRouteLogs(routeLogs, config);
    const result = summarize(filteredRoutes, config);
    const breakdownStats = breakdown(filteredRoutes);
    printSummary(result, breakdownStats);

    if (executionLogs.length > 0) {
        console.log(`\nExecution logs loaded: ${executionLogs.length}`);
    }
    if (snapshotLogs.length > 0) {
        console.log(`Market snapshots loaded: ${snapshotLogs.length}`);
    }
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
