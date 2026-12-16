import { Raydium, TxVersion } from '@raydium-io/raydium-sdk-v2';
import { Connection, Keypair, clusterApiUrl } from '@solana/web3.js';
import bs58 from 'bs58';

const PRIVATE_KEY_BASE58 = process.env.PRIVATE_KEY_BASE58 || '';

export const owner: Keypair = Keypair.fromSecretKey(bs58.decode(PRIVATE_KEY_BASE58));
export const txVersion = TxVersion.V0;
const cluster = 'mainnet';

let raydium: Raydium | undefined;

/**
 * Creates and initializes the Raydium SDK instance.
 * @param connection The Solana Connection object to use.
 * @param params Optional parameters for loading the SDK.
 * @returns The initialized Raydium SDK instance.
 */
export const createRaydiumSDK = async (connection: Connection, params?: { loadToken?: boolean }): Promise<Raydium> => {
  if (raydium && raydium.connection === connection) { // Сравниваем по ссылке, если это тот же объект Connection
    return raydium;
  }

  if (connection.rpcEndpoint === clusterApiUrl('mainnet-beta')) {
    console.warn('Using a free RPC node might cause unexpected errors; strongly suggest using a paid RPC node.');
  }

  console.log(`Connecting to RPC ${new URL(connection.rpcEndpoint).host} in ${cluster}`);
  raydium = await Raydium.load({
    owner,
    connection,
    cluster,
    disableFeatureCheck: true,
    disableLoadToken: !params?.loadToken,
    blockhashCommitment: 'finalized',
  });

  return raydium as Raydium;
};