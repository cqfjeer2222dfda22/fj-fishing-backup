'use strict';
/* 备采集器常驻循环：立刻采一次，之后每 30 分钟一次。
 * 跑法：node loop.js   停止：Ctrl+C
 * 用于在家用电脑/ Nas 上常驻；云函数/定时任务不用这个文件。 */
const collector = require('./collector.js');
const MIN = +(process.env.INTERVAL_MINUTES || 30);

async function tick() {
  try { await collector.once(); }
  catch (e) { console.error('[备采集] 本轮失败，下一轮重试：', e.message); }
}
console.log('[备采集] 常驻启动，间隔', MIN, '分钟');
tick();
setInterval(tick, MIN * 60 * 1000);
