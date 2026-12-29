# A股沪深京两融余额看板（Cloudflare Workers + D1）

目标站点：`https://2.diyixiangxian.dpdns.org`

## 项目结构

- `public/index.html`：网页看板（日/周/月/年、三条曲线、悬停明细、日期筛选、CSV 导出、手动同步）
- `src/index.js`：Worker API、东方财富历史接口抓取、D1 upsert、Cron 定时任务
- `migrations/0001_init.sql`：D1 表结构
- `wrangler.toml`：Worker、D1、Cron 配置
- `public/index-old-reference.html`：原始 HTML 备份，仅供对照

## 重要的数据口径说明

当前自动采集采用东方财富公开市场融资融券历史汇总报表 `RPTA_RZRQ_LSHJ`。融资余额字段优先取 `RZYE`，两融总余额优先取 `RZRQYE`，当源端未提供独立融券余额时，以 `RZRQYE - RZYE` 计算融券余额。网页以全部市场汇总口径展示，数据源网页包含沪市、深市、京市及全部市场维度。它不是交易所官方 API；页面已明确提示以交易所正式披露为准。

**上线前必须做数据核验**：第一次回填后，抽查多个交易日，与东方财富市场交易总量页面以及上交所、深交所、北交所披露值交叉核验。若 Eastmoney 接口字段发生变化，Worker 会报错而不会写入空值/模拟数据。

## 部署前准备

1. Windows 安装 Node.js LTS。
2. 解压项目，进入项目目录，打开 PowerShell。
3. 执行：

```powershell
npm install
npx wrangler login
```

## 创建 D1 数据库

```powershell
npx wrangler d1 create a-share-margin-db
```

命令输出会包含 `database_id`。打开 `wrangler.toml`，将
`REPLACE_WITH_D1_DATABASE_ID` 替换成真实 ID。

应用数据库结构：

```powershell
npx wrangler d1 migrations apply a-share-margin-db --remote
```

## 设置历史回填密钥

生成随机密钥（例如使用 PowerShell）：

```powershell
$token = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
$token
npx wrangler secret put SYNC_TOKEN
```

执行第二条命令后，把刚才生成的密钥粘贴进去。不要把密钥写进 HTML、GitHub 仓库或公开聊天。

## 部署

```powershell
npx wrangler deploy
```

先用 Wrangler 输出的 `workers.dev` 地址测试：

- `/api/health`：检查 D1 是否可用
- `/`：打开看板
- 页面“立即同步”：增量同步最近 20 天

## 首次全量历史回填（必须执行一次）

部署成功后，在 PowerShell 中执行（替换为实际 workers.dev 地址和密钥）：

```powershell
$env:WORKER_URL = "https://a-share-margin-dashboard.你的子域.workers.dev"
$env:SYNC_TOKEN = "你设置的随机密钥"
node .\scripts\backfill.js
```

全量回填从 2024-01-01 到程序内设定的 2026-12-29。后续 Cron 和手动同步会持续更新近 20/35 天范围，重复日期自动 upsert，不重复增加行。若未来要超过 2026-12-29，需要把 `src/index.js` 中 `END_DATE` 常量改为动态日期或新的上限，再重新部署。当前增量同步的 end date 已按北京时间动态计算。

## 自定义域名绑定

目标域名：`2.diyixiangxian.dpdns.org`

Cloudflare Worker Custom Domain 的前提是：`diyixiangxian.dpdns.org` 所属 DNS Zone 必须处于你当前 Cloudflare 账户中并处于 Active 状态。`dpdns.org` 如果只是第三方动态 DNS 服务商提供的子域名，而你没有该 Zone 的 Cloudflare 管理权，就不能直接把这个 hostname 绑定成 Worker Custom Domain。

确认 Zone 可管理后：

1. 打开 Cloudflare Dashboard → Workers & Pages → `a-share-margin-dashboard` → Settings → Domains & Routes。
2. Add → Custom Domain，填写 `2.diyixiangxian.dpdns.org`。
3. 等待 Cloudflare 配置 DNS 和 HTTPS 证书。
4. 如果你希望使用配置文件部署，也可在 `wrangler.toml` 中取消注释末尾的 `[[routes]]` 两段，然后再次部署。不要在 zone 未激活/无管理权限时取消注释。

如果域名不满足 Custom Domain 前提，先使用 `workers.dev` 上线；再选择一个你拥有并已接入 Cloudflare 的域名做自定义域名，或者把 `2.diyixiangxian.dpdns.org` CNAME 指向你有权管理的代理入口（需确认上游 DNS/代理架构）。

## Cron 时间

Cloudflare Cron 按 UTC 执行。当前配置：

- `30 2 * * 1-5` = 北京时间工作日 10:30
- `0 4 * * 1-5` = 北京时间工作日 12:00
- `30 8 * * 1-5` = 北京时间工作日 16:30

Cron 会回查最近 35 个自然日，避免节假日和数据延迟造成漏采。数据源未发布时不会造数据，下一轮会再次检查。

## 安全与运维

- 历史全量回填 `/api/admin/backfill` 需要 `SYNC_TOKEN`。
- 公共手动同步只回查最近 20 天，并限制 15 分钟内最多触发一次。
- `/api/data` 只读公开历史数据。
- 定期导出 D1 备份：

```powershell
npx wrangler d1 export a-share-margin-db --remote --output=backup.sql
```

## 当前版本边界

这份项目是可部署的起始工程，但我无法从本对话直接登录你的 Cloudflare 账户、创建 D1、绑定 DNS 或代替你发布。第一次全量回填也必须在你自己的 Cloudflare 环境执行。上游公开接口并非交易所服务承诺，生产使用前应完成数据抽样核对。
