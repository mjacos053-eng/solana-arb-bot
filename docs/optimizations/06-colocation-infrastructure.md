# Optimization 06: Colocation & Infrastructure

## Priority: HIGH
## Complexity: DevOps (ongoing)
## Expected Impact: 50-100ms → 5-20ms latency

---

## Problem

Current setup likely runs on a general-purpose server, possibly far from Solana validators. Network latency adds 50-200ms to every operation:
- RPC calls
- Transaction submission
- Websocket updates

For MEV, this delay means lost opportunities.

## Goal

Deploy infrastructure as close as possible to Solana validators and RPC nodes to minimize latency.

---

## Technical Specification

### 1. Validator Geography

Solana validators are concentrated in specific data centers:

| Region | Data Centers | Validator % |
|--------|--------------|-------------|
| **Frankfurt, Germany** | Equinix FR5, Hetzner | ~25% |
| **Amsterdam, Netherlands** | Equinix AM5 | ~15% |
| **New York, USA** | Equinix NY5 | ~20% |
| **Tokyo, Japan** | Equinix TY1 | ~10% |
| **Singapore** | Equinix SG1 | ~5% |

**Recommendation**: Frankfurt or Amsterdam for European presence, NY for US.

### 2. Recommended Providers

#### Tier 1: Bare Metal (Best Performance)

```
Provider: Hetzner (Frankfurt)
Server: AX102 or similar
- AMD EPYC / Intel Xeon
- 128GB+ RAM
- NVMe SSD
- 1Gbps+ connection
Price: €100-200/month

Provider: OVH (Frankfurt/Amsterdam)
Server: Advance series
Price: €150-300/month

Provider: Vultr Bare Metal
Locations: Frankfurt, Amsterdam, New York
Price: $120-300/month
```

#### Tier 2: High-Performance VPS

```
Provider: Latitude.sh
- Bare metal in Equinix
- Direct peering
Price: $200-500/month

Provider: Hetzner Cloud
Server: CCX53 or higher
- Dedicated vCPU
- 32GB+ RAM
Price: €100-150/month
```

#### Tier 3: Cloud (Higher Latency but Flexible)

```
Provider: AWS
Region: eu-central-1 (Frankfurt)
Instance: c6i.2xlarge or higher
- Dedicated host for consistency
Price: $300-500/month

Provider: GCP
Region: europe-west3 (Frankfurt)
Instance: c2-standard-8 or higher
Price: $250-400/month
```

### 3. Network Optimization

#### Kernel Tuning

```bash
# /etc/sysctl.conf

# Reduce latency
net.core.busy_read=50
net.core.busy_poll=50
net.ipv4.tcp_fastopen=3

# Increase buffer sizes
net.core.rmem_max=16777216
net.core.wmem_max=16777216
net.ipv4.tcp_rmem=4096 87380 16777216
net.ipv4.tcp_wmem=4096 65536 16777216

# Disable Nagle's algorithm (already done by default for most apps)
net.ipv4.tcp_nodelay=1

# Reduce TIME_WAIT
net.ipv4.tcp_fin_timeout=15
net.ipv4.tcp_tw_reuse=1

# Apply
sudo sysctl -p
```

#### CPU Isolation (for critical processes)

```bash
# /etc/default/grub
GRUB_CMDLINE_LINUX="isolcpus=2,3 nohz_full=2,3 rcu_nocbs=2,3"

# Update grub
sudo update-grub
sudo reboot

# Run bot on isolated CPUs
taskset -c 2,3 npm run start
```

#### Disable CPU Frequency Scaling

```bash
# Set performance governor
for cpu in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do
    echo performance | sudo tee $cpu
done

# Verify
cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_governor
```

### 4. RPC Selection

#### Helius (Recommended)
```
Endpoint: https://mainnet.helius-rpc.com/?api-key=<KEY>
Plan: Pro ($999/mo) or Business
Features:
- Staked connections (swQoS)
- Fastlane (priority delivery)
- LaserStream (gRPC streaming)
Latency: 5-20ms from Frankfurt
```

#### Triton One
```
Endpoint: Available via enterprise
Features:
- Validator-colocated nodes
- Ultra-low latency
Latency: 1-5ms (colocated)
Price: Enterprise pricing
```

#### Self-hosted RPC
```
Requirements:
- 256GB+ RAM
- NVMe SSD (2TB+)
- High bandwidth (1Gbps+)
- Significant DevOps effort

Benefits:
- No rate limits
- Full control
- Lowest latency (if colocated)
```

### 5. Latency Testing

```bash
# Install latency testing tools
sudo apt install mtr hping3

# Test RPC latency
time curl -s -X POST -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"getSlot"}' \
  https://mainnet.helius-rpc.com/?api-key=<KEY>

# Continuous ping
mtr -n -c 100 mainnet.helius-rpc.com

# TCP latency (more accurate than ICMP)
hping3 -c 10 -S -p 443 mainnet.helius-rpc.com
```

### 6. Monitoring Setup

```typescript
// src/monitoring/latency.ts

export async function measureRpcLatency(connection: Connection): Promise<number> {
    const start = performance.now();
    await connection.getSlot('processed');
    return performance.now() - start;
}

export async function logLatencyStats(): Promise<void> {
    const samples: number[] = [];

    for (let i = 0; i < 10; i++) {
        const latency = await measureRpcLatency(connection);
        samples.push(latency);
        await sleep(100);
    }

    const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
    const p50 = percentile(samples, 50);
    const p95 = percentile(samples, 95);

    console.log(`📡 RPC Latency: avg=${avg.toFixed(1)}ms p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms`);
}
```

---

## Implementation Steps

### Phase 1: Quick Wins (1 day)
1. [ ] Benchmark current latency
2. [ ] Apply kernel tuning
3. [ ] Ensure using Frankfurt/Amsterdam RPC endpoint

### Phase 2: Server Migration (1-2 days)
1. [ ] Provision new server in Frankfurt (Hetzner recommended)
2. [ ] Setup environment (Node.js, dependencies)
3. [ ] Deploy bot and compare latency

### Phase 3: Network Optimization (ongoing)
1. [ ] Test multiple RPC providers
2. [ ] Configure CPU isolation
3. [ ] Setup monitoring/alerts

---

## ENV Variables

```bash
# RPC endpoints (choose closest)
SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=<KEY>
EXECUTE_RPC_URL=https://mainnet.helius-rpc.com/?api-key=<KEY>

# Latency monitoring
LATENCY_LOG_INTERVAL_MS=60000
LATENCY_WARN_THRESHOLD_MS=100
```

---

## Acceptance Criteria

1. [ ] Server running in Frankfurt or Amsterdam data center
2. [ ] RPC latency < 20ms (p95)
3. [ ] Kernel tuning applied
4. [ ] Latency monitoring in place
5. [ ] Alert on latency spikes > 100ms

---

## Estimated Costs

| Component | Monthly Cost |
|-----------|--------------|
| Bare metal (Hetzner AX102) | €150 |
| Helius Pro RPC | $999 |
| Monitoring (optional) | $50 |
| **Total** | **~$1,200/mo** |

---

## Risks

- **Single point of failure**: One server goes down = no trading
- **Mitigation**:
  - Hot standby in different DC
  - Auto-failover script
  - Monitoring + alerts

- **Cost**: Infrastructure costs eat into profits
- **Mitigation**:
  - Start with cheaper options
  - Scale up as profits grow

---

## Notes

- Latency matters most for the **first** transaction after finding opportunity
- After that, it's about landing rate (covered by rebroadcast + priority fees)
- Top bots have <5ms latency by running in the same DC as validators
- Consider Jito's block engine which is optimized for MEV
