# 沪深京 A 股两融余额看板

Cloudflare Workers + D1 + 静态资源（public/）。前端看板 + 后端采集，每个交易日自动抓取两融数据。

## 目录结构（部署前请按这个结构摆好）

```
.
├── src/
│   └── index.js            # Worker 主代码：/api/* 接口 + 定时采集
├── public/
│   ├── index.html          # 前端看板（静态资源，由 ASSETS 绑定直出）
│   └── assets/
│       └── echarts.min.js  # 图表库本地化，不再依赖 CDN
├── tests/
│   └── worker.test.mjs     # 本地回归测试，不进部署包
├── migrations/             # D1 建表脚本（你自己的，按需保留）
├── data/
│   └── margin_history.sql  # 2024-01-02 至今 724 个交易日的历史数据，直接导入 D1
├── scripts/
│   └── fetch-history.mjs   # 重新生成历史 SQL（可指定起始日）
├── docs/
│   ├── schema.sql          # 建表 DDL 参考（新建库时用）
│   ├── preview-desktop.png
│   └── preview-mobile.png
├── package.json
└── wrangler.toml
```

要点：

- `wrangler.toml` 里 `main = "src/index.js"`，所以 Worker 代码必须叫这个路径。
- `[assets] directory = "./public"`，所以**前端页面必须叫 `public/index.html`**。放在仓库根目录的 `index.html` 不会被上传，也不会有任何提示——这是“部署完还是旧页面”最常见的原因。
- `tests/` 不参与部署，随便放本机都行；它用 `../src/index.js` 相对引入。

## 文件清单（用来核对是不是完整版本）

| 文件 | 行数 | 大小 | SHA256（前 16 位） |
|---|---|---|---|
| `src/index.js` | 779 | 22 KB | `08f8c4920a30fb3e` |
| `public/index.html` | 711 | 25 KB | `f3f889588bc2c2c6` |
| `public/assets/echarts.min.js` | 45 | 1.0 MB | `e84270bd0cd5bdf6` |
| `wrangler.toml` | 50 | 2.1 KB | `2dc37b12ba8f44bc` |
| `package.json` | 21 | 0.6 KB | `f3a6004c42690c10` |
| `tests/worker.test.mjs` | 173 | 7.5 KB | `b9e0242947472cb7` |

Windows PowerShell 核对方式：

```powershell
cd 你的项目目录
Get-FileHash .\public\index.html, .\src\index.js -Algorithm SHA256 | Format-List
Get-Content .\public\index.html -TotalCount 8     # 第 7 行应是 <title>A股两融余额 · 今日看板</title>
```

## 部署

```bash
npm install
npm run db:migrate:remote          # 首次建表（已有表则跳过）
npx wrangler secret put SYNC_TOKEN # 管理接口令牌
npm run deploy
```

首次灌数据（一次性全量回填）：

```bash
curl -X POST "https://你的域名/api/admin/backfill" -H "Authorization: Bearer 你的token"
```

之后交给 `[triggers].crons`：每个交易日北京时间 08:30 / 18:30 / 20:30 / 22:30 各抓一次。

## 灌入历史数据（2014-01-02 ~ 最新，共 3158 个交易日）

`data/margin_history_2014.sql`：**3158 个交易日，2014-01-02 ~ 2026-12-28**，来源东方财富 `RPTA_RZRQ_LSHJ`，金额单位是元。另有 `data/margin_2014_part1~4.sql` 四段拆分版（各约 790 行 / 92 KB），网络不稳时分开传。

```bash
npx wrangler d1 execute a-share-margin-db --remote --file=./data/margin_history_2014.sql
```

- `INSERT OR REPLACE`，重复执行不报错、不产生重复行。
- 列顺序与 Worker 的 UPSERT 一致（含 `source_payload` 占位），不受线上 Worker 版本影响。
- 导入后 `/api/health` 的 `count` 应为 3158，`latestDate` 与导入前一致。
- 前端「历史数据」表格**不再跟随范围按钮**，始终显示全部历史（最多渲染最近 1000 行，更多用「导出 CSV」）；范围按钮只切上方图表。

想换起始日，重新生成即可：

```bash
node scripts/fetch-history.mjs 2010-01-01 data/margin_history_2010.sql
npx wrangler d1 execute a-share-margin-db --remote --file=./data/margin_history_2010.sql
```

## 部署日志里两个必看的报错

### 1. Worker 名不匹配（这就是"部署了还是旧页面"的根因）

```
[WARNING] Failed to match Worker name. Your config file is using the Worker name "agu",
but the CI system expected "agu1". Overriding using the CI provided Worker name.
...
Uploaded agu1
```

意思：Workers Builds 这个构建项目挂在 `agu1` 上，`wrangler.toml` 写的是 `agu`，wrangler 被 CI 强制改名，把代码部署到 `agu1`；而自定义域名 `2.diyixiangxian.dpdns.org` 还绑在老 Worker `agu` 上。于是**每次部署都"成功"，访问域名却永远是老页面**。

线上实测证据（2026-12-29）：域名下 `/api/summary` 返回 404、`/api/health` 只有 `count/latestDate/targetEndDate` 没有 `lastSync` —— 跑的是老代码。

修法（二选一）：

- **A（推荐）**：把域名改绑到 `agu1`。Dashboard → Workers & Pages → `agu` → Settings → Domains & Routes → 删除 `2.diyixiangxian.dpdns.org`；再进 `agu1` → Settings → Domains & Routes → Add custom domain → 填同一个域名。之后 `wrangler.toml` 用 `name = "agu1"`（本包已改好），重新 build 一次。
- **B**：让构建项目去部署 `agu`。删掉 `agu1` 那个 Git 连接，在 `agu` 下重新连仓库；`wrangler.toml` 里把 `name` 改回 `"agu"`。

搬运完成后，老的 `agu` 直接删掉，别留两个同名功能的 Worker。

### 2. Cron 触发器超限

```
code: 10072  This account has reached the Workers Free limit of 5 cron triggers per account.
```

Free 版的 5 个 Cron Trigger 是**按账户**算的，不是按 Worker。原来写了 4 条独立表达式，加上账户里已有的就超了。本包已改成一条逗号列表表达式（只占 1 个触发器）：

```toml
crons = ["30 0,10,12,14 * * 1-5"]
```

如果这样还报同样的错，说明 5 个位置被别的 Worker 占满了：删掉老的 `agu`（它自己通常也挂了几条），或在 Dashboard 里清理其它 Worker 的触发器；实在腾不出来，就先把 `[triggers]` 整段注释掉让部署变绿，再单独到 Dashboard 里加一条定时。

## “部署完还是旧页面”排查顺序

1. **确认新 HTML 真的进了 `public/`**
   ```powershell
   Get-Content .\public\index.html -TotalCount 8
   ```
   看到 `<title>A股两融余额 · 今日看板</title>` 才算对；如果还是“A股沪深京两融余额数据中心”，说明文件放错了位置（很可能在仓库根目录）。

2. **确认 deploy 用的是这个目录**
   ```bash
   npx wrangler deploy --dry-run --outdir=.dryrun
   ```
   或直接看 `wrangler deploy` 输出里的资产行，应能看到 `public/index.html`。若输出里一个 assets 都没有，说明 `wrangler.toml` 没被读到（比如在子目录执行、或文件改名成了 `wrangler.jsonc`）。

3. **确认线上真的变了**（绕过所有缓存）
   ```bash
   curl -s "https://你的域名/?v=$(date +%s)" | grep -o "<title>[^<]*"
   ```

4. **浏览器**：`Ctrl + F5` 硬刷新，或开无痕窗口。响应头是 `cache-control: public, max-age=0, must-revalidate`，正常会回源，但代理/企业网关可能自己缓存。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/summary` | 最新余额 + 较上一交易日 + 本周变化（看板首屏） |
| GET | `/api/data` | `?start=&end=&period=daily\|weekly\|monthly\|yearly&limit=` |
| GET | `/api/futures` | 股指期货持仓（中信 vs 前20会员净多单、当日变化），实时代理中金所 |
| GET | `/api/health` | 库内条数、最新日期、最近一次同步状态 |
| POST | `/api/sync` | 手动增量同步（15 分钟节流） |
| POST | `/api/admin/backfill` | 全量回填（需 `Authorization: Bearer $SYNC_TOKEN`） |
| GET | `/api/admin/status` | 最近 20 次同步记录（需令牌） |

## 股指期货持仓模块（首页第三块）

不落库、不改表结构，请求 `/api/futures` 时实时代理中金所每日持仓排名，返回后前端渲染成表格；隔离实例内缓存 10 分钟。

- 数据源：`http://www.cffex.com.cn/sj/ccpm/YYYYMM/DD/{IF|IH|IC|IM}_1.csv`。
  **必须带 `_1` 后缀**，无后缀返回 503；文件是 GBK 编码，一个文件含该品种全部合约的前 20 名会员。
- 不解码整行：只把「中信期货」四个字的 GBK 字节（`D6 D0 D0 C5 C6 DA BB F5`）当作前缀去匹配席位，数字列按 ASCII 直接读，
  这样在 Workers 里不需要 GBK 码表（`TextDecoder('gbk')` 在 Workers 不可用）。
- 口径（与用户截图逐一对上，2026-12-28）：
  - 净多单变化 = Σ(中信当日多单增减) − Σ(中信当日空单增减) → IH 352 / IF 992 / IC 1040 / IM 559，合计 2943
  - 全市场净多单变化 = 全部前 20 会员的同样算法 → IH −111 / IF +380 / IC −1031 / IM +2055
  - 注意：**不能**用「两日净持仓相减」，那会得到 −1835 / −3605 / −4591 / −1467，与截图不符。
- 回退策略：从今天往前最多找 5 个工作日（跳过周末），4 品种 × 5 天 × 2 次重试 = 40 个子请求，留出 Workers 50 个子请求的余量；
  一个品种都没拿到就返回 502，前端显示「暂不可用」，不影响两融主看板。
- 时效：中金所收盘后约 15:30 更新，所以当天数据要到 15:30 之后才有；早上打开看到的是前一交易日收盘持仓。

## 当成 App 用（PWA，已内置）

不用上架商店，手机浏览器打开后「添加到主屏幕」，就是一个全屏图标入口。

- 文件：`public/manifest.json`（standalone、竖屏、主题色）、`public/sw.js`（离线壳）、`public/icon-{180,192,512}.png`。
- 缓存策略：页面与 `/api/*` 一律**网络优先**（保证你看到的是最新一版），断网时才回退到上一次成功的响应——这时页面上的日期能看出数据是哪天的；ECharts、图标等静态文件缓存优先并在后台刷新。
- iPhone：Safari 底部「分享」→「添加到主屏幕」；页面顶部会自动出现这条提示。
- Android：Chrome 会触发 `beforeinstallprompt`，页面出现「添加到桌面」按钮。
- 更新页面后如果手机上还是旧的壳：把 `sw.js` 里的 `VERSION` 改一下（例如 `agu-v1` → `agu-v2`）再部署，老缓存才会整体作废。
- `public/_headers` 让 `sw.js` 走 `no-cache`，避免 CDN 缓存住旧的 Service Worker。

## 测试

```bash
npm test    # node --no-warnings tests/worker.test.mjs
```

需要 Node 22+（用的是内置 `node:sqlite` 做内存库，不会碰线上 D1，也不会请求东财接口）。
