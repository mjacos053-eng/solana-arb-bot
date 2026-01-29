import BN from 'bn.js';
import Decimal from 'decimal.js';
import { SimulateSwapResult } from '../types';
import { RouterHop } from './arbRouter';
import { TxTemplate } from './txTemplate';

type PatchResult = {
    hops: RouterHop[];
    minOuts: BN[];
    expectedOuts: BN[];
};

function toMinOut(expectedOut: BN, slippageBps: number): BN {
    const slippageMultiplier = new Decimal(1).sub(new Decimal(slippageBps).div(10000));
    return new BN(new Decimal(expectedOut.toString()).mul(slippageMultiplier).floor().toString());
}

export function patchTemplateWithSwaps(args: {
    template: TxTemplate;
    amountIn: BN;
    swapResults: SimulateSwapResult[];
    slippageBps: number;
}): PatchResult | null {
    if (args.swapResults.length !== args.template.hops.length) {
        return null;
    }

    const hops: RouterHop[] = [];
    const minOuts: BN[] = [];
    const expectedOuts: BN[] = [];

    for (let i = 0; i < args.template.hops.length; i += 1) {
        const swap = args.swapResults[i];
        if (!swap || swap.expectedOut.isZero()) {
            return null;
        }

        const minOut = toMinOut(swap.expectedOut, args.slippageBps);
        if (minOut.isZero()) {
            return null;
        }

        const templateHop = args.template.hops[i].hop;
        const amountIn = i === 0 ? args.amountIn : templateHop.amountIn;

        hops.push({
            ...templateHop,
            amountIn,
            minOut,
        });
        minOuts.push(minOut);
        expectedOuts.push(swap.expectedOut);
    }

    return { hops, minOuts, expectedOuts };
}
