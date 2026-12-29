// 一次性脚本：从东方财富拉 2024-01-01 起的两融历史，导出可直接灌入 D1 的 SQL
// 用法：node scripts/fetch-history.mjs [START_DATE]
import fs from 'node:fs/promises';
import path from 'node:path';

const START = process.argv[2] || '2024-01-01';
const OUT = path.resolve(process.argv[3] || 'data/margin_history.sql');
const API = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const PAGE_SIZE = 500;
const MAX_PAGES = 80;

const headers = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  Referer: 'https://data.eastmoney.com/rzrq/',
  Accept: 'application/json, text/plain, */*'
};

async function fetchPage(pageNumber) {
  const url =
    `${API}?reportName=RPTA_RZRQ_LSHJ&columns=DIM_DATE,RZYE,RQYE,RZRQYE` +
    `&pageNumber=${pageNumber}&pageSize=${PAGE_SIZE}` +
    `&sortColumns=DIM_DATE&sortTypes=-1&source=WEB&client=WEB` +
    `&filter=${encodeURIComponent(`(DIM_DATE>='${START}')`)}`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!body?.result) return { rows: [], pages: 0 };
      return { rows: body.result.data || [], pages: body.result.pages || 0 };
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise(r => setTimeout(r, 800 * attempt));
    }
  }
  return { rows: [], pages: 0 };
}

const byDate = new Map();
let totalPages = 1;

for (let page = 1; page <= Math.min(totalPages, MAX_PAGES); page++) {
  const { rows, pages } = await fetchPage(page);
  if (page === 1) totalPages = pages || 1;
  if (!rows.length) break;
  for (const row of rows) {
    const date = String(row.DIM_DATE || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < START) continue;
    const rz = Math.round(Number(row.RZYE));
    const rq = Math.round(Number(row.RQYE));
    const total = Math.round(Number(row.RZRQYE));
    if (![rz, rq, total].every(Number.isFinite)) continue;
    byDate.set(date, { date, rz, rq, total });
  }
  console.log(`page ${page}/${totalPages} -> 累计 ${byDate.size} 条`);
  if (page >= totalPages) break;
}

const rows = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
if (!rows.length) {
  console.error('没有取到数据，检查网络或接口字段');
  process.exit(1);
}

const mismatch = rows.filter(r => Math.abs(r.total - (r.rz + r.rq)) / r.total > 0.001);
const fetchedAt = new Date().toISOString();
const values = rows
  .map(
    r =>
      `('${r.date}', ${r.rz}, ${r.rq}, ${r.total}, 'eastmoney:RPTA_RZRQ_LSHJ', '{}', '${fetchedAt}')`
  )
  .join(',\n');

const sql = `-- 沪深京 A 股两融余额历史（${rows[0].date} ~ ${rows[rows.length - 1].date}，共 ${rows.length} 个交易日）
-- 来源：东方财富 datacenter RPTA_RZRQ_LSHJ，金额单位：元
-- 导入方式：
--   npx wrangler d1 execute a-share-margin-db --remote --file=./data/margin_history.sql
-- 用 INSERT OR REPLACE，重复执行不会报主键冲突，也不会产生重复行。
-- 列顺序与 Worker 的 UPSERT 保持一致；source_payload 留空对象，仅占位不占空间。

INSERT OR REPLACE INTO margin_daily
  (trade_date, financing_yuan, lending_yuan, total_yuan, source, source_payload, fetched_at)
VALUES
${values};
`;

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, sql, 'utf8');

console.log('\n完成');
console.log('区间:', rows[0].date, '~', rows[rows.length - 1].date);
console.log('条数:', rows.length);
console.log('余额偏差 >0.1% 的行:', mismatch.length);
console.log('输出:', OUT);
console.log('最近一条:', JSON.stringify(rows[rows.length - 1]));
