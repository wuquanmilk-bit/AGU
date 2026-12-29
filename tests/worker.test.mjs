import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

let pass = 0;
// 期望值里的“当天”必须跟随运行日期，否则跨天运行会误报
const TODAY_CN = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
const fails = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fails.push(name); console.log('  FAIL ' + name + (extra ? ' :: ' + extra : '')); }
}

const sqlite = new DatabaseSync(':memory:');
sqlite.exec(`
create table margin_daily (
  trade_date text primary key,
  financing_yuan real, lending_yuan real, total_yuan real,
  source text, source_payload text, fetched_at text
);
create table futures_daily (
  trade_date text primary key,
  citic_delta integer, market_delta integer, payload text, fetched_at text
);
create table sync_runs (
  id integer primary key autoincrement,
  started_at text, finished_at text, status text,
  rows_seen integer, rows_written integer, message text
);
`);

function stmt(sql, params = []) {
  return {
    bind(...args) { return stmt(sql, args); },
    all() { return { results: sqlite.prepare(sql).all(...params) }; },
    first() { return sqlite.prepare(sql).get(...params) ?? null; },
    run() { return this.__exec(); },
    __exec() {
      if (/^\s*(select|with)/i.test(sql)) {
        return { results: sqlite.prepare(sql).all(...params), meta: { changes: 0 } };
      }
      const r = sqlite.prepare(sql).run(...params);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  };
}
const DB = { prepare: sql => stmt(sql), batch: async list => list.map(s => s.__exec()) };

// 种子数据：2026-11-30(一) ~ 2026-12-29，含跨周、跨月
const seed = [
  ['2026-11-30', 100], ['2026-12-01', 101], ['2026-12-04', 104],
  ['2026-12-07', 107], ['2026-12-08', 108], ['2026-12-11', 111],
  ['2026-12-14', 114], ['2026-12-15', 115], ['2026-12-18', 118],
  ['2026-12-21', 121], ['2026-12-22', 122], ['2026-12-25', 125],
  ['2026-12-28', 128], ['2026-12-29', 129]
];
const ins = sqlite.prepare(`insert into margin_daily values (?,?,?,?,'t','{}',?)`);
for (const [d, v] of seed) ins.run(d, v * 1e8, 2 * 1e8, (v + 2) * 1e8, '2026-12-29T00:00:00Z');

// 东财 mock：pages=2，第一页 3 条（远小于 500，旧代码会误判结束）
const page1 = [['2026-12-24', 200], ['2026-12-25', 201], ['2026-12-26', 202]]
  .map(([d, v]) => ({ DIM_DATE: d + ' 00:00:00', RZYE: v * 1e8, RQYE: 1e8, RZRQYE: (v + 1) * 1e8 }));
const page2 = [['2026-12-27', 300], ['2026-12-28', 301]]
  .map(([d, v]) => ({ DIM_DATE: d, RZYE: v * 1e8, RQYE: 1e8, RZRQYE: (v + 1) * 1e8 }));

let fetchCalls = [];
globalThis.fetch = async (url) => {
  const page = Number(new URL(url).searchParams.get('pageNumber'));
  fetchCalls.push(page);
  const data = page === 1 ? page1 : page === 2 ? page2 : [];
  return new Response(JSON.stringify({ success: true, result: { pages: 2, data } }), { status: 200 });
};

const env = { DB, ASSETS: null, SYNC_TOKEN: 'secret', ALLOWED_ORIGINS: 'https://a.com' };
const call = (path, init = {}) => worker.fetch(new Request('https://x.dev' + path, init), env, {});

console.log('\n[health]');
{
  const r = await call('/api/health');
  const b = await r.json();
  check('200', r.status === 200);
  check('count=14', b.count === 14, JSON.stringify(b.count));
  check('latestDate', b.latestDate === '2026-12-29', b.latestDate);
  check('targetEndDate 为当天', b.targetEndDate === TODAY_CN, b.targetEndDate);
}

console.log('\n[summary 首屏汇总]');
{
  const r = await call('/api/summary');
  const b = await r.json();
  check('200', r.status === 200);
  check('今日日期', b.today === TODAY_CN, b.today);
  check('最新日期', b.latest.date === '2026-12-29', b.latest && b.latest.date);
  check('上一交易日', b.day.fromDate === '2026-12-28', b.day && b.day.fromDate);
  check('较昨日 +1 亿', b.day.total.abs === 1 && b.day.total.pct === 0.77, JSON.stringify(b.day.total));
  check('本周基准为上周五', b.week.fromDate === '2026-12-25' && b.week.monday === '2026-12-28', JSON.stringify(b.week));
  check('本周 +4 亿', b.week.total.abs === 4 && b.week.total.pct === 3.15, JSON.stringify(b.week.total));
  check('分项变化', b.day.financing.abs === 1 && b.day.lending.abs === 0, JSON.stringify([b.day.financing, b.day.lending]));
}

console.log('\n[data daily]');
{
  const b = await (await call('/api/data?start=2026-12-01&end=2026-12-29&limit=3')).json();
  check('返回 3 条', b.count === 3, String(b.count));
  check('取的是最近 3 天', b.data.map(r => r.date).join() === '2026-12-25,2026-12-28,2026-12-29', b.data.map(r => r.date).join());
  check('升序', b.data[0].date < b.data[2].date);
  check('单位换成亿元', Math.abs(b.data[2].financing - 129) < 1e-9, String(b.data[2].financing));
}

console.log('\n[data weekly / monthly]');
{
  const w = await (await call('/api/data?start=2026-12-14&end=2026-12-29&period=weekly')).json();
  check('周线 3 个周期', w.count === 3, JSON.stringify(w.data.map(r => r.period)));
  check('周一为周起点', w.data[0].period === '2026-12-14', w.data[0].period);
  check('取周内最后交易日', w.data[0].date === '2026-12-18', w.data[0].date);
  const m = await (await call('/api/data?period=monthly&start=2026-12-01&end=2026-12-29')).json();
  check('月线 1 个周期', m.count === 1 && m.data[0].period === '2026-12', JSON.stringify(m.data));
}

console.log('\n[参数校验]');
{
  check('非法 period → 400', (await call('/api/data?period=quarter')).status === 400);
  check('非法日期 → 400', (await call('/api/data?start=2026/12/01')).status === 400);
  check('start>end → 400', (await call('/api/data?start=2026-12-29&end=2026-12-01')).status === 400);
  const big = await (await call('/api/data?limit=999999')).json();
  check('limit 上限截断', big.limit === 10000, String(big.limit));
}

console.log('\n[路由 / 方法]');
{
  check('未知路由 404', (await call('/api/nope')).status === 404);
  check('GET /api/sync → 405', (await call('/api/sync')).status === 405);
  const pre = await call('/api/data', { method: 'OPTIONS', headers: { Origin: 'https://a.com' } });
  check('OPTIONS 204', pre.status === 204);
  check('白名单回显 origin', pre.headers.get('access-control-allow-origin') === 'https://a.com', pre.headers.get('access-control-allow-origin'));
  check('Vary: Origin', pre.headers.get('vary') === 'Origin');
  const evil = await call('/api/health', { headers: { Origin: 'https://evil.com' } });
  check('非白名单不下发 CORS 头', evil.headers.get('access-control-allow-origin') === null);
}

console.log('\n[同步节流]');
{
  // 3 小时前的同步记录：旧代码按字符串比较会误判为「15 分钟内」
  sqlite.prepare('insert into sync_runs (started_at,status) values (?,?)')
    .run(new Date(Date.now() - 3 * 3600e3).toISOString(), 'success');
  fetchCalls = [];
  const r = await call('/api/sync', { method: 'POST' });
  const b = await r.json();
  check('3 小时前的记录不阻塞', r.status === 200, r.status + ' ' + JSON.stringify(b));
  check('分页拉满 2 页', fetchCalls.filter((n) => n > 0).join() === '1,2', fetchCalls.join());
  check('合并 5 条', b.rowsSeen === 5, String(b.rowsSeen));
  check('写入 5 条', b.rowsWritten === 5, String(b.rowsWritten));
  const latest = await (await call('/api/data?limit=1')).json();
  check('入库后最新日期=12-29', latest.data[0].date === '2026-12-29', latest.data[0].date);

  const again = await call('/api/sync', { method: 'POST' });
  check('15 分钟内再次同步 → 429', again.status === 429, String(again.status));
  check('带 retry-after', Number(again.headers.get('retry-after')) > 0, again.headers.get('retry-after'));
}

console.log('\n[鉴权]');
{
  check('无 token → 401', (await call('/api/admin/status')).status === 401);
  check('错 token → 401', (await call('/api/admin/status', { headers: { Authorization: 'Bearer x' } })).status === 401);
  const ok = await call('/api/admin/status', { headers: { Authorization: 'Bearer secret' } });
  check('对 token → 200', ok.status === 200);
  const noTokenEnv = await worker.fetch(new Request('https://x.dev/api/admin/status', { headers: { Authorization: 'Bearer undefined' } }), { DB, ASSETS: null }, {});
  check('未配置 SYNC_TOKEN → 503', noTokenEnv.status === 503, String(noTokenEnv.status));
}

console.log('\n[错误不外泄]');
{
  sqlite.exec('drop table margin_daily');
  const r = await call('/api/health');
  const b = await r.json();
  check('500 通用文案', r.status === 500 && b.error === '服务内部错误，请稍后重试', JSON.stringify(b));
}

console.log('\n[股指期货持仓]');
{
  const citic = Buffer.from([0xd6, 0xd0, 0xd0, 0xc5, 0xc6, 0xda, 0xbb, 0xf5]).toString('latin1') + 'T';
  const line = (longM, lq, ld, shortM, sq, sd) =>
    ['20261228', 'IF2701', '1', 'M', '900', '0', longM, lq, ld, shortM, sq, sd].join(',');
  const csv = [
    line(citic, 1000, 50, citic, 800, 10),
    line('OTHER', 300, 5, 'OTHER', 200, -3)
  ].join('\r\n');
  const body = Buffer.from(csv, 'latin1');

  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/202612/28/')) return new Response(body, { status: 200 });
    return new Response('not found', { status: 404 });
  };

  const r = await worker.fetch(new Request('https://x.dev/api/futures'), {}, {});
  const b = await r.json();
  globalThis.fetch = prev;

  check('接口 200', r.status === 200, String(r.status));
  check('回退到 2026-12-28', b.date === '2026-12-28', String(b.date));
  check('中信净多单变化 = 多单增 − 空单增', b.products[0].citic.delta === 40, String(b.products[0].citic.delta));
  check('中信净持仓 = 多 − 空', b.products[0].citic.net === 200, String(b.products[0].citic.net));
  check('全市场净多单变化', b.products[0].all.delta === 48, String(b.products[0].all.delta));
  check('合计等于四品种之和', b.total.citicDelta === b.products.reduce((a, x) => a + x.citic.delta, 0), String(b.total.citicDelta));
}

console.log('\n[股指期货 · 入库与历史]');
{
  const citic = Buffer.from([0xd6, 0xd0, 0xd0, 0xc5, 0xc6, 0xda, 0xbb, 0xf5]).toString('latin1') + 'T';
  const line = (longM, lq, ld, shortM, sq, sd) =>
    ['20261229', 'IF2701', '1', 'M', '900', '0', longM, lq, ld, shortM, sq, sd].join(',');
  const body = Buffer.from([line(citic, 1000, 50, citic, 800, 10), line('OTHER', 300, 5, 'OTHER', 200, -3)].join('\r\n'), 'latin1');
  const payload = JSON.stringify({
    products: [{ code: 'IF', name: '沪深300', citic: { net: -100, delta: 20, long: 300, short: 400 }, all: { net: -50, delta: 8 } }],
    total: { citicDelta: 20, allDelta: 8 }
  });
  sqlite.exec('delete from futures_daily');
  const ins = sqlite.prepare('insert into futures_daily values (?,?,?,?,?)');
  ins.run('2026-12-25', -30, 12, payload, '2026-12-25T08:00:00Z');
  ins.run('2026-12-28', 20, 8, payload, '2026-12-28T08:00:00Z');

  const r = await worker.fetch(new Request('https://x.dev/api/futures?start=2026-12-01'), { DB, ASSETS: null }, {});
  const b = await r.json();
  check('读库返回最新交易日', b.date === '2026-12-28', String(b.date));
  check('最新明细来自 payload', b.products[0].citic.delta === 20, JSON.stringify(b.products[0]));
  check('历史两条升序', b.history.map((x) => x.date).join() === '2026-12-25,2026-12-28', JSON.stringify(b.history));
  check('历史字段映射', b.history[1].citicDelta === 20 && b.history[0].marketDelta === 12, JSON.stringify(b.history));

  // 补数据：只补缺的交易日（2026-12-29），已存在的不重复抓
  sqlite.exec(`create table if not exists margin_daily (
    trade_date text primary key, financing_yuan real, lending_yuan real, total_yuan real,
    source text, source_payload text, fetched_at text)`);
  sqlite.exec('delete from sync_runs');

  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('datacenter-web')) {
      const data = [{ DIM_DATE: '2026-12-29 00:00:00', RZYE: 1e8, RQYE: 1e8, RZRQYE: 2e8 }];
      return new Response(JSON.stringify({ success: true, result: { pages: 1, data } }), { status: 200 });
    }
    if (u.includes('/202612/29/')) return new Response(body, { status: 200 });
    return new Response('nf', { status: 404 });
  };
  const sync = await worker.fetch(new Request('https://x.dev/api/sync', { method: 'POST' }), { DB, ASSETS: null }, {});
  const sb = await sync.json();
  globalThis.fetch = prevFetch;
  const count = sqlite.prepare('select count(*) as c from futures_daily').get().c;
  check('同步后补上 12-29', count === 3, String(count));
  check('同步报告带期指结果', sb.futures && sb.futures.written >= 1, JSON.stringify(sb.futures));
}

console.log(`\n结果：${pass} 通过，${fails.length} 失败`);
if (fails.length) { console.log('失败项：' + fails.join(' | ')); process.exit(1); }
