import { PublicKey } from '@solana/web3.js';

type ClmmPoolKeysLike = {
    observationId?: string | PublicKey | null;
};

type ClmmPoolInfoLike = {
    id?: string;
    programId?: string;
};

export function resolveClmmObservationId(poolKeys: ClmmPoolKeysLike, poolInfo: ClmmPoolInfoLike): PublicKey {
    if (poolKeys?.observationId) {
        return new PublicKey(poolKeys.observationId);
    }

    if (!poolInfo?.id || !poolInfo?.programId) {
        throw new Error('Missing pool id/programId for CLMM observation PDA');
    }

    const programId = new PublicKey(poolInfo.programId);
    const poolId = new PublicKey(poolInfo.id);
    return PublicKey.findProgramAddressSync(
        [Buffer.from('observation'), poolId.toBuffer()],
        programId,
    )[0];
}
