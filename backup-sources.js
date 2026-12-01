/* ============================================================
 * 奉节钓鱼助手 · 备用采集源（零 npm 依赖，主源失败时自动接管）
 *
 * 天气备用：wttr.in（3 天逐 3 小时）→ met.no（9 天逐小时，气压天然为海平面气压）
 * 水位备用：长江水文网 sqindex.html 内嵌 sssq 数组
 * 输出结构对齐 Open-Meteo / 重庆水利局，调用方不需要改数据口径。
 * 注意：wttr.in 的 pressure 是站点气压，不是海平面气压；只在主源全挂时兜底，
 *       归一化时保留 pressureApprox=true 标记，供状态页说明。
 * ============================================================ */
'use strict';
const http = require('http');
const https = require('https');

function num(v) {
  if (v == null || v === '') return null;
  const n = parseFloat(v);
  return isFinite(n) ? n : null;
}

/* wttr.in 自有天气码 → WMO */
const WWO_WMO = {
  113: 0, 116: 1, 119: 2, 122: 3, 143: 45, 176: 51, 179: 56, 182: 57, 185: 57, 200: 95,
  227: 71, 230: 75, 248: 45, 260: 45, 263: 51, 266: 53, 281: 55, 284: 55, 293: 61, 296: 63,
  299: 65, 302: 61, 305: 63, 308: 65, 311: 61, 314: 63, 317: 65, 320: 71, 323: 71, 326: 73,
  329: 75, 350: 67, 353: 61, 356: 63, 359: 65, 362: 66, 365: 67, 368: 71, 371: 73, 374: 66,
  377: 67, 386: 95, 389: 96, 392: 95, 395: 96
};
function wmoOfWwo(c) { return WWO_WMO[c] != null ? WWO_WMO[c] : 2; }
function wmoOfSymbol(s) {
  const x = String(s || '').toLowerCase();
  if (/thunder/.test(x)) return 95;
  if (/snow|sleet|ice/.test(x)) return /heavy/.test(x) ? 75 : 71;
  if (/rain|drizzle/.test(x)) return /heavy/.test(x) ? 65 : (/light/.test(x) ? 51 : 61);
  if (/fog|mist/.test(x)) return 45;
  if (/overcast|cloudy/.test(x)) return 3;
  if (/fair|partly/.test(x)) return 2;
  if (/clear/.test(x)) return 0;
  return 2;
}

/* 统一 HTTP(S) GET，跟随重定向，带超时和体积上限 */
function getText(url, timeoutMs, redirects) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      const mod = String(url).indexOf('http://') === 0 ? http : https;
      req = mod.get(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FengjieFishingCollector/3.1)' },
        timeout: timeoutMs || 8000
      }, res => {
        if ([301, 302, 303, 307, 308].indexOf(res.statusCode) >= 0 && res.headers.location) {
          res.resume();
          if ((redirects || 0) >= 3) return reject(new Error('备用源重定向过多'));
          let next = res.headers.location;
          if (next[0] === '/') next = new URL(url).origin + next;
          return getText(next, timeoutMs, (redirects || 0) + 1).then(resolve, reject);
        }
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', c => { buf += c; if (buf.length > 12e6) req.destroy(new Error('备用源响应过大')); });
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
          resolve(buf);
        });
      });
    } catch (e) { return reject(e); }
    req.on('timeout', () => req.destroy(new Error('备用源超时')));
    req.on('error', reject);
  });
}
async function getJson(url, timeoutMs) { return JSON.parse(await getText(url, timeoutMs)); }

function emptySeries() {
  return { time: [], temperature_2m: [], pressure_msl: [], precipitation_probability: [],
    wind_speed_10m: [], wind_direction_10m: [], weather_code: [] };
}
function pushHour(h, time, temp, msl, pop, wind, deg, code) {
  h.time.push(time); h.temperature_2m.push(temp); h.pressure_msl.push(msl);
  h.precipitation_probability.push(pop); h.wind_speed_10m.push(wind);
  h.wind_direction_10m.push(deg); h.weather_code.push(code);
}
function emptyDaily() {
  return { time: [], temperature_2m_max: [], temperature_2m_min: [], precipitation_probability_max: [],
    weather_code: [], wind_speed_10m_max: [], wind_direction_10m_dominant: [] };
}

function normalizeWttr(j, lat, lon) {
  const c = j.current_condition && j.current_condition[0];
  const days = Array.isArray(j.weather) ? j.weather : [];
  if (!c || !days.length) throw new Error('wttr.in 格式异常');
  const hourly = emptySeries(), daily = emptyDaily();
  days.forEach(d => {
    const hs = Array.isArray(d.hourly) ? d.hourly : [];
    hs.forEach(x => {
      const t = parseInt(x.time, 10);
      const hh = String(Math.floor(t / 100)).padStart(2, '0') + ':' + String(t % 100).padStart(2, '0');
      pushHour(hourly, d.date + 'T' + hh, num(x.tempC), num(x.pressure), num(x.precipProbability),
        num(x.windspeedKmph), num(x.winddirDegree), wmoOfWwo(num(x.weatherCode)));
    });
    if (!hourly.time.length) return;
    const noon = hs[4] || hs[0] || {};
    daily.time.push(d.date);
    daily.temperature_2m_max.push(num(d.maxtempC));
    daily.temperature_2m_min.push(num(d.mintempC));
    daily.precipitation_probability_max.push(num(noon.precipProbability));
    daily.weather_code.push(wmoOfWwo(num(noon.weatherCode)));
    daily.wind_speed_10m_max.push(hs.length ? Math.max.apply(null, hs.map(x => num(x.windspeedKmph) || 0)) : null);
    daily.wind_direction_10m_dominant.push(num(noon.winddirDegree));
  });
  const current = {
    temperature_2m: num(c.temp_C), relative_humidity_2m: num(c.humidity),
    apparent_temperature: num(c.temp_C), precipitation: num(c.precipitation),
    weather_code: wmoOfWwo(num(c.weatherCode)), cloud_cover: num(c.cloudcover),
    pressure_msl: num(c.pressure), surface_pressure: num(c.pressure),
    wind_speed_10m: num(c.windspeedKmph), wind_direction_10m: num(c.winddirDegree),
    time: null
  };
  return { current, hourly, daily, latitude: lat, longitude: lon, provider: 'wttr.in', pressureApprox: true };
}

function normalizeMetNo(j, lat, lon) {
  const ts = j.properties && j.properties.timeseries;
  if (!Array.isArray(ts) || !ts.length) throw new Error('met.no 格式异常');
  const hourly = emptySeries(), byDate = {};
  ts.forEach(p => {
    const ms = Date.parse(p.time);
    if (!isFinite(ms)) return;
    const local = new Date(ms + 8 * 3600e3).toISOString(); // 对齐 Asia/Shanghai
    const day = local.slice(0, 10), hh = local.slice(11, 16);
    const dt = (p.data && p.data.instant && p.data.instant.details) || {};
    const sym = p.data && p.data.next_1_hours && p.data.next_1_hours.summary && p.data.next_1_hours.summary.symbol_code;
    const wind = num(dt.wind_speed) == null ? null : Math.round(num(dt.wind_speed) * 36) / 10; // m/s → km/h
    pushHour(hourly, day + 'T' + hh, num(dt.air_temperature), num(dt.air_pressure_at_sea_level),
      null, wind, num(dt.wind_from_direction), wmoOfSymbol(sym));
    const g = byDate[day] || (byDate[day] = { temps: [], winds: [], codes: [], deg: null });
    if (g.temps.length < 24) {
      if (num(dt.air_temperature) != null) g.temps.push(num(dt.air_temperature));
      if (wind != null) g.winds.push(wind);
      g.codes.push(wmoOfSymbol(sym));
      g.deg = num(dt.wind_from_direction);
    }
  });
  if (!hourly.time.length) throw new Error('met.no 无有效时段');
  const daily = emptyDaily();
  Object.keys(byDate).sort().forEach(day => {
    const g = byDate[day];
    if (!g.temps.length) return;
    daily.time.push(day);
    daily.temperature_2m_max.push(Math.max.apply(null, g.temps));
    daily.temperature_2m_min.push(Math.min.apply(null, g.temps));
    daily.precipitation_probability_max.push(null);
    daily.weather_code.push(Math.max.apply(null, g.codes));
    daily.wind_speed_10m_max.push(g.winds.length ? Math.max.apply(null, g.winds) : null);
    daily.wind_direction_10m_dominant.push(g.deg);
  });
  const nowMs = Date.now();
  let idx = 0;
  for (let i = 0; i < hourly.time.length; i++) {
    if (Date.parse(hourly.time[i] + '+08:00') <= nowMs) idx = i; else break;
  }
  const current = {
    temperature_2m: hourly.temperature_2m[idx], relative_humidity_2m: null,
    apparent_temperature: hourly.temperature_2m[idx], precipitation: 0,
    weather_code: hourly.weather_code[idx], cloud_cover: null,
    pressure_msl: hourly.pressure_msl[idx], surface_pressure: hourly.pressure_msl[idx],
    wind_speed_10m: hourly.wind_speed_10m[idx], wind_direction_10m: hourly.wind_direction_10m[idx],
    time: hourly.time[idx]
  };
  if (current.temperature_2m == null) throw new Error('met.no 无当前天气');
  return { current, hourly, daily, latitude: lat, longitude: lon, provider: 'met.no', pressureApprox: false };
}

/* 天气备用：按单个区县坐标取数，两个备源依次尝试 */
async function fetchBackupWeather(d, timeoutMs) {
  const t = timeoutMs || 8000;
  const errors = [];
  try {
    const j = await getJson('https://wttr.in/' + d.lat + ',' + d.lon + '?format=j1', t);
    return normalizeWttr(j, d.lat, d.lon);
  } catch (e) { errors.push('wttr.in：' + e.message); }
  try {
    const j = await getJson('https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=' + d.lat + '&lon=' + d.lon, t);
    return normalizeMetNo(j, d.lat, d.lon);
  } catch (e) { errors.push('met.no：' + e.message); }
  throw new Error(errors.join(' | '));
}

/* 水位备用：长江水文网内嵌 sssq 数组 → 统一站点行 */
function trendCnOf(wptn) {
  const w = String(wptn == null ? '6' : wptn);
  if (w === '4' || /落|退|fall/i.test(w)) return '落';
  if (w === '5' || /涨|升|rise/i.test(w)) return '涨';
  return '平';
}
async function fetchBackupWater(timeoutMs) {
  const html = await getText('http://www.cjh.com.cn/sqindex.html', timeoutMs || 10000);
  const m = String(html).match(/var\s+sssq\s*=\s*(\[[\s\S]*?\]);/);
  if (!m) throw new Error('备用源 sssq 数组未找到');
  const arr = JSON.parse(m[1]);
  if (!Array.isArray(arr) || !arr.length) throw new Error('备用源无站点数据');
  return arr.map(x => {
    let tm = x.tm || '';
    if (/^\d{10,13}$/.test(String(tm))) {
      const n = +tm;
      tm = new Date(n < 1e11 ? n * 1000 : n + 8 * 3600e3).toISOString().replace('T', ' ').slice(0, 19);
    }
    return {
      code: String(x.stcd || ''), name: String(x.stnm || '').trim(),
      level: num(x.z) == null ? null : Math.round(num(x.z) * 100) / 100,
      trendCn: trendCnOf(x.wptn), time: tm, kind: '备用站',
      q: num(x.q), oq: num(x.oq), river: String(x.rvnm || ''),
      source: '长江水文网（备用）', backup: true
    };
  }).filter(x => x.code && x.level != null);
}

module.exports = { fetchBackupWeather, fetchBackupWater, trendCnOf };
