# Jito Integration (Legacy / Optional)

> **Status**: Jito bundle submission is **disabled by default** (`JITO_ENABLED=false`). The current production path uses **Helius Sender**. This document explains how to re-enable Jito if needed.

## When to Use Jito

Use Jito bundles only if you want explicit bundle control and have a whitelisted searcher key. For most deployments, Sender is simpler and already dual-routes to validators + Jito.

## Configuration

Add these to your `.env` file:

```bash
# Enable Jito bundles (legacy)
JITO_ENABLED=true
HELIUS_SENDER_ENABLED=false

# Block engine + auth
JITO_BLOCK_ENGINE_URL=frankfurt.mainnet.block-engine.jito.wtf
JITO_BLOCK_ENGINE_GRPC_URL=frankfurt.mainnet.block-engine.jito.wtf:443
JITO_AUTH_KEYPAIR_PATH=/opt/solana-arb-bot/keys/jito-searcher.json

# Tip strategy
JITO_MIN_TIP_LAMPORTS=120000
JITO_TIP_PERCENTAGE=50
JITO_MAX_TIP_LAMPORTS=10000000
```

## How It Works (Jito Mode)

1. Scanner finds a profitable route
2. Executor builds swap instructions
3. Bundle created with swap + tip
4. Bundle sent to Jito block engine (private)
5. Validators process bundle
6. Atomic execution: all instructions succeed or fail together

## Tip Strategy (Legacy)

Recommended ranges:
- **Low competition**: 5,000–10,000 lamports
- **Medium**: 10,000–25,000 lamports
- **High**: 25,000–100,000 lamports

Dynamic tips (if enabled):
```
tip = clamp(expected_profit * JITO_TIP_PERCENTAGE,
            JITO_MIN_TIP_LAMPORTS,
            JITO_MAX_TIP_LAMPORTS)
```

## Troubleshooting

- **Bundle not landing**: increase `JITO_MIN_TIP_LAMPORTS`
- **UNAUTHENTICATED**: verify `JITO_AUTH_KEYPAIR_PATH` and whitelist status
- **Timeouts**: check block engine URL/region

## Resources

- https://docs.jito.wtf/
- https://www.jito.wtf/block-engine/
