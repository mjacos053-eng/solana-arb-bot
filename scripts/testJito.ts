import { Connection, Keypair, SystemProgram, TransactionInstruction, PublicKey } from '@solana/web3.js';
import { JitoExecutor } from '../src/jito/jitoExecutor';
import { JitoClient, getJitoConfig } from '../src/jito/jitoClient';
import { getRpcEndpoints } from '../src/rpc/rpcConfig';
import dotenv from 'dotenv';
import bs58 from 'bs58';

dotenv.config();

async function testJito() {
    console.log('🧪 [Jito Test] Starting Jito test...\n');

    // Check Jito config
    const jitoConfig = getJitoConfig();
    if (!jitoConfig.authKeypair) {
        console.error('❌ JITO_AUTH_KEYPAIR_PATH not set; gRPC auth keypair is required for this test');
        process.exit(1);
    }
    console.log('✅ Jito is enabled');
    console.log(`   Block Engine: ${jitoConfig.blockEngineUrl}`);
    console.log(`   gRPC URL: ${jitoConfig.grpcUrl}`);
    console.log(`   Tip Percentage: ${jitoConfig.tipPercentage}%`);
    console.log(`   Auth Keypair: ${jitoConfig.authKeypair.publicKey.toString()}\n`);

    // Get RPC connection
    const rpcEndpoints = getRpcEndpoints();
    const connection = new Connection(rpcEndpoints.execute, 'confirmed');
    console.log(`🌐 Using RPC: ${new URL(rpcEndpoints.execute).host}\n`);

    // Get payer keypair
    const privateKeyBase58 = process.env.PRIVATE_KEY_BASE58;
    if (!privateKeyBase58) {
        throw new Error('PRIVATE_KEY_BASE58 not found in environment');
    }
    const payer = Keypair.fromSecretKey(bs58.decode(privateKeyBase58));
    console.log(`👛 Payer: ${payer.publicKey.toString()}`);

    // Check balance
    const balance = await connection.getBalance(payer.publicKey);
    console.log(`💰 Balance: ${balance / 1e9} SOL (${balance} lamports)\n`);

    if (balance < 1e8) {
        console.warn('⚠️  Low balance! Need at least 0.1 SOL for testing');
    }

    // Create a simple test transaction: transfer 0.001 SOL to ourselves
    // This is a safe transaction that will succeed if Jito works
    const testAmountLamports = 1_000_000; // 0.001 SOL
    console.log(`📝 Creating test transaction: transfer ${testAmountLamports / 1e9} SOL to self...`);

    const testInstruction = SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: payer.publicKey, // Transfer to self (safe, no loss)
        lamports: testAmountLamports,
    });

    // Create Jito executor
    const jitoExecutor = new JitoExecutor(connection);
    const jitoClient = new JitoClient(jitoConfig);

    // Execute via Jito
    console.log('\n📦 Sending bundle to Jito...\n');
    console.log('💡 Tip: Set DEBUG_JITO=true to see detailed API logs\n');
    
    try {
        const result = await jitoExecutor.executeWithJito({
            connection,
            payer,
            instructions: [testInstruction],
            addressLookupTables: [],
            expectedProfitLamports: 1000000, // Fake profit for tip calculation
        });

        console.log('\n✅ Bundle submitted successfully!');
        console.log(`   Bundle ID: ${result.bundleId}`);
        console.log(`   Tip Amount: ${result.tipLamports} lamports (${result.tipLamports / 1e9} SOL)`);
        console.log(`   Signature: ${result.signature}`);
        
        // Show Jito explorer link
        const explorerUrl = `https://jito.wtf/bundle/${result.bundleId}`;
        console.log(`\n🔗 Check bundle on Jito Explorer:`);
        console.log(`   ${explorerUrl}`);
        console.log(`\n⚠️  Note: If bundle shows "No such page exists", it means:`);
        console.log(`   - Bundle was rejected by Jito (invalid format, simulation failed, etc.)`);
        console.log(`   - Bundle ID might be incorrect`);
        console.log(`   - API might have returned an error that was misinterpreted\n`);

        // Check bundle status
        console.log('🔍 Checking bundle status...\n');
        await checkBundleStatus(jitoClient, result.bundleId, connection);

    } catch (error: any) {
        console.error('\n❌ Error sending bundle:', error.message);
        console.error(error.stack);
        process.exit(1);
    } finally {
        jitoExecutor.close();
    }
}

async function checkBundleStatus(
    jitoClient: JitoClient,
    bundleId: string,
    connection: Connection
) {
    const maxChecks = 30; // Check for 30 seconds
    let checkCount = 0;

    while (checkCount < maxChecks) {
        checkCount++;
        const status = await jitoClient.getBundleStatus(bundleId);

        if (status) {
            console.log(`[${checkCount}/${maxChecks}] Bundle status:`, {
                confirmation_status: status.confirmation_status || 'pending',
                err: status.err || null,
                transactions: status.transactions || [],
            });

            if (status.confirmation_status === 'confirmed' || status.confirmation_status === 'finalized') {
                console.log('\n✅ Bundle confirmed!');
                if (status.transactions && status.transactions.length > 0) {
                    const txSig = status.transactions[0];
                    console.log(`   Transaction signature: ${txSig}`);
                    
                    // Try to get transaction details from RPC
                    try {
                        const tx = await connection.getTransaction(txSig, {
                            commitment: 'confirmed',
                            maxSupportedTransactionVersion: 0,
                        });
                        if (tx) {
                            console.log(`   ✅ Transaction found on-chain!`);
                            console.log(`   Block time: ${tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : 'N/A'}`);
                            console.log(`   Slot: ${tx.slot}`);
                        }
                    } catch (e: any) {
                        console.log(`   ⚠️  Could not fetch transaction details: ${e.message}`);
                    }
                }
                return;
            }

            if (status.err) {
                console.log('\n❌ Bundle failed:', JSON.stringify(status.err));
                return;
            }
        } else {
            console.log(`[${checkCount}/${maxChecks}] No status yet (bundle might be expired or not processed)...`);
        }

        // Wait 1 second before next check
        await new Promise(resolve => setTimeout(resolve, 1000));
    }

    console.log('\n⏱️  Timeout waiting for bundle confirmation');
    console.log('   Note: Bundle might still be processing. Check Jito explorer or try again later.');
}

// Run test
testJito()
    .then(() => {
        console.log('\n✨ Test completed');
        process.exit(0);
    })
    .catch((error) => {
        console.error('\n💥 Test failed:', error);
        process.exit(1);
    });
