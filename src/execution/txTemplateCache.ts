import { parseBoolEnv, parseNumberEnv } from '../utils/env';
import { TxTemplate } from './txTemplate';

const DEFAULT_MAX_CACHE = 1000;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

const TEMPLATE_ENABLED = parseBoolEnv(process.env.TX_TEMPLATE_ENABLED, false);
const TEMPLATE_MAX_CACHE = Math.max(0, Math.floor(parseNumberEnv(process.env.TX_TEMPLATE_MAX_CACHE, DEFAULT_MAX_CACHE)));
const TEMPLATE_TTL_MS = Math.max(0, Math.floor(parseNumberEnv(process.env.TX_TEMPLATE_TTL_MS, DEFAULT_TTL_MS)));
const DEBUG_CACHE = parseBoolEnv(process.env.DEBUG_CACHE, false);

const templateCache = new Map<string, TxTemplate>();
const poolIndex = new Map<string, Set<string>>();

function removeTemplate(routeKey: string): void {
    const template = templateCache.get(routeKey);
    if (!template) return;
    templateCache.delete(routeKey);
    for (const poolId of template.poolIds) {
        const keys = poolIndex.get(poolId);
        if (!keys) continue;
        keys.delete(routeKey);
        if (keys.size === 0) {
            poolIndex.delete(poolId);
        }
    }
}

function pruneIfNeeded(): void {
    if (TEMPLATE_MAX_CACHE <= 0) return;
    if (templateCache.size <= TEMPLATE_MAX_CACHE) return;

    const entries = Array.from(templateCache.entries());
    entries.sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    const removeCount = templateCache.size - TEMPLATE_MAX_CACHE;
    for (let i = 0; i < removeCount; i += 1) {
        removeTemplate(entries[i][0]);
    }
}

export function isTxTemplateEnabled(): boolean {
    return TEMPLATE_ENABLED;
}

export function getTemplate(routeKey: string): TxTemplate | null {
    if (!TEMPLATE_ENABLED) return null;
    const template = templateCache.get(routeKey);
    if (!template) return null;

    if (TEMPLATE_TTL_MS > 0 && Date.now() - template.createdAt > TEMPLATE_TTL_MS) {
        removeTemplate(routeKey);
        return null;
    }

    template.lastUsedAt = Date.now();
    return template;
}

export function setTemplate(template: TxTemplate): void {
    if (!TEMPLATE_ENABLED) return;
    removeTemplate(template.routeKey);
    templateCache.set(template.routeKey, template);
    for (const poolId of template.poolIds) {
        let keys = poolIndex.get(poolId);
        if (!keys) {
            keys = new Set<string>();
            poolIndex.set(poolId, keys);
        }
        keys.add(template.routeKey);
    }
    pruneIfNeeded();
}

export function invalidateTemplate(routeKey: string): void {
    removeTemplate(routeKey);
}

export function invalidateTemplatesForPools(updatedPools: Set<string>): number {
    if (!TEMPLATE_ENABLED || updatedPools.size === 0) return 0;
    const affectedKeys = new Set<string>();
    for (const poolId of updatedPools) {
        const keys = poolIndex.get(poolId);
        if (!keys) continue;
        for (const key of keys) {
            affectedKeys.add(key);
        }
    }
    for (const key of affectedKeys) {
        removeTemplate(key);
    }
    if (DEBUG_CACHE && affectedKeys.size > 0) {
        console.log(`🧩 [Template] Invalidated ${affectedKeys.size} templates (pool updates)`);
    }
    return affectedKeys.size;
}
