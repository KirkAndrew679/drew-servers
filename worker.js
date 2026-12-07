// Drew Servers — self-built VPS probe panel (Cloudflare Worker + D1)
// Read-only dashboard. No remote terminal, no remote exec, no admin API.
// Secrets are Worker secrets (PROBE_TOKEN_*), never in this source.

var NODES = {
  greencloud: { name: 'GreenCloud-Chicago', short: 'GreenCloud', country: 'US', countryName: 'United States', flag: '🇺🇸', city: 'Chicago', lat: 41.88, lon: -87.63, quotaGb: 2222, expiry: '2027-11-30', os: 'Ubuntu 22.04', cores: 2 },
  voyra: { name: 'Voyra-LA', short: 'Voyra', country: 'US', countryName: 'United States', flag: '🇺🇸', city: 'Los Angeles', lat: 34.05, lon: -118.24, quotaGb: 1024, expiry: '2027-11-26', os: 'Ubuntu 22.04', cores: 1 },
  neoheberg: { name: 'NeoHeberg-Paris', short: 'NeoHeberg', country: 'FR', countryName: 'France', flag: '🇫🇷', city: 'Paris', lat: 48.86, lon: 2.35, quotaGb: 250, expiry: '2027-01-01', os: 'Debian 13', cores: 1 },
  altare: { name: 'Altare-Singapore', short: 'Altare', country: 'SG', countryName: 'Singapore', flag: '🇸🇬', city: 'Singapore', lat: 1.35, lon: 103.82, quotaGb: null, expiry: null, os: 'Ubuntu 24.04', cores: 2 },
  v6hk: { name: 'HK-V6', short: 'HK-V6', country: 'HK', countryName: 'Hong Kong', flag: '🇭🇰', city: 'Hong Kong', lat: 22.32, lon: 114.17, quotaGb: 1000, expiry: '2027-01-06', os: 'Alpine Linux 3.24', cores: 1 }
};

var TOKEN_ENV = { greencloud: 'PROBE_TOKEN_GREEN', voyra: 'PROBE_TOKEN_VOYRA', neoheberg: 'PROBE_TOKEN_NEO', altare: 'PROBE_TOKEN_ALT', v6hk: 'PROBE_TOKEN_HK' };
var NL = String.fromCharCode(10);
var ONLINE_AFTER_S = 60;
var PRUNE_AFTER_S = 30 * 24 * 3600;

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

function num(v, d) { var n = Number(v); if (!isFinite(n)) { return d || 0; } return n; }

async function handleIngest(request, env) {
  var body;
  try { body = await request.json(); } catch (e) { return json({ ok: false, error: 'bad json' }, 400); }
  var id = body.node_id;
  if (!id || !NODES[id]) { return json({ ok: false, error: 'unknown node' }, 400); }
  var want = env[TOKEN_ENV[id]];
  var got = request.headers.get('x-probe-token') || '';
  if (!want || got !== want) { return json({ ok: false, error: 'unauthorized' }, 401); }
  var now = Math.floor(Date.now() / 1000);
  var cfg = NODES[id];
  var lat = [];
  if (body.lat && body.lat.length) {
    for (var i = 0; i < body.lat.length; i++) {
      var L = body.lat[i];
      lat.push({ label: String(L.label || ''), ms: L.ms === null || L.ms === undefined ? null : num(L.ms), loss: num(L.loss, 0) });
    }
  }
  var rxTotal = num(body.rx_total);
  var txTotal = num(body.tx_total);
  var row = await env.DB.prepare('SELECT baseline_rx, baseline_tx FROM nodes WHERE id = ?').bind(id).first();
  if (!row) {
    await env.DB.prepare(
      'INSERT INTO nodes (id,name,country,country_name,city,lat,lon,quota_gb,expiry,baseline_rx,baseline_tx,first_seen,last_seen) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
    ).bind(id, cfg.name, cfg.country, cfg.countryName, cfg.city, cfg.lat, cfg.lon, cfg.quotaGb, cfg.expiry, rxTotal, txTotal, now, now).run();
  } else {
    await env.DB.prepare('UPDATE nodes SET last_seen = ? WHERE id = ?').bind(now, id).run();
  }
  var load = body.load || [0, 0, 0];
  await env.DB.prepare(
    'INSERT INTO reports (node_id,ts,cpu,mem_used,mem_total,disk_used,disk_total,load1,load5,load15,rx_rate,tx_rate,rx_total,tx_total,uptime,os,cores,lat) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  ).bind(id, now, num(body.cpu), num(body.mem_used), num(body.mem_total), num(body.disk_used), num(body.disk_total),
    num(load[0]), num(load[1]), num(load[2]), num(body.rx_rate), num(body.tx_rate), rxTotal, txTotal,
    num(body.uptime), String(body.os || cfg.os), num(body.cores, cfg.cores), JSON.stringify(lat)).run();
  if (Math.random() < 0.02) {
    await env.DB.prepare('DELETE FROM reports WHERE ts < ?').bind(now - PRUNE_AFTER_S).run();
  }
  return json({ ok: true });
}

async function handleApi(env) {
  var now = Math.floor(Date.now() / 1000);
  var nodeRows = await env.DB.prepare('SELECT * FROM nodes').all();
  var nodes = [];
  var monthDown = 0, monthUp = 0, totalDown = 0, totalUp = 0;
  var topCpu = null, nextExpiry = null;
  var byId = {};
  for (var i = 0; i < nodeRows.results.length; i++) { byId[nodeRows.results[i].id] = nodeRows.results[i]; }
  var ids = Object.keys(NODES);
  for (var k = 0; k < ids.length; k++) {
    var id = ids[k];
    var cfg = NODES[id];
    var rep = await env.DB.prepare('SELECT * FROM reports WHERE node_id = ? ORDER BY ts DESC LIMIT 1').bind(id).first();
    var base = byId[id];
    var online = false, lastSeen = base ? base.last_seen : 0;
    if (rep && (now - rep.ts) < ONLINE_AFTER_S) { online = true; }
    var rxMonth = 0, txMonth = 0;
    if (rep && base && base.baseline_rx !== null) {
      rxMonth = Math.max(0, rep.rx_total - base.baseline_rx);
      txMonth = Math.max(0, rep.tx_total - base.baseline_tx);
    }
    monthDown += rxMonth; monthUp += txMonth;
    totalDown += rxMonth; totalUp += txMonth;
    var lat = [];
    try { lat = rep && rep.lat ? JSON.parse(rep.lat) : []; } catch (e) { lat = []; }
    var node = {
      id: id, name: cfg.name, short: cfg.short, country: cfg.country, countryName: cfg.countryName,
      flag: cfg.flag, city: cfg.city, lat: cfg.lat, lon: cfg.lon, quotaGb: cfg.quotaGb, expiry: cfg.expiry,
      online: online, lastSeen: lastSeen,
      cpu: rep ? num(rep.cpu) : 0, memUsed: rep ? num(rep.mem_used) : 0, memTotal: rep ? num(rep.mem_total) : 0,
      diskUsed: rep ? num(rep.disk_used) : 0, diskTotal: rep ? num(rep.disk_total) : 0,
      load: rep ? [num(rep.load1), num(rep.load5), num(rep.load15)] : [0, 0, 0],
      rxRate: rep ? num(rep.rx_rate) : 0, txRate: rep ? num(rep.tx_rate) : 0,
      rxTotal: rep ? num(rep.rx_total) : 0, txTotal: rep ? num(rep.tx_total) : 0,
      rxMonth: rxMonth, txMonth: txMonth,
      uptime: rep ? num(rep.uptime) : 0, os: rep ? rep.os : cfg.os, cores: rep ? num(rep.cores, cfg.cores) : cfg.cores,
      latency: lat
    };
    if (online && (!topCpu || node.cpu > topCpu.cpu)) { topCpu = { name: node.name, cpu: node.cpu }; }
    if (cfg.expiry && (!nextExpiry || cfg.expiry < nextExpiry.date)) { nextExpiry = { date: cfg.expiry, name: node.name }; }
    nodes.push(node);
  }
  var onlineCount = 0;
  for (var m = 0; m < nodes.length; m++) { if (nodes[m].online) { onlineCount++; } }
  var series = await env.DB.prepare(
    'SELECT CAST(ts/15 AS INTEGER)*15 AS b, SUM(rx_rate) AS d, SUM(tx_rate) AS u FROM reports WHERE ts > ? GROUP BY b ORDER BY b ASC LIMIT 60'
  ).bind(now - 600).all();
  var t = [], down = [], up = [];
  for (var s = 0; s < series.results.length; s++) {
    t.push(series.results[s].b); down.push(num(series.results[s].d)); up.push(num(series.results[s].u));
  }
  return json({
    now: now, online: onlineCount, total: nodes.length,
    month: { down: monthDown, up: monthUp }, totals: { down: totalDown, up: totalUp },
    topCpu: topCpu, nextExpiry: nextExpiry, nodes: nodes,
    series: { t: t, down: down, up: up }, since: 'Dec 6, 2026'
  });
}

var HTML_LINES = [
'<!DOCTYPE html>',
'<html lang="en" data-theme="light">',
'<head>',
'<meta charset="utf-8">',
'<meta name="viewport" content="width=device-width, initial-scale=1">',
'<title>Drew Servers</title>',
'<style>',
':root{--bg:#f6f2e9;--card:#fffdf7;--ink:#211d18;--muted:#8b8478;--faint:#b7b0a1;--line:#e8e2d3;--green:#3f9e4d;--greenbg:#e6f3e8;--blue:#4a7ebb;--orange:#d07a2d;--red:#c23b2a;--amber:#b98a1d;--shadow:0 1px 3px rgba(60,50,30,.07),0 4px 14px rgba(60,50,30,.05)}',
'[data-theme="dark"]{--bg:#191713;--card:#23201b;--ink:#ece7db;--muted:#9a917f;--faint:#6f675a;--line:#38332a;--green:#5cb96b;--greenbg:#223626;--blue:#7ba7d9;--orange:#e0954a;--red:#e06a55;--amber:#d3a83a;--shadow:0 1px 3px rgba(0,0,0,.4)}',
'*{box-sizing:border-box;margin:0;padding:0}',
'body{background:var(--bg);color:var(--ink);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;padding:0 28px 18px}',
'a{color:inherit;text-decoration:none}',
'.topbar{max-width:1240px;margin:0 auto;height:52px;display:flex;align-items:center;gap:10px}',
'.logo{display:flex;align-items:center;gap:9px;font-weight:800;font-size:19px;letter-spacing:-.02em}',
'.logo svg{width:26px;height:26px}',
'.topright{margin-left:auto;display:flex;align-items:center;gap:6px;color:var(--muted)}',
'.topright a,.topright button{display:flex;align-items:center;gap:6px;background:none;border:0;color:var(--muted);font-size:14px;cursor:pointer;padding:8px 9px;border-radius:9px}',
'.topright a:hover,.topright button:hover{background:var(--card);color:var(--ink)}',
'.vdiv{width:1px;height:20px;background:var(--line)}',
'.wrap{max-width:1240px;margin:0 auto}',
'.hero{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;padding:10px 0 2px}',
'.pill{display:inline-flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:8px 16px;font-size:15px;font-weight:600;box-shadow:var(--shadow)}',
'.dot{width:9px;height:9px;border-radius:50%;background:var(--green);display:inline-block}',
'.topcpu{margin-left:16px;color:var(--muted);font-size:15px}',
'.topcpu b{color:var(--ink);font-weight:700}',
'.live{margin-top:12px;display:flex;gap:32px;flex-wrap:wrap}',
'.live .lab{font-size:14px;color:var(--muted);display:flex;align-items:center;gap:6px}',
'.live .lab .arr{font-size:16px}',
'.live .num{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:46px;font-weight:700;letter-spacing:-.05em;line-height:1.05}',
'.live .num small{font-size:22px;font-weight:600;letter-spacing:0;margin-left:4px}',
'#spark{width:62%;height:48px;margin-top:8px}',
'.sparkfoot{display:flex;justify-content:space-between;color:var(--muted);font-size:13px;margin-top:2px;width:62%}',
'.legend span{margin-left:14px}',
'.sw{display:inline-block;width:16px;height:3px;border-radius:2px;vertical-align:middle;margin-right:5px}',
'.substats{display:grid;grid-template-columns:1fr 1fr;gap:20px;max-width:620px;border-top:1px solid var(--line);margin-top:12px;padding-top:10px}',
'.substats .lab{color:var(--muted);font-size:14px;margin-bottom:6px}',
'.substats .big{font-family:ui-monospace,Menlo,monospace;font-size:18px;font-weight:700}',
'.substats .big span{font-weight:500;color:var(--muted);font-size:15px}',
'.substats .small{color:var(--muted);font-size:14px;margin-top:5px}',
'.mapbox{display:flex;flex-direction:column;align-items:center;justify-content:center;transform:translateX(-10px)}',
'#map{width:440px;height:220px;max-width:100%}',
'.countrystrip{display:flex;align-items:center;gap:10px;padding:8px 0 0}',
'.mapbox .countrystrip{width:440px;max-width:100%;flex-wrap:wrap;justify-content:center}',
'.rail-lab{color:var(--muted);font-size:12.5px;font-weight:600;flex:none}',
'#chips{display:flex;gap:8px;flex-wrap:wrap;justify-content:center}',
'#chips .chip{font-size:12.5px;padding:6px 10px}',
'.chip{display:inline-flex;align-items:center;gap:7px;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:7px 13px;font-size:14px;box-shadow:var(--shadow)}',
'.chip b{font-weight:700}',
'.nodeshead{display:flex;align-items:center;gap:14px;margin:10px 0 10px;flex-wrap:wrap}',
'.nodeshead h2{font-size:19px;font-weight:700}',
'.nodeshead h2 span{color:var(--muted);font-weight:500;font-size:17px;margin-left:4px}',
'.tabs{display:flex;gap:4px;background:var(--card);border:1px solid var(--line);border-radius:999px;padding:4px}',
'.tabs button{border:0;background:none;padding:7px 14px;border-radius:999px;font-size:14px;color:var(--muted);cursor:pointer}',
'.tabs button.on{background:var(--bg);color:var(--ink);font-weight:700;box-shadow:var(--shadow)}',
'.tools{margin-left:auto;display:flex;gap:10px;align-items:center}',
'.search{display:flex;align-items:center;gap:8px;background:var(--card);border:1px solid var(--line);border-radius:11px;padding:9px 12px;width:210px}',
'.search input{border:0;outline:0;background:none;color:var(--ink);font-size:14px;width:100%}',
'.search kbd{border:1px solid var(--line);border-radius:5px;padding:1px 6px;font-size:12px;color:var(--muted);font-family:inherit}',
'select{border:1px solid var(--line);background:var(--card);color:var(--ink);border-radius:11px;padding:9px 10px;font-size:14px;outline:0}',
'.viewtgl{display:flex;background:var(--card);border:1px solid var(--line);border-radius:11px;overflow:hidden}',
'.viewtgl button{border:0;background:none;padding:9px 12px;font-size:15px;color:var(--muted);cursor:pointer}',
'.viewtgl button.on{background:var(--bg);color:var(--ink)}',
'.grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}',
'.grid.list{grid-template-columns:1fr}',
'.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:11px 11px 9px;box-shadow:var(--shadow)}',
'.cardtop{display:flex;align-items:flex-start;gap:8px}',
'.cname{font-weight:800;font-size:14px;letter-spacing:-.01em}',
'.cname .flag{margin-right:7px}',
'.uptime{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:6px;background:var(--greenbg);color:var(--green);border-radius:999px;padding:3px 8px;font-size:12px;font-weight:600}',
'.uptime.off{background:#f6e3de;color:var(--red)}',
'.uptime .dot{width:7px;height:7px}',
'.uptime.off .dot{background:var(--red)}',
'.osline{display:flex;justify-content:space-between;color:var(--muted);font-size:13px;margin-top:7px}',
'.osline .os{display:flex;gap:6px;align-items:center}',
'.metrics{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px;margin-top:10px}',
'.mrow .mhead{display:flex;justify-content:space-between;font-size:13.5px;margin-bottom:5px}',
'.mrow .mhead .v{font-family:ui-monospace,Menlo,monospace;font-weight:700}',
'.bar{height:5px;background:var(--line);border-radius:3px;overflow:hidden}',
'.bar i{display:block;height:100%;background:var(--ink);border-radius:3px}',
'.msub{color:var(--muted);font-size:12.5px;margin-top:4px;font-family:ui-monospace,Menlo,monospace}',
'.speeds{display:grid;grid-template-columns:1fr 1fr;gap:4px 12px;border-top:1px solid var(--line);margin-top:8px;padding-top:7px;font-size:12.5px}',
'.speeds .r{display:flex;justify-content:space-between}',
'.speeds .r b{font-family:ui-monospace,Menlo,monospace;font-weight:600}',
'.speeds .tot{color:var(--muted);grid-column:1/-1}',
'.lat{border-top:1px solid var(--line);margin-top:7px;padding-top:6px;display:grid;gap:6px}',
'.latrow{display:grid;grid-template-columns:52px 1fr 62px;align-items:center;gap:8px;font-size:12.5px}',
'.latrow .lname{color:var(--muted)}',
'.latrow .ms{text-align:right;font-family:ui-monospace,Menlo,monospace;font-weight:600}',
'.seg{display:flex;gap:2px}',
'.seg i{flex:1;height:9px;border-radius:2px;background:var(--line)}',
'.seg i.f-g{background:#7fb069}.seg i.f-a{background:#c9a227}.seg i.f-r{background:#c65a4a}',
'.ms.g{color:#5d8f57}.ms.a{color:var(--amber)}.ms.r{color:var(--red)}',
'.empty{color:var(--muted);text-align:center;padding:60px 0;font-size:15px}',
'.foot{color:var(--faint);font-size:12.5px;text-align:center;margin-top:14px}',
'.modal{position:fixed;inset:0;background:rgba(20,16,10,.45);display:none;align-items:center;justify-content:center;z-index:50}',
'.modal.open{display:flex}',
'.modal .box{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;max-width:420px;margin:16px;line-height:1.6;font-size:14.5px}',
'.modal .box h3{margin-bottom:10px;font-size:17px}',
'.modal .box button{margin-top:16px;border:1px solid var(--line);background:var(--bg);color:var(--ink);border-radius:10px;padding:9px 16px;font-size:14px;cursor:pointer}',
'@media (max-width:1180px){.grid{grid-template-columns:repeat(3,minmax(0,1fr))}}',
'@media (max-width:900px){.hero{grid-template-columns:1fr}body{padding:0 16px 16px}.live .num{font-size:40px}.grid{grid-template-columns:repeat(2,minmax(0,1fr))}#spark,.sparkfoot{width:100%}.substats{max-width:none}#map{width:100%;height:auto}}',
'</style>',
'</head>',
'<body>',
'<header class="topbar">',
'<div class="logo"><svg viewBox="0 0 32 32" fill="none"><path d="M3 16c4-6 9-9 14-9 3 0 6 1 8 3l4-2-1 5 1 3-4-2c-2 2-5 3-8 3-5 0-10-3-14-9z" fill="#e07b39"/><circle cx="21" cy="14.5" r="1.6" fill="#fff"/></svg>Drew Servers</div>',
'<div class="topright">',
'<a href="#" id="adminLink">⇥ Admin</a><span class="vdiv"></span>',
'<button id="themeBtn" title="Toggle dark mode">◐</button>',
'</div>',
'</header>',
'<main class="wrap">',
'<section class="hero">',
'<div>',
'<span class="pill"><span class="dot" id="onlineDot"></span><span id="onlinePill">– / – online</span></span>',
'<span class="topcpu" id="topCpu"></span>',
'<div class="live">',
'<div><div class="lab"><span class="arr" style="color:var(--blue)">↓</span> Live download</div><div class="num"><span id="liveDown">0.0</span><small>MB/s</small></div></div>',
'<div><div class="lab"><span class="arr" style="color:var(--orange)">↑</span> Live upload</div><div class="num"><span id="liveUp">0.0</span><small>MB/s</small></div></div>',
'</div>',
'<canvas id="spark"></canvas>',
'<div class="sparkfoot"><span>Last 10 minutes</span><span class="legend"><span><i class="sw" style="background:var(--blue)"></i>Down</span><span><i class="sw" style="background:var(--orange);height:0;border-top:2px dashed var(--orange);background:none"></i>Up</span><span>Now</span></span></div>',
'<div class="substats">',
'<div><div class="lab" id="sinceLab">This month</div><div class="big">↓ <span id="monthDown">–</span> &nbsp;↑ <span id="monthUp">–</span></div><div class="small">Total <span id="totalDown">–</span> ↓ <span id="totalUp">–</span> ↑</div></div>',
'<div><div class="lab">Next expiry</div><div class="big" id="nextExpiry">–</div><div class="small" id="nextExpirySub"></div></div>',
'</div>',
'</div>',
'<div class="mapbox"><canvas id="map"></canvas><div class="countrystrip"><span class="rail-lab">Countries</span><div id="chips"></div></div></div>',
'</section>',
'<section>',
'<div class="nodeshead"><h2>Nodes <span id="nodeCount"></span></h2><div class="tabs" id="tabs"></div>',
'<div class="tools"><label class="search">⌕ <input id="search" placeholder="Search" autocomplete="off"><kbd>/</kbd></label>',
'<select id="sortSel"><option value="default">Default</option><option value="cpu">Top CPU</option><option value="mem">Top memory</option><option value="traffic">Top traffic</option></select>',
'<div class="viewtgl"><button id="gridBtn" class="on" title="Grid view">▦</button><button id="listBtn" title="List view">☰</button></div>',
'</div></div>',
'<div class="grid" id="grid"></div>',
'</section>',
'<div class="foot">Drew Servers · self-built probe · read-only · data collected since Dec 6, 2026</div>',
'</main>',
'<div class="modal" id="adminModal"><div class="box"><h3>Read-only panel</h3><p>This panel is intentionally read-only: it shows live status only. There is no remote terminal, no remote execution and no admin API. Node management happens over SSH; this page never runs commands on your servers.</p><button id="adminClose">Close</button></div></div>',
'<script>',
'var state={nodes:[],series:{t:[],down:[],up:[]},since:"",tab:"All",q:"",sort:"default",view:"grid"};',
'function $(id){return document.getElementById(id)}',
'function esc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;")}',
'function fmtBytes(b){if(b==null||!isFinite(b))return "–";var u=["B","KB","MB","GB","TB"];var i=0;while(b>=1024&&i<u.length-1){b/=1024;i++}return (b>=100?Math.round(b):b.toFixed(1))+" "+u[i]}',
'function fmtRate(b){if(!b||b<1)return "0 B/s";return fmtBytes(b)+"/s"}',
'function fmtUp(s){if(!s)return "–";var d=Math.floor(s/86400);if(d>0)return d+(d===1?" day":" days");var h=Math.floor(s/3600);if(h>0)return h+" h";return Math.floor(s/60)+" min"}',
'function fmtPct(p){return (Math.round(p*10)/10)+" %"}',
'function bar(p){var w=Math.max(0,Math.min(100,p));return "<div class=\\"bar\\"><i style=\\"width:"+w+"%\\"></i></div>";}',
'function latRow(L){if(!L||L.ms==null)return "<div class=\\"latrow\\"><span class=\\"lname\\">"+esc(L?L.label:"")+"</span><span class=\\"seg\\"></span><span class=\\"ms\\">–</span></div>";var ms=L.ms;var cls=ms<100?"g":(ms<300?"a":"r");var n=Math.round(Math.min(ms,600)/600*24);var segs="";for(var i=0;i<24;i++){segs+="<i class=\\""+(i<n?("f-"+cls):"")+"\\"></i>"}var loss=(L.loss&&L.loss>0)?(" "+Math.round(L.loss)+"%"):"";return "<div class=\\"latrow\\"><span class=\\"lname\\">"+esc(L.label)+"</span><span class=\\"seg\\">"+segs+"</span><span class=\\"ms \\""+cls+"\\">"+Math.round(ms)+" ms"+loss+"</span></div>";}',
'function card(n){var memP=n.memTotal?100*n.memUsed/n.memTotal:0;var diskP=n.diskTotal?100*n.diskUsed/n.diskTotal:0;var up=n.online?("<span class=\\"uptime\\"><span class=\\"dot\\"></span>"+fmtUp(n.uptime)+"</span>"):("<span class=\\"uptime off\\"><span class=\\"dot\\"></span>offline</span>");var exp=n.expiry?n.expiry:"No expiry";var quota=n.quotaGb==null?"Unlimited":fmtBytes(n.quotaGb*1073741824);var used=n.rxMonth+n.txMonth;var lat="";for(var i=0;i<n.latency.length;i++){lat+=latRow(n.latency[i])}return "<article class=\\"card\\"><div class=\\"cardtop\\"><span class=\\"cname\\" title=\\""+esc(n.name)+"\\"><span class=\\"flag\\">"+n.flag+"</span>"+esc(n.short)+"</span>"+up+"</div><div class=\\"osline\\"><span class=\\"os\\">◌ "+esc(n.os)+"</span><span>"+exp+"</span></div><div class=\\"metrics\\"><div class=\\"mrow\\"><div class=\\"mhead\\"><span>CPU "+n.cores+" cores</span><span class=\\"v\\">"+fmtPct(n.cpu)+"</span></div>"+bar(n.cpu)+"<div class=\\"msub\\">Load "+n.load[0].toFixed(2)+" "+n.load[1].toFixed(2)+" "+n.load[2].toFixed(2)+"</div></div><div class=\\"mrow\\"><div class=\\"mhead\\"><span>Memory</span><span class=\\"v\\">"+fmtPct(memP)+"</span></div>"+bar(memP)+"<div class=\\"msub\\">"+fmtBytes(n.memUsed)+" / "+fmtBytes(n.memTotal)+"</div></div><div class=\\"mrow\\"><div class=\\"mhead\\"><span>Disk</span><span class=\\"v\\">"+fmtPct(diskP)+"</span></div>"+bar(diskP)+"<div class=\\"msub\\">"+fmtBytes(n.diskUsed)+" / "+fmtBytes(n.diskTotal)+"</div></div><div class=\\"mrow\\"><div class=\\"mhead\\"><span>Traffic</span><span class=\\"v\\">"+quota+"</span></div>"+bar(n.quotaGb?100*used/(n.quotaGb*1073741824):0)+"<div class=\\"msub\\">"+fmtBytes(used)+" · "+quota+"</div></div></div><div class=\\"speeds\\"><div class=\\"r\\"><span>↓ "+fmtRate(n.rxRate)+"</span><span>↑ "+fmtRate(n.txRate)+"</span></div><div class=\\"r tot\\"><span>Total ↓ "+fmtBytes(n.rxTotal)+" · ↑ "+fmtBytes(n.txTotal)+"</span></div></div><div class=\\"lat\\">"+lat+"</div></article>";}',
'function render(){var d=state;var nodes=d.nodes.slice();if(state.tab!=="All"){nodes=nodes.filter(function(n){return n.country===state.tab})}if(state.q){var q=state.q.toLowerCase();nodes=nodes.filter(function(n){return (n.name+" "+n.city+" "+n.countryName).toLowerCase().indexOf(q)>=0})}if(state.sort==="cpu"){nodes.sort(function(a,b){return b.cpu-a.cpu})}else if(state.sort==="mem"){nodes.sort(function(a,b){return (b.memTotal?b.memUsed/b.memTotal:0)-(a.memTotal?a.memUsed/a.memTotal:0)})}else if(state.sort==="traffic"){nodes.sort(function(a,b){return (b.rxMonth+b.txMonth)-(a.rxMonth+a.txMonth)})}var g=$("grid");if(!nodes.length){g.innerHTML="<div class=\\"empty\\">No nodes match.</div>"}else{var h="";for(var i=0;i<nodes.length;i++){h+=card(nodes[i])}g.innerHTML=h}var on=0;for(var j=0;j<d.nodes.length;j++){if(d.nodes[j].online)on++}$("onlinePill").textContent=on+" / "+d.nodes.length+" online";$("nodeCount").textContent=d.nodes.length;var down=0,up=0;for(var k=0;k<d.nodes.length;k++){down+=d.nodes[k].rxRate;up+=d.nodes[k].txRate}$("liveDown").textContent=(down/1048576).toFixed(1);$("liveUp").textContent=(up/1048576).toFixed(1);$("monthDown").textContent=fmtBytes(d.month.down);$("monthUp").textContent=fmtBytes(d.month.up);$("totalDown").textContent=fmtBytes(d.totals.down);$("totalUp").textContent=fmtBytes(d.totals.up);$("sinceLab").textContent="Since "+d.since;$("topCpu").textContent=d.topCpu?("Top CPU "+d.topCpu.name+" "+d.topCpu.cpu.toFixed(1)+" %"):"";$("nextExpiry").textContent=d.nextExpiry?d.nextExpiry.date:"–";$("nextExpirySub").textContent=d.nextExpiry?d.nextExpiry.name:"No expiry dates";var tabs=[["All",d.nodes.length]];var cc={};for(var m=0;m<d.nodes.length;m++){var c=d.nodes[m].country;cc[c]=(cc[c]||0)+1}var keys=Object.keys(cc);for(var t=0;t<keys.length;t++){tabs.push([keys[t],cc[keys[t]]])}var th="";for(var u=0;u<tabs.length;u++){th+="<button data-tab=\\""+tabs[u][0]+"\\" class=\\""+(state.tab===tabs[u][0]?"on":"")+"\\">"+tabs[u][0]+" "+tabs[u][1]+"</button>"}$("tabs").innerHTML=th;var chips="";for(var v=0;v<keys.length;v++){var ex=null;for(var w=0;w<d.nodes.length;w++){if(d.nodes[w].country===keys[v]){ex=d.nodes[w];break}}chips+="<span class=\\"chip\\">"+ex.flag+" "+ex.countryName+" <b>"+cc[keys[v]]+"</b></span>"}$("chips").innerHTML=chips;drawSpark();drawMap();}',
'function drawSpark(){var c=$("spark");var ctx=c.getContext("2d");var W=c.clientWidth,H=c.clientHeight;var dpr=window.devicePixelRatio||1;if(c.width!==W*dpr){c.width=W*dpr;c.height=H*dpr}ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,W,H);var s=state.series;if(!s.down.length)return;var max=1;for(var i=0;i<s.down.length;i++){max=Math.max(max,s.down[i],s.up[i])}function path(arr){ctx.beginPath();for(var j=0;j<arr.length;j++){var x=j/(Math.max(1,arr.length-1))*W;var y=H-6-(arr[j]/max)*(H-14);if(j===0)ctx.moveTo(x,y);else ctx.lineTo(x,y)}}var cs=getComputedStyle(document.documentElement);ctx.strokeStyle=cs.getPropertyValue("--blue").trim()||"#4a7ebb";ctx.fillStyle="rgba(74,126,187,.10)";ctx.lineWidth=1.6;path(s.down);ctx.lineTo(W,H);ctx.lineTo(0,H);ctx.closePath();ctx.fill();path(s.down);ctx.stroke();ctx.strokeStyle=cs.getPropertyValue("--orange").trim()||"#d07a2d";ctx.setLineDash([5,4]);path(s.up);ctx.stroke();ctx.setLineDash([])}',
'var LAND_B64="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAP/gAAAAAAAAAAAAAAAAAAAAAAAAAAAP///////////////////////////AAP///////////////////////////AAP///////////////////////////AAP///////wH5////////////////+AAP///////+D5/////////////////AAAP///////gAP////////////////wAAAf//////gAAP///////////////wAAAAAAfOB/gAAD///////////////wAAAAAAAAB/AAAAA//////////////gAAAAAAAAAfAAAAAAAD///P//////gAAAAAAAAAAfAAAAAAAAA/AAcf///wAAAAAAAAAAAHAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB4AAAAAAAAAAAAAAAAAAAAAAAAAAAAD4AAAAAAAAAAAAAAAAAAAAAAAAAAAAH4AAAAAAAAAAAAAAAAAAAAAAAAAAAAH4AAAAAAAAAAHAAAAAAAAAAAAAAAAAH8AAAAAAAAAAHAAAAAAAAAAAAAAAAAH8AAAAAAAAAAHAAAAAAAB4AAAAAAAAD+AAAAAAAAAAAAAAAAA4B8AAAAAAAAD/AAAAAAAAAAAAAAAAB4B+AAAAAAAAD/AAAAAAAAAAAAAAAAB4A/AAAAAAAAD/4AAAAAAAAAAAAAAAH8AfAAAAAAAAD/4AAAAAAAAAAAAAHAP8AfAAAAAAAAD/+AAAAAP4AAAAAAH4/+AeAAAAAAAAB//AAAAAP8AAAAAAH///AcAAAAAAAAB//AAAAAf+AAAAAAP///AAAAAAAAAAB//gAAAAf+AAAAAAP///AAAAAAAAAAB//gAAAA//HAAAAAP///AAAAAAAAAAA//4AAAA//ngAAAAP///AAAAAAAAAAA//+AAAA//ngAAAAP//+HAAAAAAAAAA//+AAAB//nwAAAAP//8HAAAAAAAAAB//+AAAB//3wAAAAH//8HAAAAAAAAAH///AAAB///wAAAAA//wDgAAAAAAAAH///AAAB///wAAAAA//wDgAAAAAAAAP///AAAB//5wAAAAAf7wDgAAAAAAAAP///gAAB//5wAAAAHf/4cAAAAAAAAAf///wAAB//4AAAAD/cP58AAAAAAAAA////wAAB//4AAAAH/8P58AAAAAAAAA////wAAD//4AAAAP///5wAAAAAAAAA////gAAH//8AAAAf///wAAAAAAAAAAf//+AAAH//+AAAA//3/AAAAAAAAAAAf//wAAAH///AAAA+/zwAAAAAAAAAAAf//AAA/P///gAAB+/wAAAAAAAAAAAAP//AAB/////wAHB+fcAAAAAAAAAAAB//+AAD/////wAfB/PcAAAAAAAAAAAD//wAAH/////4AfA/gcAAAAAAAAAAAH//gAAH/////4A/A/x8AAAAAAAAAAAfn4AAAP/////4A+A/x8AAAAAAAAAAH/gAAAAP/////8A/D/xwAAAAAAAAAAf/hwAAAP//////B/j/xwAAAAAAAAAA//PwAAAP//////D///xwAAAAAAAAAA///wAAAP//////j////wAAAAAAAAAH/P+AAAAP//////v////wAAAAAAAAAP/B4AAAAH///////////wAAAAAAAAAP/g4AAAAD///////////wAAAAAAAAAf//4AAAAD///////////wAAAAAAAAA///4AAAAA///////////zwAAAAAAAB///+AAAAA////////////+AAAAAAAD///+AAAAAf/5/////////+AAAAAAAH///+AAAAA/////////////AAAAAAAH////gAAAA/v//////////fAAAAAAAH////wAAAA////////////3gAAAAAAH/////AAAA/////////////gAAAAAAH/////OAAA/////////////gAAAAAAP/////+AAAD////////////gAAAAAAf/////+AAAH////////////gAAAAAA//////8AAA/////////////hwAAcAA//////4AAA/////////////h8AAfgD//////4AAA/////////////h+AAfwP//////wAAAfP///////////H+AA//////8P/B8AAPP/////////////4A//////8P+D8AAAP//////////////e///////v+H+A/AP//////////////+////////+P/w/AH//////////////+////////+P///AB//////////////8f///////+P//wAA//////////////wf///////4f//wAAP/gf//////////wDwAH////g///4AAB4Afv///////wDAAAAH/3//////8AAcAAfgH///+P8AAAAAAB////////8AB/AAHgA//4AP8AAAAAAB49///////AB/AAAAAD/AAAAAAAAAAAA8///////AB/AAAAAD+AAAAAAAAAAAAA///////AAAAAAAADgAAAAAAAAAAAAAA/8Af/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";',
'var LAND=null;',
'function landInit(){if(LAND)return;var bin=atob(LAND_B64);LAND=new Uint8Array(bin.length);for(var i=0;i<bin.length;i++)LAND[i]=bin.charCodeAt(i)}',
'function isLand(c,r){var bit=r*180+c;return (LAND[bit>>3]>>(7-(bit&7)))&1}',
'function drawMap(){var c=$("map");if(!c)return;var ctx=c.getContext("2d");var W=440,H=220;var dpr=window.devicePixelRatio||1;if(c.width!==W*dpr){c.width=W*dpr;c.height=H*dpr}ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,W,H);var cs=getComputedStyle(document.documentElement);var landCol=cs.getPropertyValue("--muted").trim()||"#8b8478";landInit();for(var r=0;r<90;r++){for(var cc=0;cc<180;cc++){if(!isLand(cc,r))continue;var x=(cc+0.5)/180*W,y=(178-2*r)/180*H;ctx.fillStyle=landCol;ctx.globalAlpha=0.85;ctx.beginPath();ctx.arc(x,y,1.7,0,6.2832);ctx.fill()}}ctx.globalAlpha=1;var lp={greencloud:"right",voyra:"below",neoheberg:"right",altare:"below",v6hk:"above"};for(var m=0;m<state.nodes.length;m++){var nd=state.nodes[m];if(!isFinite(nd.lat)||!isFinite(nd.lon))continue;var mx=(nd.lon+180)/360*W,my=(90-nd.lat)/180*H;ctx.fillStyle=nd.online?"#c23b2a":"#9a917f";ctx.beginPath();ctx.arc(mx,my,5,0,6.2832);ctx.fill();ctx.strokeStyle="#fff";ctx.lineWidth=1.6;ctx.beginPath();ctx.arc(mx,my,5,0,6.2832);ctx.stroke();ctx.fillStyle=cs.getPropertyValue("--ink").trim()||"#211d18";ctx.font="600 12px sans-serif";var pos=lp[nd.id]||"right";if(pos==="right"){ctx.textAlign="left";ctx.fillText(nd.city,mx+9,my+4)}else if(pos==="below"){ctx.textAlign="center";ctx.fillText(nd.city,mx,my+20)}else{ctx.textAlign="center";ctx.fillText(nd.city,mx,my-11)}}}',
'async function refresh(){try{var r=await fetch("/api/nodes");var d=await r.json();state.nodes=d.nodes;state.series=d.series;state.since=d.since;state.month=d.month;state.totals=d.totals;state.topCpu=d.topCpu;state.nextExpiry=d.nextExpiry;render()}catch(e){}}',
'document.addEventListener("click",function(e){var b=e.target.closest("[data-tab]");if(b){state.tab=b.getAttribute("data-tab");render()}});',
'$("search").addEventListener("input",function(e){state.q=e.target.value;render()});',
'document.addEventListener("keydown",function(e){if(e.key==="/"&&document.activeElement!==$("search")){e.preventDefault();$("search").focus()}});',
'$("sortSel").addEventListener("change",function(e){state.sort=e.target.value;render()});',
'$("gridBtn").addEventListener("click",function(){$("grid").classList.remove("list");$("gridBtn").classList.add("on");$("listBtn").classList.remove("on")});',
'$("listBtn").addEventListener("click",function(){$("grid").classList.add("list");$("listBtn").classList.add("on");$("gridBtn").classList.remove("on")});',
'var savedTheme="light";try{savedTheme=localStorage.getItem("drew-theme")||"light"}catch(e){}document.documentElement.setAttribute("data-theme",savedTheme);',
'$("themeBtn").addEventListener("click",function(){var cur=document.documentElement.getAttribute("data-theme")==="dark"?"light":"dark";document.documentElement.setAttribute("data-theme",cur);try{localStorage.setItem("drew-theme",cur)}catch(e){}});',
'$("adminLink").addEventListener("click",function(e){e.preventDefault();$("adminModal").classList.add("open")});',
'$("adminClose").addEventListener("click",function(){$("adminModal").classList.remove("open")});',
'$("adminModal").addEventListener("click",function(e){if(e.target===$("adminModal"))$("adminModal").classList.remove("open")});',
'refresh();setInterval(refresh,15000);drawMap();',
'</script>',
'</body>',
'</html>'
];

function htmlPage() { return HTML_LINES.join(NL); }

async function handle(request, env) {
  var url = new URL(request.url);
  if (request.method === 'POST' && url.pathname === '/ingest') { return handleIngest(request, env); }
  if (request.method === 'GET' && url.pathname === '/api/nodes') { return handleApi(env); }
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return new Response(htmlPage(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }
  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    return handle(request, env);
  }
};
