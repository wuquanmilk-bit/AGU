-- 两融看板 D1 建表参考（只在新建空库时执行）
-- 已有数据的库不要重复执行，也不要把本文件塞进 migrations/ 与已应用脚本重名冲突。
-- 应用方式：
--   npx wrangler d1 execute a-share-margin-db --remote --file=./docs/schema.sql

CREATE TABLE IF NOT EXISTS margin_daily (
  trade_date        TEXT PRIMARY KEY,   -- 交易日 YYYY-MM-DD
  financing_yuan    REAL NOT NULL,      -- 融资余额（元）
  lending_yuan      REAL NOT NULL,      -- 融券余额（元）
  total_yuan        REAL NOT NULL,      -- 两融余额（元）
  source            TEXT,               -- 数据来源说明
  source_payload    TEXT,               -- 原始响应行（JSON）
  fetched_at        TEXT                -- 入库时间 ISO8601
);

CREATE INDEX IF NOT EXISTS idx_margin_daily_date
  ON margin_daily (trade_date);

CREATE TABLE IF NOT EXISTS sync_runs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at    TEXT,                   -- ISO8601，节流判断依赖它
  finished_at   TEXT,
  status        TEXT,                   -- running / success / failed
  rows_seen     INTEGER DEFAULT 0,
  rows_written  INTEGER DEFAULT 0,
  message       TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_started
  ON sync_runs (started_at);


-- 股指期货每日持仓（中信期货 vs 前20会员）
CREATE TABLE IF NOT EXISTS futures_daily (
  trade_date     TEXT PRIMARY KEY,
  citic_delta    INTEGER NOT NULL,
  market_delta   INTEGER NOT NULL,
  payload        TEXT NOT NULL,
  fetched_at     TEXT
);

CREATE INDEX IF NOT EXISTS idx_futures_daily_date
  ON futures_daily (trade_date);
