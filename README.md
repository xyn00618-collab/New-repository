# 账单到期小管家 Bill Reminder

单页网页应用：账单到期提醒、本月汇总、60 天未用订阅分析。账单只存浏览器 localStorage。
免费 3 笔，第 4 笔弹付费墙，用**支付宝 AI 付 · Vibe Pay · 智能收款套件（即刻收）买断**解锁。

```
public/index.html   整个前端（你审核通过的那一版，只改了支付相关部分）
server.js           服务端，只做支付；密钥只在这里
```

## 运行
```bash
npm install
npm start     # http://localhost:3000
```
没配支付环境变量时，账单功能全部可用，付费墙里支付按钮置灰。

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

## 上线顺序
1. 沙箱：填沙箱 AppID/密钥/网关和商品 ID，走一遍付费墙。沙箱通过不代表正式环境通过。
2. 正式：换成正式配置，用你自己的支付宝付一笔，保存收据。
3. 回到“即刻收”商品页，完成最后一步“在线验证”。

## 账单规则
- 已有的演示数据和日期没有改（电费 12 月 10 日到期，流媒体 = 今天 + 3 天，话费 12 月 5 日已付）。
- “重置演示”只恢复三条演示账单；“清除数据”清空账单，两者都不影响购买状态。
