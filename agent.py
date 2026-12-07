#!/usr/bin/env python3
"""Drew Servers probe agent — dependency-free (Python 3 stdlib only).

Collects CPU / memory / disk / load / network / uptime / latency every 15 s
and POSTs them to the Cloudflare Worker ingest endpoint.

Config: /opt/probe/config.json  {"node_id": "...", "token": "...", "endpoint": "https://status.07559008.xyz/ingest"}
  Optional keys (container nodes): "cpu_mode": "cgroup" (CPU% from the
  container's own cgroup cpu.stat, % of one core), "mem_total": <bytes>
  (RAM quota, used when the cgroup has no memory.max limit), "cores": <n>
  (display core count, when the host CPU count leaks through).
State:  /opt/probe/state.json   (previous CPU + network counters, for rates)
Log:    /opt/probe/agent.log
Run:    nohup python3 /opt/probe/agent.py >> /opt/probe/agent.log 2>&1 &
        plus an @reboot cron line (see probe-panel-notes.md).
"""
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.request

BASE = '/opt/probe'
CONFIG = os.path.join(BASE, 'config.json')
STATE = os.path.join(BASE, 'state.json')
LOG = os.path.join(BASE, 'agent.log')
INTERVAL = 15

# Latency targets: (label, ipv4, ipv6). Pure-IPv6 nodes fall back to v6.
TARGETS = [
    ('Cloudflare', '1.1.1.1', '2606:4700:4700::1111'),
    ('Google', '8.8.8.8', '2001:4860:4860::8888'),
    ('Quad9', '9.9.9.9', '2620:fe::fe'),
]


def log(msg):
    line = time.strftime('%Y-%m-%d %H:%M:%S') + ' ' + str(msg)
    try:
        with open(LOG, 'a') as f:
            f.write(line + '\n')
    except Exception:
        pass


def read_cpu():
    with open('/proc/stat') as f:
        for line in f:
            if line.startswith('cpu '):
                parts = [int(x) for x in line.split()[1:]]
                total = sum(parts)
                idle = parts[3] + (parts[4] if len(parts) > 4 else 0)
                return total, idle
    return 0, 0


def read_cpu_cgroup():
    """Container's own CPU usage (microseconds) from cgroup v2 cpu.stat."""
    try:
        with open('/sys/fs/cgroup/cpu.stat') as f:
            for line in f:
                if line.startswith('usage_usec'):
                    return int(line.split()[1])
    except Exception:
        pass
    return None


def read_mem(cfg=None):
    total = avail = 0
    with open('/proc/meminfo') as f:
        for line in f:
            if line.startswith('MemTotal:'):
                total = int(line.split()[1]) * 1024
            elif line.startswith('MemAvailable:'):
                avail = int(line.split()[1]) * 1024
    used = total - avail
    # Containers (LXC/Alpine): /proc/meminfo is host-scale. Prefer the
    # container's own cgroup usage; total from cgroup limit, else from the
    # per-node config mem_total (bytes), else host MemTotal.
    try:
        with open('/sys/fs/cgroup/memory.current') as f:
            used = int(f.read().strip())
        try:
            with open('/sys/fs/cgroup/memory.max') as f:
                mx = f.read().strip()
            if mx != 'max':
                total = int(mx)
            elif cfg and cfg.get('mem_total'):
                total = int(cfg['mem_total'])
        except Exception:
            pass
    except Exception:
        pass
    return used, total


def read_net():
    rx = tx = 0
    with open('/proc/net/dev') as f:
        for line in f:
            if ':' not in line:
                continue
            iface, rest = line.split(':', 1)
            if iface.strip() == 'lo':
                continue
            fields = rest.split()
            if len(fields) >= 16:
                rx += int(fields[0])
                tx += int(fields[8])
    return rx, tx


def read_uptime():
    with open('/proc/uptime') as f:
        return int(float(f.read().split()[0]))
    return 0


def read_os():
    pretty = ''
    try:
        with open('/etc/os-release') as f:
            for line in f:
                if line.startswith('PRETTY_NAME='):
                    pretty = line.split('=', 1)[1].strip().strip('"')
                    break
    except Exception:
        pass
    return pretty or platform.system()


def ping_once(target):
    """Returns (avg_ms or None, loss_percent)."""
    try:
        p = subprocess.run(
            ['ping', '-c', '3', '-W', '2', '-i', '0.2', target],
            capture_output=True, text=True, timeout=10)
        out = p.stdout or ''
        loss = 100.0
        m = re.search(r'(\d+(?:\.\d+)?)% packet loss', out)
        if m:
            loss = float(m.group(1))
        m = re.search(r'rtt min/avg/max/mdev = [\d.]+/([\d.]+)/', out)
        if not m:
            # BusyBox (Alpine) format: "round-trip min/avg/max = 1.2/2.3/3.4 ms"
            m = re.search(r'round-trip min/avg/max = [\d.]+/([\d.]+)/', out)
        if m:
            return float(m.group(1)), loss
        return None, loss
    except Exception:
        return None, 100.0


def has_ipv4():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('8.8.8.8', 80))
        s.close()
        return True
    except Exception:
        return False


def measure_latency():
    v4 = has_ipv4()
    results = []
    for label, v4addr, v6addr in TARGETS:
        addr = v4addr if v4 else v6addr
        ms, loss = ping_once(addr)
        if ms is None and v4:
            # IPv4 target unreachable: try the IPv6 one before giving up
            ms, loss = ping_once(v6addr)
        if ms is None:
            # ICMP blocked (e.g. proot sandbox on Altare): fall back to
            # TCP connect time to port 443 as a latency estimate.
            ms = tcp_latency(addr, 443)
            if ms is not None:
                loss = 0.0
        results.append({'label': label, 'ms': ms, 'loss': loss})
    return results


def tcp_latency(host, port, timeout=3.0):
    """Time a TCP connect (ms) or None. No raw sockets needed."""
    import socket as _socket
    t0 = time.time()
    try:
        s = _socket.create_connection((host, port), timeout=timeout)
        s.close()
        return round((time.time() - t0) * 1000.0, 2)
    except Exception:
        return None


def collect(prev, cfg=None):
    now = time.time()
    cpu_pct = 0.0
    state = {'ts': now}
    if cfg and cfg.get('cpu_mode') == 'cgroup':
        # Percent of a single CPU core, from the container's own usage.
        cur = read_cpu_cgroup()
        if cur is not None:
            state['cpu_usage'] = cur
            if prev and 'cpu_usage' in prev:
                dt_us = (now - prev['ts']) * 1000000.0
                if dt_us > 0:
                    cpu_pct = max(0.0, min(100.0, 100.0 * (cur - prev['cpu_usage']) / dt_us))
    else:
        cpu_total, cpu_idle = read_cpu()
        state['cpu_total'] = cpu_total
        state['cpu_idle'] = cpu_idle
        if prev and 'cpu_total' in prev:
            dt = now - prev['ts']
            if dt > 0:
                d_total = cpu_total - prev['cpu_total']
                d_idle = cpu_idle - prev['cpu_idle']
                if d_total > 0:
                    cpu_pct = max(0.0, min(100.0, 100.0 * (1.0 - d_idle / d_total)))
    rx, tx = read_net()
    state['rx'] = rx
    state['tx'] = tx
    mem_used, mem_total = read_mem(cfg)
    disk = shutil.disk_usage('/')
    rx_rate = tx_rate = 0.0
    if prev:
        dt = now - prev['ts']
        if dt > 0:
            rx_rate = max(0.0, (rx - prev['rx']) / dt)
            tx_rate = max(0.0, (tx - prev['tx']) / dt)
    try:
        with open(STATE, 'w') as f:
            json.dump(state, f)
    except Exception:
        pass
    try:
        load = list(os.getloadavg())
    except Exception:
        load = [0.0, 0.0, 0.0]
    return {
        'cpu': round(cpu_pct, 2),
        'mem_used': mem_used, 'mem_total': mem_total,
        'disk_used': disk.used, 'disk_total': disk.total,
        'load': [round(x, 2) for x in load],
        'rx_rate': round(rx_rate, 1), 'tx_rate': round(tx_rate, 1),
        'rx_total': rx, 'tx_total': tx,
        'uptime': read_uptime(),
        'os': read_os(),
        'cores': int(cfg['cores']) if cfg and cfg.get('cores') else (os.cpu_count() or 0),
        'hostname': socket.gethostname(),
        'lat': measure_latency(),
    }


def post(cfg, payload):
    payload['node_id'] = cfg['node_id']
    data = json.dumps(payload).encode()
    req = urllib.request.Request(cfg['endpoint'], data=data, method='POST')
    req.add_header('Content-Type', 'application/json')
    req.add_header('X-Probe-Token', cfg['token'])
    # Cloudflare Bot Fight Mode returns 403 for the default Python-urllib
    # user-agent; use a browser-style UA (real auth is the per-node token).
    req.add_header('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) DrewServers-Probe/1.0 Chrome/120.0.0.0 Safari/537.36')
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status, r.read().decode(errors='replace')


def main():
    with open(CONFIG) as f:
        cfg = json.load(f)
    prev = None
    try:
        with open(STATE) as f:
            prev = json.load(f)
    except Exception:
        prev = None
    log('probe agent starting for node ' + cfg.get('node_id', '?'))
    while True:
        t0 = time.time()
        try:
            payload = collect(prev, cfg)
            try:
                with open(STATE) as f:
                    prev = json.load(f)
            except Exception:
                pass
            status, body = post(cfg, payload)
            if status != 200:
                log('ingest HTTP ' + str(status) + ' ' + body[:200])
        except Exception as e:
            log('error: ' + repr(e))
        dt = time.time() - t0
        time.sleep(max(1.0, INTERVAL - dt))


if __name__ == '__main__':
    main()
