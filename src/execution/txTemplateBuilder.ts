import { Route } from '../types';
import { RouterHopPlan } from './routerBuilder';
import { TxTemplate, TxTemplateHop, getRouteKey } from './txTemplate';

export function buildRouteTemplateFromPlans(args: {
    route: Route;
    hopPlans: RouterHopPlan[];
}): TxTemplate {
    const hopTemplates: TxTemplateHop[] = args.hopPlans.map((plan) => ({
        hop: plan.hop,
        accounts: plan.accounts,
        inputMint: plan.inputMint,
        outputMint: plan.outputMint,
        dex: plan.dex,
        poolId: plan.poolId,
    }));

    const remainingAccounts = args.hopPlans.flatMap((plan) => plan.accounts);
    const poolIds = Array.from(new Set(args.hopPlans.map((plan) => plan.poolId)));
    const now = Date.now();

    return {
        routeKey: getRouteKey(args.route),
        hops: hopTemplates,
        remainingAccounts,
        poolIds,
        createdAt: now,
        lastUsedAt: now,
    };
}
