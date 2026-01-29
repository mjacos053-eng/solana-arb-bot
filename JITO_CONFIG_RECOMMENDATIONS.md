# Submission Configuration Recommendations

> **Current default**: Helius Sender + priority fees. Jito bundle submission is **disabled** (`JITO_ENABLED=false`) and kept as a legacy option.

## ✅ Рекомендовані налаштування для Helius Sender (production)

Helius Sender вимагає tip + priority fee + `skipPreflight=true`.

```bash
HELIUS_SENDER_ENABLED=true
HELIUS_SENDER_URL=http://fra-sender.helius-rpc.com/fast
HELIUS_SENDER_MIN_TIP_LAMPORTS=200000  # 0.0002 SOL мінімум (prod)

EXECUTION_DYNAMIC_PRIORITY_FEE=true
PRIORITY_FEE_MICROLAMPORTS=100000      # fallback, якщо API недоступний
COMPUTE_UNIT_LIMIT=1400000
EXECUTION_DYNAMIC_COMPUTE_UNITS=true
SKIP_PREFLIGHT=true

MIN_PROFIT_LAMPORTS=50000
EXECUTION_FEE_BUFFER_LAMPORTS=0
```

### Формула мінімального профіту
```
TotalThreshold = MIN_PROFIT_LAMPORTS + Base Fee + Priority Fee + Sender Tip + Buffer
```

> Priority fee використовується **з Sender** (на відміну від Jito bundles, де fee може ігноруватись).

## ⚠️ Legacy: Jito bundles (якщо захочеш увімкнути)

Jito інтеграція лишилась у коді, але за замовчуванням вимкнена.
Якщо потрібно, увімкни її **замість** Sender:

```bash
JITO_ENABLED=true
HELIUS_SENDER_ENABLED=false

JITO_BLOCK_ENGINE_URL=frankfurt.mainnet.block-engine.jito.wtf
JITO_BLOCK_ENGINE_GRPC_URL=frankfurt.mainnet.block-engine.jito.wtf:443
JITO_AUTH_KEYPAIR_PATH=/opt/solana-arb-bot/keys/jito-searcher.json

JITO_MIN_TIP_LAMPORTS=120000
JITO_TIP_PERCENTAGE=50
```

### Формула для Jito
```
TotalThreshold = MIN_PROFIT_LAMPORTS + Base Fee + Jito Tip + Buffer
```

## Моніторинг та адаптація

### Метрики:
1. **Landing rate** (submitted vs confirmed)
2. **Confirmation latency**
3. **Net profit vs fees**

### Підказки:
- Якщо багато not-landed — піднімай tip або priority fee.
- Якщо trades рідкі — знижуй фільтри або MIN_PROFIT.
