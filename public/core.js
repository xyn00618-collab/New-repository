/* 摆摊每日算账助手 - 计算核心（纯函数，浏览器和 Node 都能用）
 * 只算用户自己填的数：不含任何市场价、批发价、行业数据。
 */
(function (root) {
  'use strict';

  // 默认值来自开工包，用户可在“成本设置”里改
  const DEFAULT_MATERIALS = [
    { key: 'noodle', name: '面条', amount: 150, unit: 'g', cost: 2.5 },
    { key: 'soup', name: '汤底', amount: 300, unit: 'ml', cost: 2 },
    { key: 'chashu', name: '叉烧', amount: 30, unit: 'g', cost: 3 },
    { key: 'egg', name: '鸡蛋', amount: 1, unit: '个', cost: 1.5 },
    { key: 'greens', name: '青菜', amount: 50, unit: 'g', cost: 0.5 },
    { key: 'seasoning', name: '调料葱花', amount: 0, unit: '', cost: 0.5 },
    { key: 'bowl', name: '一次性碗筷', amount: 1, unit: '套', cost: 1 },
  ];
  const DEFAULT_FIXED = [
    { key: 'stall', name: '摊位费', cost: 80 },
    { key: 'depreciation', name: '设备折旧', cost: 20 },
    { key: 'utilities', name: '水电燃气', cost: 30 },
  ];
  const DEFAULT_SETTINGS = { productName: '拉面', unit: '碗', price: 20, hours: 7, materials: DEFAULT_MATERIALS, fixed: DEFAULT_FIXED };
  // 空白模板：给别的摆摊类型从头填
  const BLANK_SETTINGS = { productName: '', unit: '份', price: 0, hours: 6, materials: [{ key: 'm1', name: '原料 1', amount: 0, unit: '', cost: 0 }], fixed: [{ key: 'stall', name: '摊位费', cost: 0 }] };
  const MATERIAL_UNITS = ['g', 'ml', '个', '片', '串', '根', '份', '套', ''];

  // 售卖单位（碗 / 份 / 杯 / 个…），只影响文字
  let U = '碗';
  const setUnit = (u) => { U = (typeof u === 'string' && u.trim()) ? u.trim().slice(0, 4) : '碗'; };
  const unit = () => U;
  const FREE_DAYS = 7;

  const clone = (x) => JSON.parse(JSON.stringify(x));
  const r2 = (x) => Math.round((x + Number.EPSILON) * 100) / 100;
  const sum = (arr, f) => arr.reduce((s, x) => s + (f ? f(x) : x), 0);

  const fmtMoney = (n) => r2(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const fmt1 = (n) => (Math.round(n * 10) / 10).toLocaleString('zh-CN', { maximumFractionDigits: 1 });
  const fmtPct = (n) => (Math.round(n * 1000) / 10).toFixed(1) + '%';

  // 用量换算：g -> kg，ml -> L
  function qtyText(m, bowls) {
    if (!m.unit || !m.amount) return '—';
    const total = m.amount * bowls;
    if (m.unit === 'g') return fmtNum(total / 1000) + 'kg';
    if (m.unit === 'ml') return fmtNum(total / 1000) + 'L';
    return fmtNum(total) + m.unit;
  }
  const fmtNum = (n) => (Math.round(n * 1000) / 1000).toLocaleString('zh-CN', { maximumFractionDigits: 3 });
  const perBowlText = (m) => (!m.unit || !m.amount ? '—' : m.amount + m.unit + ' / ' + U);

  const varPerBowl = (materials) => r2(sum(materials, (m) => Number(m.cost) || 0));
  const fixedTotal = (fixed) => r2(sum(fixed, (f) => Number(f.cost) || 0));

  // 一天的账。record 里存当天的单价、用料单价和固定成本快照，改设置不会改历史
  function calcDay(rec) {
    const bowls = Number(rec.bowls) || 0;
    const price = Number(rec.price) || 0;
    const hours = Number(rec.hours) || 0;
    const vpb = varPerBowl(rec.materials);
    const revenue = r2(price * bowls);
    const items = rec.materials.map((m) => ({ key: m.key, name: m.name, perBowl: perBowlText(m), qty: qtyText(m, bowls), unitCost: m.cost, cost: r2(m.cost * bowls) }));
    const variableCost = r2(sum(items, (i) => i.cost));
    const gross = r2(revenue - variableCost);
    const fixedCost = fixedTotal(rec.fixed);
    const net = r2(gross - fixedCost);
    const hourly = hours > 0 ? net / hours : null;
    return { date: rec.date, bowls, price, hours, varPerBowl: vpb, revenue, variableCost, gross, fixedCost, net, hourly, items };
  }

  function makeRecord(settings, input) {
    return {
      id: input.stallId + '|' + input.date,
      stallId: input.stallId,
      date: input.date,
      price: Number(input.price),
      bowls: Number(input.bowls),
      hours: Number(input.hours),
      materials: clone(settings.materials),
      fixed: clone(settings.fixed),
      demo: !!input.demo,
    };
  }

  // ---------- 日期（YYYY-MM-DD，按本地日历，周一为一周第一天） ----------
  const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d, 12); };
  const toDateStr = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  const addDays = (s, n) => { const dt = parseDate(s); dt.setDate(dt.getDate() + n); return toDateStr(dt); };
  const weekStart = (s) => { const dt = parseDate(s); const wd = (dt.getDay() + 6) % 7; dt.setDate(dt.getDate() - wd); return toDateStr(dt); };
  const md = (s) => s.slice(5);

  // ---------- 一段时间的汇总 ----------
  function stats(records) {
    const days = records.map(calcDay);
    const n = days.length;
    const bowls = sum(days, (d) => d.bowls);
    const revenue = r2(sum(days, (d) => d.revenue));
    const variableCost = r2(sum(days, (d) => d.variableCost));
    const fixedCost = r2(sum(days, (d) => d.fixedCost));
    const net = r2(sum(days, (d) => d.net));
    const hours = sum(days, (d) => d.hours);
    const itemTotals = {};
    days.forEach((d) => d.items.forEach((i) => {
      itemTotals[i.key] = itemTotals[i.key] || { name: i.name, cost: 0 };
      itemTotals[i.key].cost = r2(itemTotals[i.key].cost + i.cost);
    }));
    return {
      n, days, bowls, revenue, variableCost, fixedCost, net, hours, itemTotals,
      avgNet: n ? net / n : null,
      avgBowls: n ? bowls / n : null,
      avgPrice: bowls ? revenue / bowls : null,
      avgVarPerBowl: bowls ? variableCost / bowls : null,
      avgFixed: n ? fixedCost / n : null,
      avgHourly: hours ? net / hours : null,
    };
  }

  const inRange = (records, from, toExcl) => records.filter((r) => r.date >= from && r.date < toExcl).sort((a, b) => (a.date < b.date ? -1 : 1));

  // 周复盘：本周 vs 上周；本周 < 上周 < 上上周 = 连续两周下滑，标红
  function weeklyReview(records, wkStart) {
    const w = (k) => {
      const from = addDays(wkStart, -7 * k);
      return { from, to: addDays(from, 6), s: stats(inRange(records, from, addDays(from, 7))) };
    };
    const cur = w(0), prev = w(1), prev2 = w(2);
    const comparable = cur.s.n > 0 && prev.s.n > 0;
    const delta = comparable ? cur.s.avgNet - prev.s.avgNet : null;
    const declineTwoWeeks = comparable && prev2.s.n > 0 && cur.s.avgNet < prev.s.avgNet && prev.s.avgNet < prev2.s.avgNet;
    return { cur, prev, prev2, comparable, delta, declineTwoWeeks, driver: comparable ? driverOf(prev.s, cur.s) : null };
  }

  // 平均日净利的变化拆成四块（加起来正好等于变化量）：
  // 日均净利 = 日均碗数 × (平均单价 − 平均每碗用料) − 日均固定成本
  function driverOf(a, b) {
    const parts = [
      { key: 'bowls', effect: (b.avgBowls - a.avgBowls) * (a.avgPrice - a.avgVarPerBowl), from: a.avgBowls, to: b.avgBowls },
      { key: 'price', effect: (b.avgPrice - a.avgPrice) * b.avgBowls, from: a.avgPrice, to: b.avgPrice },
      { key: 'cost', effect: -(b.avgVarPerBowl - a.avgVarPerBowl) * b.avgBowls, from: a.avgVarPerBowl, to: b.avgVarPerBowl },
      { key: 'fixed', effect: -(b.avgFixed - a.avgFixed), from: a.avgFixed, to: b.avgFixed },
    ].map((p) => ({ ...p, effect: Number.isFinite(p.effect) ? p.effect : 0 }));
    const main = parts.reduce((m, p) => (Math.abs(p.effect) > Math.abs(m.effect) ? p : m), parts[0]);
    return { parts, main };
  }

  function driverText(d) {
    const up = (a, b) => (b >= a ? '涨' : '降');
    const m = d.main;
    if (Math.abs(m.effect) < 0.005) return `销量、单价、用料和固定成本都没变`;
    if (m.key === 'bowls') return `主要原因是日均销量从 ${fmt1(m.from)} ${U}${up(m.from, m.to)}到 ${fmt1(m.to)} ${U}`;
    if (m.key === 'price') return `主要原因是平均单价从 ${fmtMoney(m.from)} 元${up(m.from, m.to)}到 ${fmtMoney(m.to)} 元`;
    if (m.key === 'cost') return `主要原因是每${U}用料从 ${fmtMoney(m.from)} 元${up(m.from, m.to)}到 ${fmtMoney(m.to)} 元`;
    return `主要原因是日均固定成本从 ${fmtMoney(m.from)} 元${up(m.from, m.to)}到 ${fmtMoney(m.to)} 元`;
  }

  const declineAdvice = () => `连续两周下滑，先查是${U}数掉了还是用料涨了。`;

  // AI 周复盘（本地规则版）：三句话，每句带数字和出处
  function localReview(records, wkStart) {
    const wr = weeklyReview(records, wkStart);
    const { cur, prev } = wr;
    if (!cur.s.n) return { sentences: ['这一周还没有记录，先记几天再来复盘。'], wr };
    const src = (w) => `（出处：你记的 ${md(w.from)} 至 ${md(w.to)}，共 ${w.s.n} 天）`;
    const s = [];
    if (wr.comparable) {
      const d = wr.delta;
      const trend = Math.abs(d) < 0.005 ? '和上周持平' : `比上周 ${fmtMoney(prev.s.avgNet)} 元${d > 0 ? '涨' : '跌'}了 ${fmtMoney(Math.abs(d))} 元`;
      s.push(`本周平均日净利 ${fmtMoney(cur.s.avgNet)} 元，${trend}，${driverText(wr.driver)}${src(cur)}。`);
    } else {
      s.push(`本周平均日净利 ${fmtMoney(cur.s.avgNet)} 元，日均 ${fmt1(cur.s.avgBowls)} ${U}；上周没有记录，暂时没法对比${src(cur)}。`);
    }
    const top = Object.values(cur.s.itemTotals).sort((a, b) => b.cost - a.cost)[0];
    if (top && cur.s.variableCost > 0) {
      s.push(`用料成本占比最高的是${top.name}，本周 ${fmtMoney(top.cost / cur.s.n)} 元 / 天，占变动成本 ${fmtPct(top.cost / cur.s.variableCost)}${src(cur)}。`);
    }
    s.push(wr.declineTwoWeeks
      ? `${declineAdvice()}本周 ${fmtMoney(cur.s.avgNet)} 元 < 上周 ${fmtMoney(prev.s.avgNet)} 元 < 上上周 ${fmtMoney(wr.prev2.s.avgNet)} 元，不要先换品。`
      : `没有连续两周下滑；下周继续每天记，先盯住日均销量（本周 ${fmt1(cur.s.avgBowls)} ${U}）和每${U}用料（本周 ${fmtMoney(cur.s.avgVarPerBowl)} 元）这两个数。`);
    return { sentences: s, wr };
  }

  // 三档情景
  function scenario(settings, bowls) {
    return calcDay({ date: '', price: settings.price, bowls, hours: settings.hours, materials: settings.materials, fixed: settings.fixed });
  }

  // 进货清单：全部按“每碗用量 × 碗数”算，进货价用用户自己填的每碗成本
  function purchaseList(settings, bowlsPerDay, days) {
    const total = bowlsPerDay * days;
    const d = scenario(settings, total);
    return { totalBowls: total, items: d.items, totalCost: d.variableCost, revenue: d.revenue, gross: d.gross };
  }

  // 定价测算：掉量由用户自己填，不编弹性
  function pricingTest(settings, baseBowls, newPrice, newBowls) {
    const base = scenario(settings, baseBowls);
    const next = calcDay({ date: '', price: newPrice, bowls: newBowls, hours: settings.hours, materials: settings.materials, fixed: settings.fixed });
    const margin = newPrice - base.varPerBowl;
    // 新单价下净利 = 原净利 时的碗数：N × (新单价 − 每碗用料) − 固定成本 = 原净利
    const breakEven = margin > 0 ? (base.net + base.fixedCost) / margin : null;
    return { base, next, dRevenue: r2(next.revenue - base.revenue), dGross: r2(next.gross - base.gross), dNet: r2(next.net - base.net), breakEven, margin };
  }

  // 改了成本设置后：fromDate 当天和以后的记录按新设置重算；更早的记录保留当时的数。
  // 单价、工时只有在记录里还是旧默认值时才跟着改（当天手动填过的不动）。
  function applySettingsFrom(records, oldS, newS, fromDate) {
    let n = 0;
    records.forEach((r) => {
      if (r.date < fromDate) return;
      r.materials = clone(newS.materials);
      r.fixed = clone(newS.fixed);
      if (r.price === oldS.price) r.price = newS.price;
      if (r.hours === oldS.hours) r.hours = newS.hours;
      n++;
    });
    return n;
  }

  function monthReport(records, ym) {
    const list = records.filter((r) => r.date.slice(0, 7) === ym).sort((a, b) => (a.date < b.date ? -1 : 1));
    return { ym, s: stats(list) };
  }

  // AI 周复盘的提示词（BYOK：浏览器用用户自己的 Key 直接发给服务商）
  const aiSystemPrompt = () => [
    `你是摆摊账本的复盘助手。只根据用户给的记录写复盘。字段：date 日期，bowls 当天卖出数量（单位：${U}），price 单价，revenue 收入，variableCost 变动成本，net 净利，hourly 时薪；金额单位元。`,
    '输出正好三句话，每句一行，以“1. ”“2. ”“3. ”开头，每句都要带具体数字，并注明出处（哪几天的记录）。',
    '第 1 句：最近 7 天平均日净利和之前几天比，是涨了还是跌了、差多少元。',
    `第 2 句：主要原因是销量变了、每${U}变动成本变了，还是单价变了，给出前后数字。`,
    `第 3 句：下一周先查什么。如果连续下滑，只说“先查是${U}数掉了还是用料涨了”。`,
    '红线：不编市场价、批发价或行业数据；不说某个品类能赚多少；不建议换品、换点位、换品牌；不给投资、法律、医疗建议。',
    '记录里没有的数字不要写。记录不足以下结论时直接说明“记录天数不够，先继续记”。',
  ].join('\n');
  const aiUserMessage = (records) => '我最近的记录（JSON，金额单位元）：\n' + JSON.stringify(records);
  const parseAiLines = (text) => String(text).split(/\n+/).map((l) => l.replace(/^\s*\d+[.、)]\s*/, '').trim()).filter(Boolean).slice(0, 6);

  const api = {
    aiSystemPrompt, aiUserMessage, parseAiLines, BLANK_SETTINGS, MATERIAL_UNITS, setUnit, unit, declineAdvice,
    DEFAULT_SETTINGS, FREE_DAYS, clone, r2, fmtMoney, fmt1, fmtPct, qtyText, perBowlText, varPerBowl, fixedTotal,
    calcDay, makeRecord, parseDate, toDateStr, addDays, weekStart, md, stats, inRange, weeklyReview, driverOf, driverText,
    localReview, scenario, purchaseList, pricingTest, monthReport, applySettingsFrom,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LedgerCore = api;
})(this);
