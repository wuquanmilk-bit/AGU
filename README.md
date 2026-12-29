# 沪深京 A 股两融余额看板

Cloudflare Workers + D1 + 静态资源（public/）。前端看板 + 后端采集，每个交易日自动抓取两融数据。

## 目录结构（部署前请按这个结构摆好）

```
.
├── src/
│   └── index.js            # Worker 主代码：/api/* 接口 + 定时采集
├── public/
│   └── index.html          # 前端看板（静态资源，由 ASSETS 绑定直出）
├── tests/
│   └── worker.test.mjs     # 本地回归测试，不进部署包
├── migrations/             # D1 建表脚本（你自己的，按需保留）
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
| `src/index.js` | 779 | 21 KB | `08f8c4920a30fb3e` |
| `public/index.html` | 681 | 27 KB | `045bbce6e4b5990b` |
| `wrangler.toml` | 40 | 1.0 KB | `d1ce071ecbca7dce` |
| `package.json` | 22 | 0.6 KB | `a92ddcb594245f0a` |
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
| GET | `/api/health` | 库内条数、最新日期、最近一次同步状态 |
| POST | `/api/sync` | 手动增量同步（15 分钟节流） |
| POST | `/api/admin/backfill` | 全量回填（需 `Authorization: Bearer $SYNC_TOKEN`） |
| GET | `/api/admin/status` | 最近 20 次同步记录（需令牌） |

## 测试

```bash
npm test    # node --no-warnings tests/worker.test.mjs
```

需要 Node 22+（用的是内置 `node:sqlite` 做内存库，不会碰线上 D1，也不会请求东财接口）。
