declare module 'helius-laserstream' {
    export const CommitmentLevel: Record<string, unknown>;
    export function subscribe(
        config: { apiKey: string; endpoint: string },
        request: Record<string, unknown>,
        onData: (data: unknown) => void | Promise<void>,
        onError: (error: unknown) => void | Promise<void>
    ): Promise<unknown>;
}
