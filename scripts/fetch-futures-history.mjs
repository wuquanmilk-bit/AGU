/**
 * 抓中金所每日持仓排名，生成可直接导入 D1 的 futures_daily 历史 SQL。
 *
 * 用法：
 *   node scripts/fetch-futures-history.mjs [START] [OUT]
 *   node scripts/fetch-futures-history.mjs 2024-01-01 data/futures_history.sql
 *
 * 口径与线上 Worker 完全一致：
 *   中信净多单变化 = Σ(中信期货多单增减) − Σ(中信期货空单增减)
 *   全市场净多单变化 = Σ(前20会员多单增减) − Σ(前20会员空单增减)
 */
import fs from 'node:fs';
import path from 'node:path';

const START = process.argv[2] || '2024-01-01';
const OUT = process.argv[3] || 'data/futures_history.sql';
const END = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());

const PRODUCTS = [
  { code: 'IH', name: '上证50' },
  { code: 'IF', name: '沪深300' },
  { code: 'IC', name: '中证500' },
  { code: 'IM', name: '中证1000' }
];
const CITIC_PREFIX = [0xd6, 0xd0, 0xd0, 0xc5, 0xc6, 0xda, 0xbb, 0xf5];
const CONCURRENCY = 3;

const decoder = new TextDecoder('gbk');

function isCitic(name) {
  if (name.length < 4) return false;
  const bytes = Buffer.from(name, 'utf8');
  return name.startsWith('中信期货');
}

function summarize(text) {
  const acc = {
    citicLong: 0, citicShort: 0, citicLongDelta: 0, citicShortDelta: 0,
    allLong: 0, allShort: 0, allLongDelta: 0, allShortDelta: 0, rows: 0
  };

  for (const raw of text.split(/\r?\n/)) {
    const cells = raw.split(',');
    if (cells.length < 12) continue;
    if (!/^\d{8}$/.test(cells[0])) continue;

    const longQty = Number(cells[7]) || 0;
    const longDelta = Number(cells[8]) || 0;
    const shortQty = Number(cells[10]) || 0;
    const shortDelta = Number(cells[11]) || 0;

    acc.rows += 1;
    acc.allLong += longQty;
    acc.allShort += shortQty;
    acc.allLongDelta += longDelta;
    acc.allShortDelta += shortDelta;

    if (isCitic(cells[6])) { acc.citicLong += longQty; acc.citicLongDelta += longDelta; }
    if (isCitic(cells[9])) { acc.citicShort += shortQty; acc.citicShortDelta += shortDelta; }
  }

  if (!acc.rows) return null;
  return {
    citic: {
      net: acc.citicLong - acc.citicShort,
      delta: acc.citicLongDelta - acc.citicShortDelta,
      long: acc.citicLong,
      short: acc.citicShort
    },
    all: { net: acc.allLong - acc.allShort, delta: acc.allLongDelta - acc.allShortDelta }
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchProduct(date, code) {
  const compact = date.replace(/-/g, '');
  const url = `http://www.cffex.com.cn/sj/ccpm/${compact.slice(0, 6)}/${compact.slice(6, 8)}/${code}_1.csv`;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; agu-dashboard/1.0)' },
        signal: AbortSignal.timeout(15000)
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.byteLength < 200) throw new Error('内容过短');
      return summarize(decoder.decode(buffer));
    } catch (error) {
      if (attempt === 3) return null;
      await sleep(600 * attempt);
    }
  }
  return null;
}

async function loadDay(date) {
  const summaries = await Promise.all(PRODUCTS.map((p) => fetchProduct(date, p.code)));
  const products = [];
  let citicDelta = 0;
  let marketDelta = 0;

  summaries.forEach((summary, index) => {
    if (!summary) return;
    products.push({ code: PRODUCTS[index].code, name: PRODUCTS[index].name, ...summary });
    citicDelta += summary.citic.delta;
    marketDelta += summary.all.delta;
  });

  if (products.length < 2) return null;
  return { date, products, citicDelta, marketDelta };
}

function* weekdays(start, end) {
  const cursor = new Date(start + 'T00:00:00Z');
  const last = new Date(end + 'T00:00:00Z');
  while (cursor <= last) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) yield cursor.toISOString().slice(0, 10);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
}

const dates = [...weekdays(START, END)];
console.log(`区间 ${START} ~ ${END}，工作日 ${dates.length} 个，开始抓取…`);

const rows = [];
let index = 0;

async function worker() {
  while (index < dates.length) {
    const date = dates[index];
    index += 1;
    const day = await loadDay(date);
    if (day) {
      rows.push(day);
      console.log(`  ok ${date} 中信合计 ${day.citicDelta} / 全市场 ${day.marketDelta}`);
    } else {
      console.log(`  -- ${date} 无数据（休市或抓取失败）`);
    }
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, worker));

rows.sort((a, b) => (a.date < b.date ? -1 : 1));

const esc = (value) => String(value).replace(/'/g, "''");
const header = `-- 股指期货每日持仓（中信期货 vs 前20会员），${START} ~ ${END}
-- 导入前先建表：
--   npx wrangler d1 execute a-share-margin-db --remote --file=./docs/futures-schema.sql
-- 再导入：
--   npx wrangler d1 execute a-share-margin-db --remote --file=./${OUT}

`;

let sql = header;
for (let i = 0; i < rows.length; i += 60) {
  const chunk = rows.slice(i, i + 60);
  sql += 'INSERT INTO futures_daily (trade_date, citic_delta, market_delta, payload, fetched_at) VALUES\n';
  sql += chunk.map((day) => {
    const payload = JSON.stringify({ products: day.products, total: { citicDelta: day.citicDelta, allDelta: day.marketDelta } });
    return `('${day.date}', ${day.citicDelta}, ${day.marketDelta}, '${esc(payload)}', '${new Date().toISOString()}')`;
  }).join(',\n');
  sql += '\nON CONFLICT(trade_date) DO UPDATE SET citic_delta=excluded.citic_delta, market_delta=excluded.market_delta, payload=excluded.payload, fetched_at=excluded.fetched_at;\n\n';
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, sql);
console.log(`\n写入 ${OUT}：${rows.length} 个交易日，${(Buffer.byteLength(sql) / 1024).toFixed(0)} KB`);
