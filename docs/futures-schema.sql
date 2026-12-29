-- 股指期货每日持仓表（中信期货 vs 前20会员净多单）
-- 应用方式：
--   npx wrangler d1 execute a-share-margin-db --remote --file=./docs/futures-schema.sql
-- 这张表与 margin_daily / sync_runs 互不影响，已有数据的库直接执行即可（IF NOT EXISTS）。

CREATE TABLE IF NOT EXISTS futures_daily (
  trade_date     TEXT PRIMARY KEY,   -- 交易日 YYYY-MM-DD
  citic_delta    INTEGER NOT NULL,   -- 四个品种合计：中信期货净多单变化（手）
  market_delta   INTEGER NOT NULL,   -- 四个品种合计：前20会员净多单变化（手）
  payload        TEXT NOT NULL,      -- 当日四品种明细 JSON（products/total）
  fetched_at     TEXT                -- 入库时间 ISO8601
);

CREATE INDEX IF NOT EXISTS idx_futures_daily_date
  ON futures_daily (trade_date);
