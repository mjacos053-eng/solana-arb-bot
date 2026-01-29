export type AccountUpdateListener = (account: string) => void;

export type AccountUpdateStream = {
    updateAccounts: (accounts: string[]) => void;
    consumeUpdatedAccounts: (ttlMs: number) => Set<string>;
    onUpdate: (listener: AccountUpdateListener) => () => void;
    start: () => void;
    stop: () => void;
    isActive: () => boolean;
};
