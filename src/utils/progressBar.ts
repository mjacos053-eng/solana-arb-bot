import cliProgress from 'cli-progress';
import { getExecutionConfig } from '../execution/config';

export class ProgressBarManager {
    private bar: cliProgress.SingleBar | null = null;
    private multiBar: cliProgress.MultiBar | null = null;
    private quiet: boolean;

    constructor() {
        const config = getExecutionConfig();
        this.quiet = config.quiet;
    }

    /**
     * Create a single progress bar
     */
    createBar(title: string, total: number): cliProgress.SingleBar | null {
        // Disable progress bar if quiet mode, no items, or not running in a TTY
        if (this.quiet || total === 0 || !process.stdout.isTTY) return null;

        // Stop any existing bar before creating a new one
        if (this.bar) {
            this.bar.stop();
            this.bar = null;
        }

        this.bar = new cliProgress.SingleBar({
            format: `${title} |{bar}| {percentage}% | {value}/{total} | ETA: {eta}s`,
            barCompleteChar: '\u2588',
            barIncompleteChar: '\u2591',
            hideCursor: true,
            clearOnComplete: false,
            stopOnComplete: true,
            forceRedraw: false,
            etaBuffer: 50,
            fps: 5,
        });

        this.bar.start(total, 0);
        return this.bar;
    }

    /**
     * Update single progress bar
     */
    updateBar(current: number, payload?: any): void {
        if (this.bar) {
            this.bar.update(current, payload);
        }
    }

    /**
     * Stop single progress bar
     */
    stopBar(): void {
        if (this.bar) {
            this.bar.stop();
            this.bar = null;
        }
    }

    /**
     * Create a multi-bar container for multiple simultaneous progress bars
     */
    createMultiBar(): cliProgress.MultiBar | null {
        if (this.quiet) return null;

        this.multiBar = new cliProgress.MultiBar({
            clearOnComplete: false,
            hideCursor: true,
            format: '{name} |{bar}| {percentage}% | {value}/{total} | ETA: {eta}s',
            barCompleteChar: '\u2588',
            barIncompleteChar: '\u2591',
        }, cliProgress.Presets.shades_classic);

        return this.multiBar;
    }

    /**
     * Add a bar to multi-bar
     */
    addBar(name: string, total: number): cliProgress.SingleBar | null {
        if (!this.multiBar || total === 0) return null;
        return this.multiBar.create(total, 0, { name });
    }

    /**
     * Stop all bars in multi-bar
     */
    stopMultiBar(): void {
        if (this.multiBar) {
            this.multiBar.stop();
            this.multiBar = null;
        }
    }

    /**
     * Quick helper for simple progress tracking
     */
    async withProgress<T>(
        title: string,
        total: number,
        task: (updateProgress: (current: number) => void) => Promise<T>
    ): Promise<T> {
        const bar = this.createBar(title, total);

        try {
            const result = await task((current: number) => {
                this.updateBar(current);
            });
            this.stopBar();
            return result;
        } catch (error) {
            this.stopBar();
            throw error;
        }
    }
}

// Global singleton
let progressBarManager: ProgressBarManager | null = null;

export function getProgressBarManager(): ProgressBarManager {
    if (!progressBarManager) {
        progressBarManager = new ProgressBarManager();
    }
    return progressBarManager;
}

/**
 * Helper for tracking array processing with progress
 */
export async function processWithProgress<T, R>(
    items: T[],
    title: string,
    processor: (item: T, index: number) => Promise<R>
): Promise<R[]> {
    const manager = getProgressBarManager();
    const bar = manager.createBar(title, items.length);

    const results: R[] = [];

    try {
        for (let i = 0; i < items.length; i++) {
            const result = await processor(items[i], i);
            results.push(result);
            manager.updateBar(i + 1);
        }
        manager.stopBar();
        return results;
    } catch (error) {
        manager.stopBar();
        throw error;
    }
}
