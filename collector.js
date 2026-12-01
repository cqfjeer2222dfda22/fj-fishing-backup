'use strict';
/*
 * 奉节钓鱼助手 · 独立备用采集器 v1.0（零 npm 依赖，Node 18+）
 * ------------------------------------------------------------------
 * 用途：和主服务器完全分开地采集数据，并且【自己攒历史】。
 *   主服务器正常时用主服务器的数据；主服务器挂了/数据坏了，
 *   就用这里累积的 latest.json 和按月 jsonl 历史顶上。
 *
 * 采集内容：
 *   1) 38 个区县当前天气（气温/体感/湿度/降水/天气码/云量/气压/风）
 *   2) 38 个区县 16 天日预报（存 latest.json，每天覆盖）
 *   3) 61 个水文站（河流站/主要河道/水库）水位、涨落、时间
 *
 * 落地（默认在同级 data/，可用环境变量 BACKUP_OUT 覆盖）：
 *   latest.json            当前快照，主服务 fallback 优先读它
 *   stations.json          站码 → 站名/区县/类型/河流
 *   manifest.json          运行次数、各文件行数、最早/最新时间
 *   water-YYYY-MM.jsonl    水位逐次记录（一个月一个文件，只追加，不重写）
 *   weather-YYYY-MM.jsonl  天气逐小时记录（一个月一个文件，只追加，不重写）
 *
 * 为什么用 jsonl：每次运行只往文件末尾追加几十行，Git 只记增量，
 * 30 天历史大约 10 MB 左右，放 GitHub / CloudBase 都不会撑爆。
 *
 * 运行：
 *   单次：  node collector.js
 *   常驻：  node collector-loop.js   （每 30 分钟一次）
 *   定时任务/云函数：直接调用 once()，入口 exports.once
 */
const fs = require('fs');
const path = require('path');

const OUT = process.env.BACKUP_OUT || path.join(__dirname, 'data');
/* 自包含：本目录有 districts.json / backup-sources.js 时优先用本地副本，
 * 这样整个 备采集器 目录拷到任何机器/GitHub 仓库都能直接跑。 */
function localRequire(file, fallback) {
  try { return require(path.join(__dirname, file)); }
  catch (e) { return require(fallback); }
}
const DISTRICTS = localRequire('districts.json', '../data/cq/districts.json');
const UA = 'FengjieFishing-BackupCollector/1.0';
const TZ_OFFSET = 8 * 3600e3;
const TIMEOUT = { weather: 20000, water: 20000 };

function log() { console.log('[备采集]', ...arguments); }
function cnNow(d) { return new Date((d || Date.now()) + TZ_OFFSET).toISOString().slice(0, 19).replace('T', ' '); }
function monthOf(s) { return String(s || '').slice(0, 7); }
function r1(v) { return v == null || !isFinite(+v) ? null : Math.round(+v * 10) / 10; }
function parseLocalTs(s) {
  if (!s) return null;
  const t = Date.parse(String(s).length === 16 ? String(s) + ':00+08:00' : String(s) + '+08:00');
  return isFinite(t) ? t : null;
}

async function getJson(url, timeout) {
  const r = await fetch(url, {
    headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity' },
    signal: AbortSignal.timeout(timeout || 15000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function postJson(url, body, timeout, headers) {
  const r = await fetch(url, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json', 'User-Agent': UA, 'Accept-Encoding': 'identity' }, headers || {}),
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(timeout || 15000)
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

/* ---------------- 天气 ---------------- */
function weatherUrl() {
  const lats = DISTRICTS.map(d => d.lat).join(',');
  const lons = DISTRICTS.map(d => d.lon).join(',');
  const base = 'https://api.open-meteo.com/v1/forecast?latitude=' + lats + '&longitude=' + lons;
  return {
    current: base +
      '&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m' +
      '&hourly=pressure_msl,temperature_2m&past_days=0&forecast_days=1&timezone=Asia%2FShanghai',
    daily: base +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,weather_code,wind_speed_10m_max,wind_direction_10m_dominant,sunrise,sunset' +
      '&past_days=0&forecast_days=16&timezone=Asia%2FShanghai'
  };
}
function asArray(v) { return Array.isArray(v) ? v : [v]; }
function compactCurrent(c) {
  if (!c || c.pressure_msl == null) return null;
  return {
    msl: r1(c.pressure_msl), temp: r1(c.temperature_2m), feels: r1(c.apparent_temperature),
    rh: c.relative_humidity_2m != null ? Math.round(+c.relative_humidity_2m) : null,
    wind: r1(c.wind_speed_10m), dir: c.wind_direction_10m != null ? Math.round(+c.wind_direction_10m) : null,
    code: c.weather_code != null ? +c.weather_code : null,
    precip: r1(c.precipitation), cloud: c.cloud_cover != null ? Math.round(+c.cloud_cover) : null,
    time: c.time || null
  };
}
async function getWeather() {
  const u = weatherUrl();
  const [curRes, dailyRes] = await Promise.all([
    getJson(u.current, TIMEOUT.weather),
    getJson(u.daily, TIMEOUT.weather).catch(e => { log('日预报获取失败（不影响当前天气）:', e.message); return null; })
  ]);
  const arr = asArray(curRes);
  const districts = {};
  const now = cnNow();
  arr.forEach((item, i) => {
    const d = DISTRICTS[i];
    if (!d) return;
    const c = compactCurrent(item && item.current);
    if (!c) return;
    districts[d.name] = { name: d.name, group: d.group, current: c, loggedAt: now };
  });
  let daily = null;
  if (dailyRes) {
    const darr = asArray(dailyRes);
    daily = {};
    darr.forEach((item, i) => {
      const d = DISTRICTS[i];
      if (!d || !item || !item.daily) return;
      daily[d.name] = item.daily;
    });
  }
  return { districts, daily };
}

/* ---------------- 水位 ---------------- */
const WATER_API = 'https://cqsw.slj.cq.gov.cn/hydrologyapi/';
const WATER_HEADERS = { 'Referer': 'https://cqsw.slj.cq.gov.cn/hydrology/v2/' };
function trendCode(v) { const w = String(v == null ? 6 : v); return w === '4' ? 4 : w === '5' ? 5 : 6; }
function districtOfStation(addv, name) {
  const nm = String(name || '');
  for (const d of DISTRICTS) {
    const base = d.name.replace(/[区县]$/, '');
    if (base && (nm.indexOf(base) >= 0 || String(addv || '').indexOf(base) >= 0)) return d.name;
  }
  return String(addv || '') || '其他';
}
async function getWater() {
  const rows = [];
  const errors = [];
  try {
    const d = await postJson(WATER_API + 'stRiverR/getRiver', {}, TIMEOUT.water, WATER_HEADERS);
    if (!d || d.code !== '1001' || !d.data || !Array.isArray(d.data.pageinfo)) throw new Error('格式异常');
    d.data.pageinfo.forEach(s => {
      if (s.z == null || !isFinite(+s.z)) return;
      rows.push({ code: String(s.stcd || ''), name: String(s.stnm || '').trim(), district: districtOfStation(s.addvcd, s.stnm),
        level: Math.round(+s.z * 100) / 100, trend: trendCode(s.wptn), time: s.tm || '', kind: '河流站',
        river: '', gauge: s.grz != null ? +s.grz : null });
    });
  } catch (e) { errors.push('河流站:' + e.message); }
  try {
    const d = await postJson(WATER_API + 'stRiverR/dayWaterNotice', {}, TIMEOUT.water, WATER_HEADERS);
    if (!d || d.code !== '1001' || !Array.isArray(d.data)) throw new Error('格式异常');
    d.data.forEach(s => {
      if (s.z == null || !isFinite(+s.z)) return;
      rows.push({ code: String(s.stcd || ''), name: String(s.stnm || '').trim(), district: districtOfStation(s.addvnm, s.stnm),
        level: Math.round(+s.z * 100) / 100, trend: trendCode(s.wptn), time: s.tm || '', kind: '主要河道站',
        river: String(s.rVNM || '').trim(), gauge: s.grz != null ? +s.grz : null });
    });
  } catch (e) { errors.push('主要河道:' + e.message); }
  try {
    const d = await postJson(WATER_API + 'stRsvrR/findRsvrRList', {}, TIMEOUT.water, WATER_HEADERS);
    if (!d || d.code !== '1001' || !d.data || !Array.isArray(d.data.rsvrRList)) throw new Error('格式异常');
    d.data.rsvrRList.forEach(s => {
      if (s.rz == null || !isFinite(+s.rz)) return;
      rows.push({ code: String(s.stcd || ''), name: String(s.stationName || '').trim(), district: districtOfStation(s.addvnm, s.stationName),
        level: Math.round(+s.rz * 100) / 100, trend: s.rwptn == null ? 6 : (+s.rwptn > 0 ? 5 : +s.rwptn < 0 ? 4 : 6),
        time: s.tm || '', kind: '水库', river: String(s.rvnm || '').trim(), normal: s.normz != null ? +s.normz : null,
        storage: s.w != null ? +s.w : null, inflow: s.inq != null ? +s.inq : null });
    });
  } catch (e) { errors.push('水库:' + e.message); }
  if (rows.length < 5) {
    try {
      const backup = localRequire('backup-sources.js', '../backup-sources.js');
      const back = await backup.fetchBackupWater(15000);
      back.forEach(w => rows.push({ code: w.code, name: w.name, district: districtOfStation('', w.name),
        level: w.level, trend: w.trendCn === '涨' ? 5 : w.trendCn === '落' ? 4 : 6, time: w.time,
        kind: '备用站', river: w.river || '', gauge: null, backup: true }));
    } catch (e) { errors.push('长江水文网:' + e.message); }
  }
  const seen = {}, out = [];
  rows.forEach(r => {
    if (!r.code) return;
    if (!seen[r.code]) { seen[r.code] = out.length; out.push(r); return; }
    const old = out[seen[r.code]];
    if ((r.time || '') >= (old.time || '')) out[seen[r.code]] = Object.assign({}, old, r);
  });
  if (!out.length && errors.length) throw new Error(errors.join(' | '));
  return { stations: out, errors };
}

/* ---------------- 落地 ---------------- */
function readJson(fp, fallback) { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch (e) { return fallback; } }
function appendLines(fp, lines) {
  if (!lines.length) return;
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.appendFileSync(fp, lines.join('\n') + '\n', 'utf8');
}
function writeJson(fp, obj) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const tmp = fp + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, fp);
}
function prune() {
  const keep = +(process.env.KEEP_MONTHS || 6);
  if (!keep || keep <= 0) return;
  for (const kind of ['water', 'weather']) {
    const dir = path.join(OUT, kind);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter(f => /^\d{4}-\d{2}\.jsonl$/.test(f)).sort();
    for (const f of files.slice(0, Math.max(0, files.length - keep))) {
      try { fs.unlinkSync(path.join(dir, f)); log('清理过期文件', f); } catch (e) {}
    }
  }
}

async function once() {
  fs.mkdirSync(OUT, { recursive: true });
  const started = Date.now();
  const prev = readJson(path.join(OUT, 'latest.json'), null);
  const man = readJson(path.join(OUT, 'manifest.json'), { version: 1, runs: 0, waterLines: 0, weatherLines: 0 });

  const wRes = await getWeather();
  const waterRes = await getWater();

  const nowIso = cnNow();
  const today = nowIso.slice(0, 10);
  const ym = today.slice(0, 7);
  const prevWater = {};
  (prev && prev.water || []).forEach(s => { prevWater[s.code] = s; });
  const prevWeatherHour = {};
  (prev && prev.districts || []).forEach(s => {
    prevWeatherHour[s.name] = String(s.loggedAt || s.current && s.current.time || '').slice(0, 13);
  });

  /* 水位：变了才追加（同一站同一个观测时间只记一次） */
  const waterLines = [];
  waterRes.stations.forEach(s => {
    const old = prevWater[s.code];
    if (old && old.time === s.time && old.level === s.level && old.trend === s.trend) return;
    waterLines.push(JSON.stringify({ t: nowIso, c: s.code, z: s.level, w: s.trend, k: s.kind }));
  });
  appendLines(path.join(OUT, 'water', ym + '.jsonl'), waterLines);

  /* 天气：每站每小时一条，避免 30 分钟重复记两遍 */
  const weatherLines = [];
  Object.values(wRes.districts).forEach(s => {
    const hour = String(s.loggedAt || '').slice(0, 13);
    if (prevWeatherHour[s.name] === hour) return;
    const c = s.current;
    weatherLines.push(JSON.stringify({ t: s.loggedAt, d: s.name, m: c.msl, a: c.temp, w: c.wind,
      g: c.dir, y: c.code, p: c.precip, h: c.rh, c: c.cloud }));
  });
  appendLines(path.join(OUT, 'weather', ym + '.jsonl'), weatherLines);

  /* 上游每轮返回的站点会波动（实测 41~49 站），单轮可能缺主站。
   * 和主程序 cq-collector 一样做「当天并集」：保留上一轮出现过、本轮没返回的站，
   * 标 stale:true，避免备用数据里主站 60106300 忽有忽无。 */
  const waterMerged = {};
  (prev && prev.water || []).forEach(s => {
    if (prev.date === today && s.code) waterMerged[s.code] = Object.assign({}, s, { stale: true });
  });
  waterRes.stations.forEach(s => { if (s.code) waterMerged[s.code] = Object.assign({}, s, { stale: false }); });
  const waterAll = Object.keys(waterMerged).map(k => waterMerged[k]);

  const latest = {
    generatedAt: nowIso,
    date: today,
    source: '备用采集器 backup-collector v1.0',
    districts: Object.values(wRes.districts),
    daily: wRes.daily,
    dailyAt: wRes.daily ? nowIso : (prev && prev.dailyAt) || null,
    water: waterAll,
    waterErrors: waterRes.errors
  };
  writeJson(path.join(OUT, 'latest.json'), latest);

  const stations = {};
  waterRes.stations.forEach(s => { stations[s.code] = { name: s.name, district: s.district, kind: s.kind, river: s.river }; });
  writeJson(path.join(OUT, 'stations.json'), stations);

  Object.assign(man, {
    lastRun: nowIso,
    lastRunMs: Date.now(),
    runs: (man.runs || 0) + 1,
    waterLines: (man.waterLines || 0) + waterLines.length,
    weatherLines: (man.weatherLines || 0) + weatherLines.length,
    thisRun: { waterLines: waterLines.length, weatherLines: weatherLines.length, districts: Object.keys(wRes.districts).length, stations: waterRes.stations.length },
    errors: waterRes.errors,
    firstRun: man.firstRun || nowIso
  });
  writeJson(path.join(OUT, 'manifest.json'), man);
  prune();

  log('完成：区县', man.thisRun.districts, '/ 水文站', man.thisRun.stations,
    '/ 新增水位', man.thisRun.waterLines, '条 / 新增天气', man.thisRun.weatherLines, '条 / 耗时', ((Date.now() - started) / 1000).toFixed(1) + 's');
  return man;
}

if (require.main === module) {
  once().catch(e => { console.error('[备采集] 失败:', e.message); process.exit(1); });
}
module.exports = { once, getWeather, getWater, OUT };
