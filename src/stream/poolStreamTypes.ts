export type PoolUpdateStream = {
    updatePools: (poolIds: string[]) => void;
    consumeUpdatedPools: (ttlMs: number) => Set<string>;
    start: () => void;
    stop: () => void;
    isActive: () => boolean;
};
