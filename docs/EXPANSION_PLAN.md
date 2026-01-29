# План розширення: менш конкурентні маршрути

## Поточний стан

```
Пули: 552 (всі мають WSOL)
Маршрути: 58 (тільки cross-DEX)
Фільтр TVL: $50,000
Конкуренція: ВИСОКА (мажорні пари)
```

## Ціль

```
Пули: 1500+ (включаючи non-WSOL)
Маршрути: 500+ (cross-DEX + same-DEX + 3-hop)
Фільтр TVL: $10,000-20,000
Конкуренція: НИЖЧА (менш популярні пари)
```

---

## 1. Same-DEX Routes (найпростіше)

### Що це дає
- Арбітраж між пулами ОДНОГО DEX (різні fee tiers, CLMM vs AMM)
- Приклад: Raydium AMM (WSOL-USDC) → Raydium CLMM (USDC-WSOL)
- Менше конкуренції, бо багато ботів фокусуються на cross-DEX

### Зміни в коді

**Файл: `src/scanner/routes.ts`**

Поточний код (рядок ~189):
```typescript
if (hop1.adapter.name === hop2.adapter.name) continue;
```

Зміна - додати конфіг:
```typescript
const ALLOW_SAME_DEX = parseBoolEnv(process.env.ALLOW_SAME_DEX, false);

// В циклі генерації 2-hop:
if (!ALLOW_SAME_DEX && hop1.adapter.name === hop2.adapter.name) continue;

// Але ЗАВЖДИ перевіряти що пули різні:
if (hop1.pool.id === hop2.pool.id) continue;

// І бажано різні типи пулів для same-DEX:
if (hop1.adapter.name === hop2.adapter.name) {
    if (hop1.pool.type === hop2.pool.type) continue; // Skip same type
}
```

**Файл: `.env`**
```bash
ALLOW_SAME_DEX=true
```

### Очікуваний результат
- Маршрути: 58 → ~150-200
- Нові комбінації: Raydium AMM↔CLMM, Raydium AMM↔CPMM, тощо

---

## 2. Менш популярні пари (зниження TVL фільтра)

### Що це дає
- Більше пулів з меншою ліквідністю
- Менша конкуренція (великі боти ігнорують малі пули)
- Більший price impact, але й більші дисбаланси

### Зміни

**Файл: `.env`**
```bash
# Було
FILTER_MIN_TVL=50000

# Стало (обережно, поступово)
FILTER_MIN_TVL=20000  # Перший крок
# FILTER_MIN_TVL=10000  # Агресивніше
```

### Ризики
- Більше пулів = більше RPC навантаження
- Малі пули можуть мати проблеми з ліквідністю
- Потрібно тестувати поступово

### Рекомендація
```bash
# Окремий ліміт для 3-hop (менш ліквідні ОК)
THREE_HOP_MIN_POOL_TVL=10000

# Основний ліміт залишити вище
FILTER_MIN_TVL=20000
```

---

## 3. Non-WSOL пули (для 3-hop)

### Проблема
Зараз всі 552 пули мають WSOL. Для 3-hop потрібні пули типу:
- USDC ↔ BTC
- USDC ↔ ETH
- USDT ↔ USDC

### Зміни в pool loaders

**Файл: `src/raydium/raydiumPoolsLoader.ts`**

Поточний код:
```typescript
// Filter by base token - only pools that contain BASE_TOKEN
if (mintA !== BASE_TOKEN && mintB !== BASE_TOKEN) {
    return false;
}
```

Зміна - додати whitelist "bridge" токенів:
```typescript
const BASE_TOKEN = process.env.BASE_ADDRESS_TOKEN || 'So11111111111111111111111111111111111111112';
const BRIDGE_TOKENS = new Set([
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
    '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', // WETH
    '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', // WBTC
    'mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So',  // mSOL
    'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', // jitoSOL
    'bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1',  // bSOL
]);

function poolPassesFilter(pool: any): boolean {
    const mintA = pool.mintA?.address || pool.mintA;
    const mintB = pool.mintB?.address || pool.mintB;

    // Include if contains BASE_TOKEN
    if (mintA === BASE_TOKEN || mintB === BASE_TOKEN) {
        return true;
    }

    // Include if BOTH tokens are bridge tokens (for 3-hop middle pools)
    if (BRIDGE_TOKENS.has(mintA) && BRIDGE_TOKENS.has(mintB)) {
        return true;
    }

    return false;
}
```

**Аналогічно для:**
- `src/orca/orcaPoolsLoader.ts`
- `src/meteora/meteoraPoolsLoader.ts`

### Додати ENV змінну

**Файл: `.env`**
```bash
# Bridge tokens for 3-hop (comma-separated)
BRIDGE_TOKENS=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v,Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB
```

### Очікуваний результат
- Нові пули: USDC-USDT, USDC-mSOL, USDT-WETH, тощо
- 3-hop маршрути стануть можливими

---

## 4. Whitelist трикутники (3-hop)

### Концепція
Замість генерувати ВСІ можливі 3-hop (комбінаторний вибух), використовуємо whitelist перевірених трикутників.

### Зміни

**Файл: `src/scanner/routes.ts`**

Додати:
```typescript
// Whitelist of proven triangles (via, mid tokens)
const THREE_HOP_TRIANGLES = [
    { via: 'USDC', mid: 'USDT' },
    { via: 'USDC', mid: 'mSOL' },
    { via: 'USDC', mid: 'jitoSOL' },
    { via: 'USDT', mid: 'USDC' },
    { via: 'mSOL', mid: 'USDC' },
    { via: 'mSOL', mid: 'jitoSOL' },
    // Додавати нові по мірі знаходження
];

// В генерації 3-hop:
const viaSymbol = tokenMetaByAddress.get(via)?.symbol?.toUpperCase();
const midSymbol = tokenMetaByAddress.get(mid)?.symbol?.toUpperCase();

const isWhitelisted = THREE_HOP_TRIANGLES.some(t =>
    t.via === viaSymbol && t.mid === midSymbol
);

if (!isWhitelisted) continue;
```

**Файл: `.env`**
```bash
THREE_HOP_ENABLED=true
THREE_HOP_WHITELIST_ONLY=true
THREE_HOP_TRIANGLES=USDC-USDT,USDC-mSOL,USDC-jitoSOL,mSOL-jitoSOL
```

---

## 5. Fee tier арбітраж (advanced)

### Концепція
На Raydium CLMM та Orca є пули з різними fee tiers для однакової пари:
- WSOL-USDC 0.01% fee
- WSOL-USDC 0.05% fee
- WSOL-USDC 0.30% fee

Арбітраж між ними коли ціни розходяться.

### Зміни

**Файл: `src/scanner/routes.ts`**

```typescript
// Allow same pair, different fee tier
if (hop1.pool.id === hop2.pool.id) continue; // Different pools

const samePair = (
    hop1.pool.tokenA.address === hop2.pool.tokenA.address &&
    hop1.pool.tokenB.address === hop2.pool.tokenB.address
) || (
    hop1.pool.tokenA.address === hop2.pool.tokenB.address &&
    hop1.pool.tokenB.address === hop2.pool.tokenA.address
);

if (samePair) {
    // Same pair - allow only if different fee tier or pool type
    const fee1 = hop1.pool.feeRate || hop1.pool.feeBps || 0;
    const fee2 = hop2.pool.feeRate || hop2.pool.feeBps || 0;
    if (fee1 === fee2 && hop1.pool.type === hop2.pool.type) continue;
}
```

---

## Порядок імплементації

### Фаза 1: Quick wins (1 день)
1. ✅ `ALLOW_SAME_DEX=true` - same-DEX routes
2. ✅ Знизити `FILTER_MIN_TVL=20000`
3. ✅ Тестувати 1-2 години, збирати метрики

### Фаза 2: Bridge tokens (2-3 дні)
1. Додати BRIDGE_TOKENS до pool loaders
2. Оновити pool cache
3. Включити 3-hop з whitelist трикутниками
4. Тестувати

### Фаза 3: Fee tier арбітраж (1 тиждень)
1. Розширити логіку same-pair detection
2. Додати fee tier comparison
3. Профілювати найкращі комбінації

---

## Метрики успіху

```
До:
- Маршрути: 58
- Profitable scans: 0
- Конкуренція: висока

Після Фази 1:
- Маршрути: 150-200
- Profitable scans: ?
- Конкуренція: середня

Після Фази 2:
- Маршрути: 300-500
- Profitable scans: ?
- Конкуренція: низька-середня
```

---

## Ризики

1. **Більше маршрутів = більше навантаження**
   - Мітігація: batch scanning, rate limiting

2. **Малі пули = slippage**
   - Мітігація: dynamic amount sizing

3. **Non-WSOL пули = складніша логіка**
   - Мітігація: поступове додавання

4. **3-hop = більше CU**
   - Мітігація: CU estimation, route prioritization
