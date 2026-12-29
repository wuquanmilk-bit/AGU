
const EASTMONEY = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const START_DATE = '2024-01-01';
const END_DATE = '2026-12-29';
const PAGE_SIZE = 5000;

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extra
    }
  });
}

function corsHeaders(origin) {
  return {
    'access-control-allow-origin': origin || '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-allow-headers': 'content-type,authorization',
    'access-control-max-age': '86400'
  };
}

function dateOnly(v) {
  if (!v) return null;
  const s = String(v);
  const m = s.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : null;
}

function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalize(row) {
  const date = dateOnly(
    row.DIM_DATE ??
    row.TRADE_DATE ??
    row.DATE ??
    row.trade_date
  );

  const financing = num(
    row.RZYE ??
    row.FINANCING_BALANCE ??
    row.rzye
  );

  let total = num(
    row.RZRQYE ??
    row.MARGIN_TOTAL_BALANCE ??
    row.rzrqye
  );

  let lending = num(
    row.RQYE ??
    row.SHORT_BALANCE ??
    row.rqye
  );

  if (lending === null && total !== null && financing !== null) {
    lending = total - financing;
  }

  if (total === null && financing !== null && lending !== null) {
    total = financing + lending;
  }

  if (
    !date ||
    financing === null ||
    lending === null ||
    total === null
  ) {
    return null;
  }

  if (financing < 0 || lending < 0 || total < 0) {
    return null;
  }

  return {
    date,
    financing,
    lending,
    total,
    raw: row
  };
}

function dateFilter(start, end) {
  return `(DIM_DATE>='${start}')(DIM_DATE<='${end}')`;
}

async function fetchEastmoney(start, end) {
  const all = [];
  let page = 1;

  while (page <= 10) {
    const u = new URL(EASTMONEY);

    const params = {
      reportName: 'RPTA_RZRQ_LSHJ',
      columns: 'ALL',
      source: 'WEB',
      client: 'WEB',
      sortColumns: 'DIM_DATE',
      sortTypes: '1',
      pageNumber: String(page),
      pageSize: String(PAGE_SIZE),
      filter: dateFilter(start, end)
    };

    for (const [k, v] of Object.entries(params)) {
      u.searchParams.set(k, v);
    }

    const resp = await fetch(u, {
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'Referer': 'https://data.eastmoney.com/rzrq/total.html',
        'User-Agent': 'Mozilla/5.0 (compatible; MarginDashboard/1.0)'
      },
      cf: {
        cacheTtl: 0,
        cacheEverything: false
      }
    });

    if (!resp.ok) {
      throw new Error(`Eastmoney HTTP ${resp.status}`);
    }

    const payload = await resp.json();

    if (payload?.success === false) {
      throw new Error(
        payload.message || 'Eastmoney API returned success=false'
      );
    }

    const result = payload?.result;
    const rows = result?.data;

    if (!Array.isArray(rows) || rows.length === 0) {
      break;
    }

    all.push(...rows);

    const pages = Number(result.pages || 1);

    if (page >= pages || rows.length < PAGE_SIZE) {
      break;
    }

    page++;
  }

  return all;
}

async function writeRows(db, rows) {
  const now = new Date().toISOString();
  let written = 0;

  for (let i = 0; i < rows.length; i += 80) {
    const batch = rows.slice(i, i + 80).map(r =>
      db.prepare(`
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
      `).bind(
        r.date,
        r.financing,
        r.lending,
        r.total,
        JSON.stringify(r.raw),
        now
      )
    );

    const result = await db.batch(batch);
    written += result.length;
  }

  return written;
}

async function runSync(env, start, end, mode = 'incremental') {
  const started = new Date().toISOString();

  const ins = await env.DB.prepare(`
    INSERT INTO sync_runs (started_at, status, message)
    VALUES (?, ?, ?)
  `).bind(started, 'running', mode).run();

  const runId = ins.meta.last_row_id;

  try {
    const sourceRows = await fetchEastmoney(start, end);

    const normalized = sourceRows
      .map(normalize)
      .filter(Boolean)
      .filter(r => r.date >= START_DATE && r.date <= end)
      .sort((a, b) => a.date.localeCompare(b.date));

    if (!normalized.length) {
      throw new Error(
        '数据源返回记录，但没有识别到有效的日期、融资余额和两融总余额字段；为避免写入错误数据，本次未入库。'
      );
    }

    const written = await writeRows(env.DB, normalized);
    const finished = new Date().toISOString();

    await env.DB.prepare(`
      UPDATE sync_runs
      SET finished_at = ?,
          status = ?,
          rows_seen = ?,
          rows_written = ?,
          message = ?
      WHERE id = ?
    `).bind(
      finished,
      'success',
      sourceRows.length,
      written,
      `已处理 ${normalized.length} 条有效记录`,
      runId
    ).run();

    return {
      success: true,
      mode,
      rowsSeen: sourceRows.length,
      validRows: normalized.length,
      rowsWritten: written,
      start,
      end,
      latestDate: normalized.at(-1).date
    };

  } catch (e) {
    await env.DB.prepare(`
      UPDATE sync_runs
      SET finished_at = ?,
          status = ?,
          message = ?
      WHERE id = ?
    `).bind(
      new Date().toISOString(),
      'failed',
      String(e.message || e),
      runId
    ).run();

    throw e;
  }
}

function todayChina() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const origin = request.headers.get('Origin') || '*';
  const headers = corsHeaders(origin);

  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers
    });
  }

  // 数据库健康检查
  if (url.pathname === '/api/health') {
    const row = await env.DB.prepare(`
      SELECT
        COUNT(*) AS count,
        MAX(trade_date) AS latest
      FROM margin_daily
    `).first();

    return json({
      ok: true,
      count: row?.count || 0,
      latestDate: row?.latest || null,
      targetEndDate: END_DATE
    }, 200, headers);
  }

  // 日、周、月、年数据查询
  if (url.pathname === '/api/data') {
    const start = url.searchParams.get('start') || START_DATE;
    const end = url.searchParams.get('end') || todayChina();
    const period = url.searchParams.get('period') || 'daily';

    const limit = Math.min(
      Math.max(Number(url.searchParams.get('limit') || 5000), 1),
      10000
    );

    // 只允许使用下面四种固定 SQL 表达式
    const periodExpressions = {
      daily: 'trade_date',

      // 每周以周一作为周期标识
      weekly: `date(
        trade_date,
        '-' ||
        ((CAST(strftime('%w', trade_date) AS INTEGER) + 6) % 7) ||
        ' days'
      )`,

      monthly: `strftime('%Y-%m', trade_date)`,

      yearly: `strftime('%Y', trade_date)`
    };

    if (!periodExpressions[period]) {
      return json({
        error: '不支持的统计周期，请使用 daily、weekly、monthly 或 yearly'
      }, 400, headers);
    }

    let rows;

    if (period === 'daily') {
      // 日数据直接读取原始记录
      rows = await env.DB.prepare(`
        SELECT
          trade_date AS date,
          trade_date AS period,
          financing_yuan / 100000000.0 AS financing,
          lending_yuan / 100000000.0 AS lending,
          total_yuan / 100000000.0 AS total,
          source,
          fetched_at AS updatedAt
        FROM margin_daily
        WHERE trade_date >= ?
          AND trade_date <= ?
        ORDER BY trade_date ASC
        LIMIT ?
      `).bind(start, end, limit).all();

    } else {
      // 周、月、年取周期内最后一个交易日的余额
      const expression = periodExpressions[period];

      rows = await env.DB.prepare(`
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
          WHERE trade_date >= ?
            AND trade_date <= ?
        )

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
        ORDER BY date ASC
        LIMIT ?
      `).bind(start, end, limit).all();
    }

    return json({
      data: rows.results || [],
      count: rows.results?.length || 0,
      start,
      end,
      period
    }, 200, headers);
  }

  // 手动同步最近20天数据
  if (url.pathname === '/api/sync' && request.method === 'POST') {
    const last = await env.DB.prepare(`
      SELECT started_at
      FROM sync_runs
      WHERE started_at >= datetime('now', '-15 minutes')
      ORDER BY id DESC
      LIMIT 1
    `).first();

    if (last) {
      return json({
        success: false,
        error: '15 分钟内已经执行过同步，请稍后再试。'
      }, 429, headers);
    }

    const end = todayChina();
    const start = new Date(
      Date.now() - 20 * 86400000
    ).toISOString().slice(0, 10);

    try {
      return json(
        await runSync(
          env,
          start < START_DATE ? START_DATE : start,
          end,
          'manual'
        ),
        200,
        headers
      );
    } catch (e) {
      return json({
        success: false,
        error: e.message
      }, 502, headers);
    }
  }

  // 管理员历史回填
  if (url.pathname === '/api/admin/backfill' && request.method === 'POST') {
    if (
      !env.SYNC_TOKEN ||
      request.headers.get('Authorization') !== `Bearer ${env.SYNC_TOKEN}`
    ) {
      return json({ error: 'Unauthorized' }, 401, headers);
    }

    try {
      return json(
        await runSync(env, START_DATE, END_DATE, 'full-backfill'),
        200,
        headers
      );
    } catch (e) {
      return json({
        success: false,
        error: e.message
      }, 502, headers);
    }
  }

  // 管理员查看同步记录
  if (url.pathname === '/api/admin/status') {
    if (
      !env.SYNC_TOKEN ||
      request.headers.get('Authorization') !== `Bearer ${env.SYNC_TOKEN}`
    ) {
      return json({ error: 'Unauthorized' }, 401, headers);
    }

    const runs = await env.DB.prepare(`
      SELECT *
      FROM sync_runs
      ORDER BY id DESC
      LIMIT 20
    `).all();

    return json({
      runs: runs.results || []
    }, 200, headers);
  }

  return null;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      try {
        const response = await handleApi(request, env, ctx);

        return response || json({
          error: 'Not found'
        }, 404);

      } catch (e) {
        return json({
          error: e.message || 'Internal error'
        }, 500);
      }
    }

    if (!env.ASSETS) {
  return json({
    error: "ASSETS 未绑定，请检查 Cloudflare 静态资源配置"
  }, 500);
}

return env.ASSETS.fetch(request);
  },

  async scheduled(controller, env, ctx) {
    const end = todayChina();

    const start = new Date(
      Date.now() - 35 * 86400000
    ).toISOString().slice(0, 10);

    ctx.waitUntil(
      runSync(
        env,
        start < START_DATE ? START_DATE : start,
        end,
        `cron:${controller.cron}`
      )
    );
  }
};
