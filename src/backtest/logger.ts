import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';
import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import { BacktestLogConfig, ExecutionLog, MarketSnapshotLog, RouteScanLog } from './types';

type LogType = 'routes' | 'executions' | 'snapshots';

type LogIndexEntry = {
    file: string;
    sizeBytes: number;
    compressed: boolean;
};

type BacktestIndex = {
    updatedAt: string;
    routes: Record<string, LogIndexEntry>;
    executions: Record<string, LogIndexEntry>;
    snapshots: Record<string, LogIndexEntry>;
};

const MAINTENANCE_INTERVAL_MS = 30 * 60 * 1000;

function getConfig(): BacktestLogConfig {
    const logDir = process.env.BACKTEST_LOG_DIR || './data/backtest';
    return {
        enabled: parseBoolEnv(process.env.BACKTEST_LOG_ENABLED, false),
        logDir,
        logRoutes: parseBoolEnv(process.env.BACKTEST_LOG_ROUTES, true),
        logRoutesMinEdgeBps: parseNumberEnv(process.env.BACKTEST_LOG_ROUTES_MIN_EDGE, 0),
        logExecutions: parseBoolEnv(process.env.BACKTEST_LOG_EXECUTIONS, true),
        logSnapshots: parseBoolEnv(process.env.BACKTEST_LOG_SNAPSHOTS, true),
        snapshotIntervalMs: parseNumberEnv(process.env.BACKTEST_SNAPSHOT_INTERVAL_MS, 300000),
        compression: parseBoolEnv(process.env.BACKTEST_LOG_COMPRESSION, false),
        retentionDays: parseNumberEnv(process.env.BACKTEST_LOG_RETENTION_DAYS, 30),
    };
}

function ensureDir(dir: string): void {
    fs.mkdirSync(dir, { recursive: true });
}

function formatDate(date: Date): string {
    return date.toISOString().slice(0, 10);
}

function parseDateFromFilename(filename: string): string | null {
    const match = filename.match(/^(\d{4}-\d{2}-\d{2})\.jsonl(\.gz)?$/);
    return match ? match[1] : null;
}

function resolveLogPath(baseDir: string, type: LogType, date: string, compressed: boolean): string {
    const filename = `${date}.jsonl${compressed ? '.gz' : ''}`;
    return path.join(baseDir, type, filename);
}

function isOlderThan(date: Date, days: number): boolean {
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    return date.getTime() < cutoff;
}

export class BacktestLogger {
    private readonly config: BacktestLogConfig;
    private readonly baseDir: string;
    private readonly streams = new Map<string, { date: string; stream: fs.WriteStream }>();
    private lastMaintenanceAt = 0;

    constructor(config?: BacktestLogConfig) {
        this.config = config ?? getConfig();
        this.baseDir = path.resolve(process.cwd(), this.config.logDir);
        ensureDir(this.baseDir);
        ensureDir(path.join(this.baseDir, 'routes'));
        ensureDir(path.join(this.baseDir, 'executions'));
        ensureDir(path.join(this.baseDir, 'snapshots'));
    }

    isEnabled(): boolean {
        return this.config.enabled;
    }

    getSnapshotIntervalMs(): number {
        return this.config.snapshotIntervalMs;
    }

    logRoute(entry: RouteScanLog): void {
        if (!this.config.enabled || !this.config.logRoutes) return;
        if (entry.calculation.theoreticalEdgeBps < this.config.logRoutesMinEdgeBps) return;
        this.write('routes', entry.timestamp, entry);
    }

    logExecution(entry: ExecutionLog): void {
        if (!this.config.enabled || !this.config.logExecutions) return;
        this.write('executions', entry.timestamp, entry);
    }

    logSnapshot(entry: MarketSnapshotLog): void {
        if (!this.config.enabled || !this.config.logSnapshots) return;
        this.write('snapshots', entry.timestamp, entry);
    }

    close(): void {
        for (const { stream } of this.streams.values()) {
            stream.end();
        }
        this.streams.clear();
    }

    private write(type: LogType, timestamp: string, payload: unknown): void {
        const date = formatDate(new Date(timestamp));
        const streamKey = `${type}:${date}`;
        let stream = this.streams.get(streamKey)?.stream;

        if (!stream) {
            for (const [key, value] of this.streams.entries()) {
                if (!key.startsWith(`${type}:`)) continue;
                value.stream.end();
                this.streams.delete(key);
            }
            const filePath = resolveLogPath(this.baseDir, type, date, false);
            stream = fs.createWriteStream(filePath, { flags: 'a' });
            this.streams.set(streamKey, { date, stream });
            void this.updateIndex();
        }

        stream.write(`${JSON.stringify(payload)}\n`);
        void this.maybeRunMaintenance();
    }

    private async maybeRunMaintenance(): Promise<void> {
        const now = Date.now();
        if (now - this.lastMaintenanceAt < MAINTENANCE_INTERVAL_MS) return;
        this.lastMaintenanceAt = now;

        if (this.config.compression) {
            await this.compressOldLogs();
        }
        if (this.config.retentionDays > 0) {
            await this.pruneOldLogs();
        }
        await this.updateIndex();
    }

    private async compressOldLogs(): Promise<void> {
        const types: LogType[] = ['routes', 'executions', 'snapshots'];
        for (const type of types) {
            const dir = path.join(this.baseDir, type);
            const files = await fs.promises.readdir(dir);
            for (const file of files) {
                if (!file.endsWith('.jsonl')) continue;
                const dateString = parseDateFromFilename(file);
                if (!dateString) continue;
                const logDate = new Date(`${dateString}T00:00:00Z`);
                if (!isOlderThan(logDate, 1)) continue;
                const sourcePath = path.join(dir, file);
                const targetPath = `${sourcePath}.gz`;
                try {
                    await pipeline(
                        fs.createReadStream(sourcePath),
                        zlib.createGzip(),
                        fs.createWriteStream(targetPath),
                    );
                    await fs.promises.unlink(sourcePath);
                } catch {
                    // Ignore compression errors
                }
            }
        }
    }

    private async pruneOldLogs(): Promise<void> {
        const types: LogType[] = ['routes', 'executions', 'snapshots'];
        for (const type of types) {
            const dir = path.join(this.baseDir, type);
            const files = await fs.promises.readdir(dir);
            for (const file of files) {
                if (!file.endsWith('.jsonl') && !file.endsWith('.jsonl.gz')) continue;
                const dateString = parseDateFromFilename(file);
                if (!dateString) continue;
                const logDate = new Date(`${dateString}T00:00:00Z`);
                if (!isOlderThan(logDate, this.config.retentionDays)) continue;
                try {
                    await fs.promises.unlink(path.join(dir, file));
                } catch {
                    // Ignore delete errors
                }
            }
        }
    }

    private async updateIndex(): Promise<void> {
        const index: BacktestIndex = {
            updatedAt: new Date().toISOString(),
            routes: {},
            executions: {},
            snapshots: {},
        };

        const types: LogType[] = ['routes', 'executions', 'snapshots'];
        for (const type of types) {
            const dir = path.join(this.baseDir, type);
            const entries = await fs.promises.readdir(dir);
            for (const entry of entries) {
                if (!entry.endsWith('.jsonl') && !entry.endsWith('.jsonl.gz')) continue;
                const dateString = parseDateFromFilename(entry);
                if (!dateString) continue;
                const fullPath = path.join(dir, entry);
                const stat = await fs.promises.stat(fullPath);
                index[type][dateString] = {
                    file: path.join(type, entry),
                    sizeBytes: stat.size,
                    compressed: entry.endsWith('.gz'),
                };
            }
        }

        const indexPath = path.join(this.baseDir, 'index.json');
        await fs.promises.writeFile(indexPath, JSON.stringify(index, null, 2));
    }
}

let loggerSingleton: BacktestLogger | null = null;

export function getBacktestLogger(): BacktestLogger {
    if (!loggerSingleton) {
        loggerSingleton = new BacktestLogger();
    }
    return loggerSingleton;
}
