/**
 * Simple token bucket rate limiter for RPC calls
 */
export class RateLimiter {
    private tokens: number;
    private lastRefill: number;
    private readonly maxTokens: number;
    private readonly refillRate: number; // tokens per second

    constructor(maxTokens: number, refillRate: number) {
        this.maxTokens = maxTokens;
        this.refillRate = refillRate;
        this.tokens = maxTokens;
        this.lastRefill = Date.now();
    }

    private refill(): void {
        const now = Date.now();
        const elapsed = (now - this.lastRefill) / 1000; // seconds
        const tokensToAdd = elapsed * this.refillRate;
        this.tokens = Math.min(this.maxTokens, this.tokens + tokensToAdd);
        this.lastRefill = now;
    }

    async waitForToken(): Promise<void> {
        while (true) {
            this.refill();

            if (this.tokens >= 1) {
                this.tokens -= 1;
                return;
            }

            // Calculate how long to wait for next token
            const tokensNeeded = 1 - this.tokens;
            const waitMs = (tokensNeeded / this.refillRate) * 1000;
            await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 100)));
        }
    }

    async waitForTokens(count: number): Promise<void> {
        while (true) {
            this.refill();

            if (this.tokens >= count) {
                this.tokens -= count;
                return;
            }

            // Calculate how long to wait for needed tokens
            const tokensNeeded = count - this.tokens;
            const waitMs = (tokensNeeded / this.refillRate) * 1000;
            await new Promise(resolve => setTimeout(resolve, Math.min(waitMs, 100)));
        }
    }

    getAvailableTokens(): number {
        this.refill();
        return this.tokens;
    }
}

// Global rate limiter instance
// Conservative: 8 RPS to stay well under 10 RPS limit (20% buffer)
let globalRateLimiter: RateLimiter | null = null;

export function getGlobalRateLimiter(): RateLimiter {
    if (!globalRateLimiter) {
        const rpsLimit = Number(process.env.RPC_RATE_LIMIT || 8);
        globalRateLimiter = new RateLimiter(rpsLimit * 2, rpsLimit); // bucket size = 2x rate
        console.log(`🚦 Rate limiter initialized: ${rpsLimit} RPS`);
    }
    return globalRateLimiter;
}
