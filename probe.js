'use strict';
/* 只读联机探测：不写任何文件，专门用来验证「GitHub Actions 的境外机器能不能拉到数据」。
 * 在 Actions 里手动触发 mode=probe 就会跑这个；本地也能直接 node probe.js。 */
const c = require('./collector.js');

(async () => {
  const t0 = Date.now();
  let ok = true;
  console.log('===== 备用采集器 · 联机探测 =====');
  console.log('运行节点：', process.version, '/', process.platform, '/ UTC', new Date().toISOString());

  try {
    const w = await c.getWeather();
    const n = Object.keys(w.districts).length;
    console.log('天气 38 区县：', n, n >= 30 ? 'OK' : 'FAIL');
    if (n < 30) ok = false;
    console.log('16 天日预报：', w.daily ? Object.keys(w.daily).length + ' 区县' : '未取到（不影响）');
  } catch (e) {
    console.log('天气 FAIL：', e.message); ok = false;
  }

  try {
    const r = await c.getWater();
    const kinds = {};
    r.stations.forEach(s => kinds[s.kind] = (kinds[s.kind] || 0) + 1);
    console.log('水位站：', r.stations.length, '分类：', JSON.stringify(kinds));
    console.log('主站 60106300 奉节(二)：', r.stations.some(s => s.code === '60106300') ? 'OK' : '本次未返回（接口会波动）');
    if (r.stations.length < 5) { console.log('水位 FAIL：站点不足 5 个'); ok = false; }
    if (r.errors.length) console.log('接口错误：', r.errors.join(' | '));
    console.log('样例：', r.stations.slice(0, 5).map(s => s.name + '/' + s.code + '=' + s.level + 'm').join(', '));
  } catch (e) {
    console.log('水位 FAIL：', e.message); ok = false;
  }

  console.log('耗时：', ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log(ok ? '===== 探测通过 =====' : '===== 探测未通过 =====');
  process.exit(ok ? 0 : 1);
})();
