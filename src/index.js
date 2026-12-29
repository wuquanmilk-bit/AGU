/**
 * 两融（融资融券）数据看板 · Cloudflare Worker
 *
 * 绑定（wrangler.toml）：
 *   DB               D1 数据库（表：margin_daily、sync_runs）
 *   ASSETS           静态资源（前端页面）
 *   SYNC_TOKEN       管理接口令牌（Authorization: Bearer <token>）
 *   ALLOWED_ORIGINS  可选，跨域白名单，逗号分隔；不配置时回显请求 Origin
 *
 * 路由：
 *   GET  /api/health            库内数据量与最近一次同步状态
 *   GET  /api/summary           最新余额 + 较上一交易日 / 本周变化（看板首屏）
 *   GET  /api/data              ?start=&end=&period=daily|weekly|monthly|yearly&limit=
 *   POST /api/sync              手动增量同步（15 分钟节流）
 *   POST /api/admin/backfill    全量回填（需 SYNC_TOKEN）
 *   GET  /api/admin/status      同步记录（需 SYNC_TOKEN）
 */

const EASTMONEY_API = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const EASTMONEY_REPORT = 'RPTA_RZRQ_LSHJ';

// 东财 datacenter 单页上限为 500 条，超过会被截断，必须按实际返回条数判断翻页
const EASTMONEY_PAGE_SIZE = 500;
const MAX_PAGES = 40;

const MIN_DATE = '2024-01-01';
const DAY_MS = 86_400_000;

/** 增量同步回溯窗口（天） */
const SYNC_WINDOW_DAYS = { manual: 20, cron: 35 };
/** 手动同步节流窗口（分钟） */
const SYNC_THROTTLE_MINUTES = 15;

const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 20_000;
const MAX_QUERY_LIMIT = 10_000;
const INSERT_BATCH_SIZE = 80;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 带 HTTP 语义的错误：status 决定响应码，message 可直接返回给调用方 */
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

const chinaDateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

function todayChina(date = new Date()) {
  return chinaDateFormatter.format(date);
}

function daysAgoChina(days) {
  return todayChina(new Date(Date.now() - days * DAY_MS));
}

function clampStart(date) {
  return date < MIN_DATE ? MIN_DATE : date;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers
    }
  });
}

function splitList(value) {
  return String(value || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowList = splitList(env.ALLOWED_ORIGINS);

  let allowOrigin = null;
  if (allowList.length) {
    allowOrigin = origin && allowList.includes(origin) ? origin : null;
  } else {
    allowOrigin = origin || '*';
  }

  const headers = {
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-max-age': '86400',
    // 回显 Origin 时必须声明 Vary，否则 CDN / 浏览器会缓存错跨域头
    vary: 'Origin'
  };

  if (allowOrigin) headers['access-control-allow-origin'] = allowOrigin;
  return headers;
}

function intParam(raw, { fallback, min = 1, max = Number.MAX_SAFE_INTEGER }) {
  const value = Number(raw);
  if (raw === null || raw === undefined || raw === '' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(Math.floor(value), min), max);
}

function dateOnly(value) {
  if (!value) return null;
  const match = String(value).match(/\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function requireAdmin(request, env) {
  const expected = env.SYNC_TOKEN;
  if (!expected) throw new HttpError(503, '未配置 SYNC_TOKEN，管理接口已禁用');
  const actual = request.headers.get('Authorization') || '';
  if (!timingSafeEqual(actual, `Bearer ${expected}`)) {
    throw new HttpError(401, 'Unauthorized');
  }
}

/* ---------------------------------- 数据源 --------------------------------- */

function dateFilter(start, end) {
  return `(DIM_DATE>='${start}')(DIM_DATE<='${end}')`;
}

async function fetchPage(pageNumber, start, end) {
  const url = new URL(EASTMONEY_API);
  const params = {
    reportName: EASTMONEY_REPORT,
    columns: 'ALL',
    source: 'WEB',
    client: 'WEB',
    sortColumns: 'DIM_DATE',
    sortTypes: '1',
    pageNumber: String(pageNumber),
    pageSize: String(EASTMONEY_PAGE_SIZE),
    filter: dateFilter(start, end)
  };
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  let lastError = null;

  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        headers: {
          accept: 'application/json, text/plain, */*',
          referer: 'https://data.eastmoney.com/rzrq/total.html',
          'user-agent': 'Mozilla/5.0 (compatible; MarginDashboard/2.0)'
        },
        signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false }
      });

      if (response.ok) {
        const payload = await response.json();
        if (payload?.success === false) {
          throw new HttpError(502, payload.message || '东财接口返回 success=false');
        }
        return payload;
      }

      const retryable = response.status === 429 || response.status >= 500;
      if (!retryable) {
        throw new HttpError(502, `东财接口返回 HTTP ${response.status}`);
      }
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      lastError = error;
    } finally {
      clearTimeout(timer);
    }

    if (attempt < FETCH_ATTEMPTS) {
      await sleep(400 * 2 ** (attempt - 1));
    }
  }

  throw new HttpError(
    502,
    `东财接口连续 ${FETCH_ATTEMPTS} 次请求失败：${lastError?.message || 'unknown'}`
  );
}

async function fetchEastmoney(start, end) {
  const rows = [];

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const payload = await fetchPage(page, start, end);
    const result = payload?.result;
    const batch = result?.data;

    if (!Array.isArray(batch) || batch.length === 0) break;
    rows.push(...batch);

    const pages = Number(result?.pages || 0);

    // 以总页数为准翻页；接口未给页数时退化为「不满一页即结束」
    if (pages > 0 && page >= pages) break;
    if (pages === 0 && batch.length < EASTMONEY_PAGE_SIZE) break;

    if (page === MAX_PAGES) {
      console.warn(`[sync] 达到最大分页 ${MAX_PAGES} 页，可能仍有数据未拉取`);
    }
  }

  return rows;
}

/* -------------------------------- 字段归一化 ------------------------------- */

function normalizeRow(row) {
  const date = dateOnly(row.DIM_DATE ?? row.TRADE_DATE ?? row.DATE ?? row.trade_date);
  if (!date || !DATE_RE.test(date)) return null;

  const financing = num(row.RZYE ?? row.FINANCING_BALANCE ?? row.rzye);
  if (financing === null) return null;

  const lendingSource = num(row.RQYE ?? row.SHORT_BALANCE ?? row.rqye);
  const totalSource = num(row.RZRQYE ?? row.MARGIN_TOTAL_BALANCE ?? row.rzrqye);

  let lending = lendingSource;
  let total = totalSource;

  if (lending === null && total !== null) lending = total - financing;
  if (total === null && lending !== null) total = financing + lending;

  if (lending === null || total === null) return null;
  if (financing < 0 || lending < 0 || total < 0) return null;

  // 两融余额 = 融资余额 + 融券余额；源数据口径不一致时以两项之和为准并记录
  if (Math.abs(financing + lending - total) > Math.max(1, total * 0.001)) {
    console.warn(`[sync] ${date} 两融余额与分项之和不一致，已按分项重算`);
    total = financing + lending;
  }

  return {
    date,
    financing: Math.round(financing * 100) / 100,
    lending: Math.round(lending * 100) / 100,
    total: Math.round(total * 100) / 100,
    raw: row
  };
}

function dedupeByDate(rows) {
  const byDate = new Map();
  for (const row of rows) byDate.set(row.date, row);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/* --------------------------------- 写入数据库 -------------------------------- */

const UPSERT_MARGIN_SQL = `
  INSERT INTO margin_daily (
    trade_date,
    financing_yuan,
    lending_yuan,
    total_yuan,
    source,
    source_payload,
    fetched_at
  )
  VALUES (?, ?, ?, ?, 'Eastmoney RPTA_RZRQ_LSHJ (market total)', ?, ?)
  ON CONFLICT(trade_date) DO UPDATE SET
    financing_yuan = excluded.financing_yuan,
    lending_yuan = excluded.lending_yuan,
    total_yuan = excluded.total_yuan,
    source = excluded.source,
    source_payload = excluded.source_payload,
    fetched_at = excluded.fetched_at
`;

async function writeRows(db, rows) {
  const fetchedAt = new Date().toISOString();
  const statement = db.prepare(UPSERT_MARGIN_SQL);
  let written = 0;

  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const batch = rows.slice(i, i + INSERT_BATCH_SIZE).map(row =>
      statement.bind(
        row.date,
        row.financing,
        row.lending,
        row.total,
        JSON.stringify(row.raw),
        fetchedAt
      )
    );

    const results = await db.batch(batch);
    // D1 batch 的 meta.changes 才是真正影响的行数，results.length 只是语句条数
    for (const result of results) {
      written += Number(result?.meta?.changes || 0);
    }
  }

  return written;
}

/* --------------------------------- 同步主流程 -------------------------------- */

async function finishRun(db, runId, { status, rowsSeen = 0, rowsWritten = 0, message = null }) {
  await db
    .prepare(`
      UPDATE sync_runs
      SET finished_at = ?, status = ?, rows_seen = ?, rows_written = ?, message = ?
      WHERE id = ?
    `)
    .bind(new Date().toISOString(), status, rowsSeen, rowsWritten, message, runId)
    .run();
}

async function runSync(env, { start, end, mode }) {
  const startedAt = new Date().toISOString();
  const inserted = await env.DB
    .prepare('INSERT INTO sync_runs (started_at, status, message) VALUES (?, ?, ?)')
    .bind(startedAt, 'running', mode)
    .run();
  const runId = inserted.meta.last_row_id;

  try {
    const sourceRows = await fetchEastmoney(start, end);

    const normalized = dedupeByDate(
      sourceRows
        .map(normalizeRow)
        .filter(Boolean)
        .filter(row => row.date >= MIN_DATE && row.date <= end)
    );

    if (normalized.length === 0) {
      throw new HttpError(
        502,
        '数据源返回记录，但没有识别到有效的日期、融资余额和两融总余额字段；为避免写入错误数据，本次未入库。'
      );
    }

    const written = await writeRows(env.DB, normalized);

    await finishRun(env.DB, runId, {
      status: 'success',
      rowsSeen: sourceRows.length,
      rowsWritten: written,
      message: `已处理 ${normalized.length} 条有效记录`
    });

    const result = {
      success: true,
      mode,
      rowsSeen: sourceRows.length,
      validRows: normalized.length,
      rowsWritten: written,
      start,
      end,
      latestDate: normalized[normalized.length - 1].date
    };

    console.log('[sync] done', JSON.stringify(result));
    return result;
  } catch (error) {
    await finishRun(env.DB, runId, {
      status: 'failed',
      message: String(error?.message || error)
    }).catch(finishError => {
      console.error('[sync] 回写失败状态时出错', finishError);
    });

    throw error;
  }
}

/* --------------------------------- API 处理 -------------------------------- */

async function handleHealth(request, env, headers) {
  const [statResult, runResult] = await env.DB.batch([
    env.DB.prepare('SELECT COUNT(*) AS count, MAX(trade_date) AS latest FROM margin_daily'),
    env.DB.prepare(`
      SELECT id, started_at, finished_at, status, rows_written, message
      FROM sync_runs
      ORDER BY id DESC
      LIMIT 1
    `)
  ]);

  const stat = statResult?.results?.[0] || {};
  const lastRun = runResult?.results?.[0] || null;

  return json(
    {
      ok: true,
      count: Number(stat.count || 0),
      latestDate: stat.latest || null,
      targetEndDate: todayChina(),
      lastSync: lastRun
        ? {
            id: lastRun.id,
            startedAt: lastRun.started_at,
            finishedAt: lastRun.finished_at,
            status: lastRun.status,
            rowsWritten: lastRun.rows_written,
            message: lastRun.message
          }
        : null
    },
    200,
    headers
  );
}

const PERIOD_EXPRESSIONS = {
  daily: 'trade_date',
  // 每周以周一作为周期标识：%w 中周日为 0，偏移后周一归零
  weekly: `date(
    trade_date,
    '-' || ((CAST(strftime('%w', trade_date) AS INTEGER) + 6) % 7) || ' days'
  )`,
  monthly: `strftime('%Y-%m', trade_date)`,
  yearly: `strftime('%Y', trade_date)`
};

const DATA_COLUMNS = `
  trade_date AS date,
  financing_yuan / 100000000.0 AS financing,
  lending_yuan / 100000000.0 AS lending,
  total_yuan / 100000000.0 AS total,
  source,
  fetched_at AS updatedAt
`;

async function queryDaily(db, start, end, limit) {
  return db
    .prepare(`
      SELECT * FROM (
        SELECT ${DATA_COLUMNS}
        FROM margin_daily
        WHERE trade_date >= ? AND trade_date <= ?
        ORDER BY trade_date DESC
        LIMIT ?
      )
      ORDER BY date ASC
    `)
    .bind(start, end, limit)
    .all();
}

async function queryByPeriod(db, period, start, end, limit) {
  const expression = PERIOD_EXPRESSIONS[period];
  return db
    .prepare(`
      WITH ranked AS (
        SELECT
          trade_date,
          ${expression} AS period,
          financing_yuan,
          lending_yuan,
          total_yuan,
          source,
          fetched_at,
          ROW_NUMBER() OVER (
            PARTITION BY ${expression}
            ORDER BY trade_date DESC
          ) AS rn
        FROM margin_daily
        WHERE trade_date >= ? AND trade_date <= ?
      )
      SELECT * FROM (
        SELECT
          trade_date AS date,
          period,
          financing_yuan / 100000000.0 AS financing,
          lending_yuan / 100000000.0 AS lending,
          total_yuan / 100000000.0 AS total,
          source,
          fetched_at AS updatedAt
        FROM ranked
        WHERE rn = 1
        ORDER BY date DESC
        LIMIT ?
      )
      ORDER BY date ASC
    `)
    .bind(start, end, limit)
    .all();
}

async function handleData(request, env, headers) {
  const url = new URL(request.url);

  const period = url.searchParams.get('period') || 'daily';
  if (!PERIOD_EXPRESSIONS[period]) {
    throw new HttpError(400, '不支持的统计周期，请使用 daily、weekly、monthly 或 yearly');
  }

  const start = url.searchParams.get('start') || MIN_DATE;
  const end = url.searchParams.get('end') || todayChina();

  if (!DATE_RE.test(start) || !DATE_RE.test(end)) {
    throw new HttpError(400, '参数 start / end 需为 YYYY-MM-DD 格式');
  }
  if (start > end) {
    throw new HttpError(400, '参数 start 不能晚于 end');
  }

  const limit = intParam(url.searchParams.get('limit'), {
    fallback: 5000,
    min: 1,
    max: MAX_QUERY_LIMIT
  });

  const result =
    period === 'daily'
      ? await queryDaily(env.DB, start, end, limit)
      : await queryByPeriod(env.DB, period, start, end, limit);

  const data = result.results || [];

  return json(
    {
      data,
      count: data.length,
      start,
      end,
      period,
      limit
    },
    200,
    headers
  );
}

async function handleSync(request, env, headers) {
  // 用 julianday 比较，避免「ISO8601 带 T/Z」与 datetime() 文本格式直接字符串比较导致的误判
  const recent = await env.DB
    .prepare(`
      SELECT id, started_at
      FROM sync_runs
      WHERE julianday(started_at) >= julianday('now', ?)
      ORDER BY id DESC
      LIMIT 1
    `)
    .bind(`-${SYNC_THROTTLE_MINUTES} minutes`)
    .first();

  if (recent) {
    const elapsedMs = Date.now() - Date.parse(recent.started_at);
    const remainMs = SYNC_THROTTLE_MINUTES * 60_000 - (Number.isFinite(elapsedMs) ? elapsedMs : 0);
    const retryAfter = Math.max(1, Math.ceil(remainMs / 1000));

    return json(
      {
        success: false,
        error: `${SYNC_THROTTLE_MINUTES} 分钟内已执行过同步（#${recent.id}），请 ${retryAfter} 秒后再试。`
      },
      429,
      { ...headers, 'retry-after': String(retryAfter) }
    );
  }

  const end = todayChina();
  const report = await runSync(env, {
    start: clampStart(daysAgoChina(SYNC_WINDOW_DAYS.manual)),
    end,
    mode: 'manual'
  });

  // 手动更新顺带补期指，失败不影响两融结果
  try {
    report.futures = await syncFuturesWindow(env, {
      start: daysAgoChina(SYNC_WINDOW_DAYS.manual),
      end,
      maxDays: 6
    });
  } catch (error) {
    report.futures = { error: error?.message || String(error) };
  }

  return json(report, 200, headers);
}

async function handleBackfill(request, env, headers) {
  requireAdmin(request, env);

  const report = await runSync(env, {
    start: MIN_DATE,
    end: todayChina(),
    mode: 'full-backfill'
  });

  return json(report, 200, headers);
}

async function handleStatus(request, env, headers) {
  requireAdmin(request, env);

  const runs = await env.DB
    .prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 20')
    .all();

  return json({ runs: runs.results || [] }, 200, headers);
}

/* ----------------------------- 股指期货持仓 ------------------------------ */

/* 中金所每日持仓排名：GBK 编码 CSV，一个文件包含该品种全部合约的前 20 名会员。
   地址形如 http://www.cffex.com.cn/sj/ccpm/202612/28/IF_1.csv
   列：交易日,合约,排名, 成交量会员,成交量,增减, 持买单会员,持买单量,增减, 持卖单会员,持卖单量,增减 */
const CFFEX_BASE = 'http://www.cffex.com.cn/sj/ccpm';
const FUTURES_PRODUCTS = [
  { code: 'IH', name: '上证50' },
  { code: 'IF', name: '沪深300' },
  { code: 'IC', name: '中证500' },
  { code: 'IM', name: '中证1000' }
];
/** “中信期货”四个字的 GBK 字节，用来在不解码整行的情况下认出该席位 */
const CITIC_PREFIX = [0xd6, 0xd0, 0xd0, 0xc5, 0xc6, 0xda, 0xbb, 0xf5];
// 每次请求最多回溯 5 个工作日：4 个品种 × 5 天 × 2 次重试 = 40 个子请求，不超过 Workers 的 50 上限
const FUTURES_LOOKBACK_DAYS = 5;
/** 隔离实例内的短期缓存，避免每次打开页面都把中金所拉一遍 */
const FUTURES_MEMO_TTL_MS = 10 * 60 * 1000;
const futuresMemo = new Map();
const FUTURES_TIMEOUT_MS = 9000;

function tokenText(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) out += String.fromCharCode(bytes[i]);
  return out;
}

function splitCffexCsv(buffer) {
  const bytes = new Uint8Array(buffer);
  const rows = [];
  let start = 0;

  for (let i = 0; i <= bytes.length; i += 1) {
    if (i !== bytes.length && bytes[i] !== 0x0a) continue;

    let end = i;
    while (end > start && (bytes[end - 1] === 0x0d || bytes[end - 1] === 0x20)) end -= 1;

    if (end > start) {
      const tokens = [];
      let tokenStart = start;
      for (let j = start; j <= end; j += 1) {
        if (j === end || bytes[j] === 0x2c) {
          tokens.push(bytes.subarray(tokenStart, j));
          tokenStart = j + 1;
        }
      }
      rows.push(tokens);
    }
    start = i + 1;
  }

  return rows;
}

function isCitic(bytes) {
  if (bytes.length < CITIC_PREFIX.length) return false;
  for (let i = 0; i < CITIC_PREFIX.length; i += 1) {
    if (bytes[i] !== CITIC_PREFIX[i]) return false;
  }
  return true;
}

const toInt = (bytes) => {
  const value = Number.parseInt(tokenText(bytes), 10);
  return Number.isFinite(value) ? value : 0;
};

/** 汇总一个品种：中信席位与全部会员的净多单、以及当天净多单变化 */
function summarizeProduct(buffer) {
  const acc = {
    citicLong: 0, citicShort: 0, citicLongDelta: 0, citicShortDelta: 0,
    allLong: 0, allShort: 0, allLongDelta: 0, allShortDelta: 0,
    date: '', rows: 0
  };

  for (const tokens of splitCffexCsv(buffer)) {
    if (tokens.length < 12) continue;
    const day = tokenText(tokens[0]);
    if (!/^\d{8}$/.test(day)) continue;

    const longMember = tokens[6];
    const longQty = toInt(tokens[7]);
    const longDelta = toInt(tokens[8]);
    const shortMember = tokens[9];
    const shortQty = toInt(tokens[10]);
    const shortDelta = toInt(tokens[11]);

    acc.date = day;
    acc.rows += 1;
    acc.allLong += longQty;
    acc.allShort += shortQty;
    acc.allLongDelta += longDelta;
    acc.allShortDelta += shortDelta;

    if (isCitic(longMember)) { acc.citicLong += longQty; acc.citicLongDelta += longDelta; }
    if (isCitic(shortMember)) { acc.citicShort += shortQty; acc.citicShortDelta += shortDelta; }
  }

  if (!acc.rows) return null;

  return {
    citic: {
      net: acc.citicLong - acc.citicShort,
      delta: acc.citicLongDelta - acc.citicShortDelta,
      long: acc.citicLong,
      short: acc.citicShort
    },
    all: {
      net: acc.allLong - acc.allShort,
      delta: acc.allLongDelta - acc.allShortDelta
    },
    date: `${acc.date.slice(0, 4)}-${acc.date.slice(4, 6)}-${acc.date.slice(6, 8)}`
  };
}

async function fetchCffexProduct(date, code) {
  const compact = date.replace(/-/g, '');
  const url = `${CFFEX_BASE}/${compact.slice(0, 6)}/${compact.slice(6, 8)}/${code}_1.csv`;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetch(url, {
        headers: { Referer: 'http://www.cffex.com.cn/' },
        signal: AbortSignal.timeout(FUTURES_TIMEOUT_MS)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buffer = await res.arrayBuffer();
      if (buffer.byteLength < 40) throw new Error('返回内容过短');
      return summarizeProduct(buffer);
    } catch (error) {
      if (attempt === 2) {
        console.warn(`[futures] ${code} ${date} 失败：${error?.message || error}`);
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  return null;
}

async function loadFuturesSnapshot(date) {
  const hit = futuresMemo.get(date);
  if (hit && Date.now() - hit.at < FUTURES_MEMO_TTL_MS) return hit.value;

  const summaries = await Promise.all(
    FUTURES_PRODUCTS.map((product) => fetchCffexProduct(date, product.code))
  );

  const products = [];
  let citicDelta = 0;
  let allDelta = 0;

  summaries.forEach((summary, index) => {
    if (!summary) return;
    const meta = FUTURES_PRODUCTS[index];
    products.push({ code: meta.code, name: meta.name, ...summary });
    citicDelta += summary.citic.delta;
    allDelta += summary.all.delta;
  });

  // 一个品种都没拿到就不算有效快照
  if (products.length < 2) return null;

  const snapshot = { date, products, total: { citicDelta, allDelta }, updatedAt: new Date().toISOString() };
  futuresMemo.set(date, { at: Date.now(), value: snapshot });
  return snapshot;
}

/** 交易日列表（跳过周末；法定节假日靠抓取失败跳过） */
function tradingDaysBetween(start, end) {
  const days = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  while (cursor <= last) {
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6) days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

/** 实时抓最近一个有数据的交易日（最多回溯 5 个工作日） */
async function liveFuturesSnapshot() {
  const today = todayChina();
  for (let offset = 0; offset < FUTURES_LOOKBACK_DAYS; offset += 1) {
    const date = daysAgoChina(offset);
    if (date > today) break;

    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;

    const snapshot = await loadFuturesSnapshot(date);
    if (snapshot) return snapshot;
  }
  return null;
}

async function upsertFutures(env, snapshot) {
  const payload = JSON.stringify({ products: snapshot.products, total: snapshot.total });
  await env.DB
    .prepare(
      `INSERT INTO futures_daily (trade_date, citic_delta, market_delta, payload, fetched_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(trade_date) DO UPDATE SET
         citic_delta = excluded.citic_delta,
         market_delta = excluded.market_delta,
         payload = excluded.payload,
         fetched_at = excluded.fetched_at`
    )
    .bind(snapshot.date, snapshot.total.citicDelta, snapshot.total.allDelta, payload, new Date().toISOString())
    .run();
}

/**
 * 补齐 [start, end] 区间里库里缺失的交易日。
 * 单次最多补 maxDays 天：每天 4 个子请求，留出 Workers 50 个子请求的余量。
 */
async function syncFuturesWindow(env, { start, end, maxDays = 8 }) {
  if (!env.DB) return { checked: 0, missing: 0, written: 0 };

  const days = tradingDaysBetween(start, end);
  const existing = await env.DB
    .prepare('SELECT trade_date FROM futures_daily WHERE trade_date >= ? AND trade_date <= ?')
    .bind(start, end)
    .all();
  const have = new Set((existing.results || []).map((row) => row.trade_date));
  const missing = days.filter((date) => !have.has(date)).slice(-maxDays);

  let written = 0;
  for (const date of missing) {
    const snapshot = await loadFuturesSnapshot(date);
    if (!snapshot) continue;
    await upsertFutures(env, snapshot);
    written += 1;
  }

  return { checked: days.length, missing: missing.length, written };
}

async function handleFutures(request, env, headers) {
  const url = new URL(request.url);
  const start = url.searchParams.get('start') || '1990-01-01';
  const end = url.searchParams.get('end') || '2999-12-31';
  const limit = Math.min(Number(url.searchParams.get('limit')) || 5000, MAX_QUERY_LIMIT);

  let latest = null;

  if (env.DB) {
    const row = await env.DB
      .prepare('SELECT trade_date, payload FROM futures_daily ORDER BY trade_date DESC LIMIT 1')
      .first();
    if (row && row.payload) {
      try {
        const parsed = JSON.parse(row.payload);
        latest = { date: row.trade_date, products: parsed.products || [], total: parsed.total || null };
      } catch {
        latest = null;
      }
    }
  }

  // 库里还没有数据（刚部署）：临时实时算一天，页面不至于空着
  if (!latest) {
    const snapshot = await liveFuturesSnapshot();
    if (!snapshot) {
      return json({ ok: false, error: '中金所持仓数据暂不可用，请稍后重试' }, 502, headers);
    }
    latest = { date: snapshot.date, products: snapshot.products, total: snapshot.total };
  }

  let history = [];
  if (env.DB) {
    const rows = await env.DB
      .prepare(
        `SELECT trade_date, citic_delta, market_delta FROM futures_daily
         WHERE trade_date >= ? AND trade_date <= ? ORDER BY trade_date ASC LIMIT ?`
      )
      .bind(start, end, limit)
      .all();
    history = (rows.results || []).map((row) => ({
      date: row.trade_date,
      citicDelta: row.citic_delta,
      marketDelta: row.market_delta
    }));
  }

  return json({ ok: true, date: latest.date, products: latest.products, total: latest.total, history, count: history.length }, 200, headers);
}

/* ------------------------------- 首屏汇总 -------------------------------- */

/**
 * 解析日期为 UTC 零点，避免本机时区把“周一”算错
 */
function mondayOf(date) {
  const parsed = new Date(`${date}T00:00:00Z`);
  const shift = (parsed.getUTCDay() + 6) % 7;
  parsed.setUTCDate(parsed.getUTCDate() - shift);
  return parsed.toISOString().slice(0, 10);
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function change(current, base) {
  if (!Number.isFinite(current) || !Number.isFinite(base) || base === 0) return null;
  const abs = round2(current - base);
  return { abs, pct: round2((abs / base) * 100) };
}

const SUMMARY_SQL = `
  SELECT trade_date, financing_yuan, lending_yuan, total_yuan, fetched_at
  FROM margin_daily
  ORDER BY trade_date DESC
  LIMIT 30
`;

async function handleSummary(request, env, headers) {
  const { results } = await env.DB.prepare(SUMMARY_SQL).all();
  const today = todayChina();

  const rows = (results || []).map((row) => ({
    date: row.trade_date,
    financing: round2(row.financing_yuan / 1e8),
    lending: round2(row.lending_yuan / 1e8),
    total: round2(row.total_yuan / 1e8),
    updatedAt: row.fetched_at
  }));

  if (!rows.length) {
    return json({ ok: true, empty: true, today, latest: null, prev: null, day: null, week: null }, 200, headers);
  }

  const latest = rows[0];
  const prev = rows[1] || null;

  // 本周基准 = 上一个自然周最后一个交易日（通常是上周五）
  const monday = mondayOf(latest.date);
  const baseline = rows.find((row) => row.date < monday) || null;

  const day = prev
    ? {
        fromDate: prev.date,
        total: change(latest.total, prev.total),
        financing: change(latest.financing, prev.financing),
        lending: change(latest.lending, prev.lending)
      }
    : null;

  const week = baseline
    ? {
        monday,
        fromDate: baseline.date,
        total: change(latest.total, baseline.total),
        financing: change(latest.financing, baseline.financing),
        lending: change(latest.lending, baseline.lending)
      }
    : null;

  return json(
    { ok: true, empty: false, today, latest, day, week, updatedAt: latest.updatedAt },
    200,
    headers
  );
}

const ROUTES = {
  '/api/health': { GET: handleHealth },
  '/api/summary': { GET: handleSummary },
  '/api/data': { GET: handleData },
  '/api/futures': { GET: handleFutures },
  '/api/sync': { POST: handleSync },
  '/api/admin/backfill': { POST: handleBackfill },
  '/api/admin/status': { GET: handleStatus }
};

/* ---------------------------------- 入口 ---------------------------------- */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // 非 API 请求交给静态资源
    if (!url.pathname.startsWith('/api/')) {
      if (!env.ASSETS) {
        return json({ error: 'ASSETS 未绑定，请检查 Cloudflare 静态资源配置' }, 500);
      }
      return env.ASSETS.fetch(request);
    }

    const headers = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    const route = ROUTES[url.pathname];

    if (!route) {
      return json({ error: 'Not found' }, 404, headers);
    }

    const handler = route[request.method];

    if (!handler) {
      const allow = Object.keys(route).join(', ');
      return json(
        { error: `方法不允许，请使用 ${allow}` },
        405,
        { ...headers, allow }
      );
    }

    try {
      return await handler(request, env, ctx, headers);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message =
        error instanceof HttpError ? error.message : '服务内部错误，请稍后重试';

      // 详细堆栈只进日志，不回传给前端
      console.error(`[api] ${url.pathname} ${error?.stack || error}`);

      return json({ error: message }, status, headers);
    }
  },

  async scheduled(controller, env, ctx) {
    const end = todayChina();
    const task = runSync(env, {
      start: clampStart(daysAgoChina(SYNC_WINDOW_DAYS.cron)),
      end,
      mode: `cron:${controller.cron}`
    });

    // 期指持仓独立跑：抓取失败不影响两融
    const futures = syncFuturesWindow(env, {
      start: daysAgoChina(SYNC_WINDOW_DAYS.cron),
      end,
      maxDays: 8
    });

    ctx.waitUntil(
      Promise.allSettled([task, futures]).then((results) => {
        results.forEach((result) => {
          if (result.status === 'rejected') {
            console.error('[cron] sync failed', result.reason?.stack || result.reason);
          }
        });
      })
    );
  }
};
