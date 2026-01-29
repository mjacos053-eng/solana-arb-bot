import { Connection, PublicKey } from '@solana/web3.js';
import * as Phoenix from '@ellipsis-labs/phoenix-sdk';
import fs from 'fs';
import path from 'path';

const RPC = process.env.HELIUS_RPC_URL;
if (!RPC) {
    console.error('Error: HELIUS_RPC_URL environment variable is required');
    process.exit(1);
}
const OUTPUT_FILE = path.join(__dirname, '../data/phoenix_pools_source.json');

// Known token symbols by mint address
const TOKEN_SYMBOLS: Record<string, string> = {
    'So11111111111111111111111111111111111111112': 'SOL',
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v': 'USDC',
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB': 'USDT',
    '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs': 'ETH',
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So': 'mSOL',
    'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn': 'jitoSOL',
    'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1': 'bSOL',
    'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263': 'BONK',
    'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN': 'JUP',
};

function getTokenSymbol(mint: string): string {
    return TOKEN_SYMBOLS[mint] || mint.slice(0, 4) + '..';
}

async function main() {
    console.log('Fetching Phoenix markets...');
    const connection = new Connection(RPC as string, 'confirmed');

    // Get Phoenix client
    const client = await Phoenix.Client.create(connection);

    console.log('Markets found:', client.marketConfigs.size);

    const markets: any[] = [];

    for (const [name, config] of client.marketConfigs) {
        console.log(`  Processing: ${name}`);

        try {
            const marketState = client.marketStates.get(config.marketId);
            if (!marketState) {
                console.log(`    Skipping ${name}: no market state`);
                continue;
            }

            const ladder = marketState.getUiLadder(1);
            const bid = ladder.bids[0]?.price ?? null;
            const ask = ladder.asks[0]?.price ?? null;
            const midPrice = bid && ask ? (bid + ask) / 2 : bid ?? ask ?? 0;

            if (midPrice === 0) {
                console.log(`    Skipping ${name}: no price data`);
                continue;
            }

            // Get proper addresses from market state
            const baseMint = marketState.data.header.baseParams.mintKey.toBase58();
            const quoteMint = marketState.data.header.quoteParams.mintKey.toBase58();

            const baseSymbol = getTokenSymbol(baseMint);
            const quoteSymbol = getTokenSymbol(quoteMint);
            const marketName = `${baseSymbol}/${quoteSymbol}`;

            markets.push({
                id: config.marketId,
                name: marketName,
                baseToken: {
                    address: baseMint,
                    symbol: baseSymbol,
                    decimals: marketState.data.header.baseParams.decimals,
                },
                quoteToken: {
                    address: quoteMint,
                    symbol: quoteSymbol,
                    decimals: marketState.data.header.quoteParams.decimals,
                },
                price: midPrice,
                bid: bid,
                ask: ask,
            });

            console.log(`    Added: ${name} @ ${midPrice}`);
        } catch (err: any) {
            console.log(`    Error: ${name}: ${err.message}`);
        }
    }

    // Ensure data directory exists
    fs.mkdirSync(path.dirname(OUTPUT_FILE), { recursive: true });

    // Write to file
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify(markets, null, 2));
    console.log(`\nSaved ${markets.length} markets to ${OUTPUT_FILE}`);
}

main().catch(console.error);
