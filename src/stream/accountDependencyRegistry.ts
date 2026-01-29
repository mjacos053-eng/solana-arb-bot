export type AccountDependencyScope = 'dynamic' | 'static';

export type AccountDependency = {
    pubkey: string;
    scope: AccountDependencyScope;
};

export class AccountDependencyRegistry {
    private poolToDeps = new Map<string, AccountDependency[]>();
    private accountToPools = new Map<string, Set<string>>();
    private dynamicAccounts = new Set<string>();
    private staticAccounts = new Set<string>();

    updatePool(poolId: string, deps: AccountDependency[]): void {
        const existing = this.poolToDeps.get(poolId);
        if (existing) {
            for (const dep of existing) {
                const pools = this.accountToPools.get(dep.pubkey);
                if (pools) {
                    pools.delete(poolId);
                    if (pools.size === 0) this.accountToPools.delete(dep.pubkey);
                }
            }
        }

        this.poolToDeps.set(poolId, deps);
        for (const dep of deps) {
            const pools = this.accountToPools.get(dep.pubkey) ?? new Set<string>();
            pools.add(poolId);
            this.accountToPools.set(dep.pubkey, pools);
            if (dep.scope === 'dynamic') {
                this.dynamicAccounts.add(dep.pubkey);
                this.staticAccounts.delete(dep.pubkey);
            } else {
                if (!this.dynamicAccounts.has(dep.pubkey)) {
                    this.staticAccounts.add(dep.pubkey);
                }
            }
        }
    }

    removePool(poolId: string): void {
        const existing = this.poolToDeps.get(poolId);
        if (!existing) return;
        this.poolToDeps.delete(poolId);
        for (const dep of existing) {
            const pools = this.accountToPools.get(dep.pubkey);
            if (!pools) continue;
            pools.delete(poolId);
            if (pools.size === 0) {
                this.accountToPools.delete(dep.pubkey);
                this.dynamicAccounts.delete(dep.pubkey);
                this.staticAccounts.delete(dep.pubkey);
            }
        }
    }

    getPoolsForAccount(pubkey: string): string[] {
        const pools = this.accountToPools.get(pubkey);
        return pools ? Array.from(pools) : [];
    }

    getDynamicAccounts(): string[] {
        return Array.from(this.dynamicAccounts);
    }

    getStaticAccounts(): string[] {
        return Array.from(this.staticAccounts);
    }

    getPoolDependencies(poolId: string): AccountDependency[] {
        return this.poolToDeps.get(poolId) ?? [];
    }
}
