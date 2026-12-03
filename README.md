# 账单到期小管家 Bill Reminder

单页网页应用：账单到期提醒、本月汇总、60 天未用订阅分析。账单只存浏览器 localStorage。
免费 3 笔，第 4 笔弹付费墙，用**支付宝 AI 付 · Vibe Pay · 智能收款套件（即刻收）买断**解锁。

```
public/index.html   整个前端（审核通过的那一版，只改了支付相关部分）
server.js           支付逻辑；密钥只在这里读取。本地 npm start 起服务，Vercel 上作为函数使用
api/*.js            Vercel 函数入口（product / entitlement / purchase），都指向 server.js
vercel.json         静态目录设为 public
```

## 运行
```bash
npm install
npm start     # http://localhost:3000
```
没配支付环境变量时，账单功能全部可用，付费墙里支付按钮置灰（服务端启动不会报错）。

## 支付怎么接的
官方文档：<https://aipay.alipay.com/docs/vibe-pay/nowpay/direct/nowpay-direct.md>（直连模式，`ONE_TIME` 永久买断）

| 步骤 | 前端 → 服务端 | 官方接口 |
| --- | --- | --- |
| 打开付费墙，显示价格 | `GET /api/product` | `alipay.aipay.nowpaydirect.charge.query`，要求 `ENABLED` 且 `ONE_TIME` |
| 点“用支付宝支付” | `POST /api/purchase` | `alipay.aipay.nowpaydirect.purchase.consult`，返回 `purchase_url` / `purchase_qr_code` |
| 付完回到页面 / 轮询 / 点“我已付款” | `GET /api/entitlement` | 再次 `purchase.consult`，只有 `decision=ALLOW` 才解锁 |

- 价格来自你在“即刻收”配置的商品，代码里没有价格。
- 取消付款、关掉页面、只看到跳转，都不会解锁；查询失败也不解锁。
- 页面每次打开都会向服务端确认购买状态，不读本地缓存。
- 没有登录，所以用浏览器里随机生成的 UUID 当 `external_buyer_id`。清浏览器数据或换设备会找不到已购买记录。
- 手机上会直接拉起支付宝；电脑上显示二维码，用手机支付宝扫码，页面每 3 秒查一次，最多 5 分钟。

## 配置（环境变量，见 `.env.example`）
`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、`ALIPAY_PUBLIC_KEY`、`PUBLIC_BASE_URL`（商品 ID 默认是 `DIRECT_995e9b74477939bdb0bb53b16dc2a9df`，可用 `NOWPAY_PRODUCT_ID` 覆盖），
沙箱联调时再改 `ALIPAY_GATEWAY` 和 `ALIPAY_ENV=sandbox`。这些值只放在托管平台的环境变量里，不进仓库、不进前端。

## 部署到 Vercel（Hobby 免费版，不需要信用卡）
1. 登录 <https://vercel.com>（可用 GitHub 账号登录），点 **Add New… → Project**。
2. 在 Import Git Repository 里选 `xyn00618-collab/New-repository`。如果列表里没有，点 Adjust GitHub App Permissions 授权这个仓库。
3. 点 Import 后，在配置页：
   - **Framework Preset** 选 `Other`。
   - **Root Directory** 保持 `./`。
   - Build / Output 设置保持默认（`vercel.json` 已指定）。
   - 先不要点 Deploy，展开 **Environment Variables** 添加：`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、`ALIPAY_PUBLIC_KEY`；沙箱联调再加 `ALIPAY_GATEWAY` 和 `ALIPAY_ENV=sandbox`。
4. 分支：这个项目的代码在 `bill-reminder` 分支，Vercel 默认部署仓库默认分支，需要二选一：
   - 在 GitHub 仓库 Settings → Branches 把默认分支改成 `bill-reminder`，再导入；或
   - 导入后进 Vercel 项目 Settings → Environments → Production → Branch Tracking，改成 `bill-reminder`，然后到 Deployments 手动 Redeploy。
5. 点 **Deploy**。完成后 Vercel 给出地址，形如 `https://xxx.vercel.app`，这就是公开链接。
6. 把这个地址设为环境变量 `PUBLIC_BASE_URL`（Settings → Environment Variables），然后 **Redeploy** 一次让它生效。付款完成后支付宝会跳回这个地址。
   不设也行：服务端会退回使用 Vercel 的正式域名，但建议显式设置。

注意：环境变量只在重新部署后才对新部署生效。私钥可以把换行写成 `\n` 放在一行；非 Java 工具生成的私钥还要加 `ALIPAY_KEY_TYPE=PKCS1`。
Vercel 上看不到 `data/purchases.jsonl`，确认购买的记录会出现在 Functions 日志里（搜 `purchase confirmed`）。

## 上线顺序
1. 沙箱：填沙箱 AppID/密钥/网关，`ALIPAY_ENV=sandbox`，走一遍付费墙。沙箱通过不代表正式环境通过。
2. 正式：换成正式配置并 Redeploy，用你自己的支付宝付一笔，保存收据。
3. 回到“即刻收”商品页，完成最后一步“在线验证”。

## 账单规则
- 已有的演示数据和日期没有改（电费 12 月 10 日到期，流媒体 = 今天 + 3 天，话费 12 月 5 日已付）。
- “重置演示”只恢复三条演示账单；“清除数据”清空账单，两者都不影响购买状态。
