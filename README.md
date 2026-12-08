# 摆摊每日算账助手（拉面版）

PAYATHON 第 4 号作品 · Vibe Pay 网页应用。给摆摊的人算每天到底赚了多少：记卖了多少碗，自动按每碗用料算变动成本，再扣固定成本，得出毛利、净利、时薪；周复盘连续两周下滑标红；好 / 中 / 差三档情景对比。

只算用户自己填的数：不编市场价、批发价，不推荐摊位、品类或品牌，不给投资建议。

```
public/index.html   单页前端（记账、周复盘、三档、Pro 工具、付费解锁、导出导入）
public/core.js      计算核心（纯函数，浏览器和 Node 都能用）
server.js           支付宝即刻收支付 + 解锁码核对；支付密钥只在这里读环境变量。不碰 AI
api/*.js            Vercel 函数入口（product / entitlement / purchase），都指向 server.js
vercel.json         静态目录 public
```

## 运行
```bash
npm install
npm start     # http://localhost:3000
```
不配任何环境变量也能打开：记账、三笔账、用料明细都能用，购买按钮置灰。

## 档位
| 档位 | 价格 | 内容 |
| --- | --- | --- |
| 免费版 | 0 | 记 7 天（演示数据不算）；单日三笔账；当日用料明细 |
| 基础版 | 9.9 一次买断 | 无限记、周复盘、三档对比、导出 / 导入 JSON、解锁码恢复 |
| Pro 版 | 19.9 一次买断 | 基础版全部 + AI 周复盘、进货清单、定价测算、多摊位对比（最多 3 个）、月度报表（打印 / 存 PDF）、AI 模式。软件解锁，**不含 AI Token**：AI 复盘用用户自己的 Key，不限次数 |

## 解锁码怎么工作
- 点购买时，浏览器随机生成一个码：基础版 `9LM` + 8 位数字，Pro 版 `2LM` + 8 位数字。这个码就是即刻收接口里的 `external_buyer_id`（服务端加前缀 `stall-ledger-`）。
- 付款后，服务端用这个码调 `purchase.consult`，只有 `decision=ALLOW` 才解锁，页面弹出解锁码让用户截图。
- 换浏览器：输入解锁码 → 服务端再用这个码查一次 → ALLOW 就恢复，不用再付。记录靠“导出 JSON / 导入 JSON”带过去。
- 同一浏览器再打开，直接按本地保存的码解锁，后台再向服务端核对；服务端明确说没买会取消解锁，网络不通则保持。
- **为什么不用“交易号后 8 位”**：即刻收的 `purchase.consult` 只返回 `decision`，不返回支付宝交易号，服务端拿不到交易号，也就没法核对用户输入的交易号。用“付款前生成的码”作为购买身份，可以每次都向支付宝核对。

## 双模式 + 自带 Key（BYOK）
- **本地模式（默认）**：账本只在浏览器里计算和保存。只有付款、输入解锁码、打开页面核对时，会把解锁码（不含账本）发给服务端。
- **AI Key 设置**：用户选服务商，粘贴自己的 API Key，选模型后保存。可用这个 Key 拉取模型列表（不耗 Token，顺便测试连接）。

  | 服务商 | 接口 | 模型列表 |
  | --- | --- | --- |
  | DeepSeek | `https://api.deepseek.com`（OpenAI 兼容） | 有 |
  | 通义千问（阿里云百炼） | `https://dashscope.aliyuncs.com/compatible-mode/v1` | 有 |
  | Kimi（月之暗面） | `https://api.moonshot.cn/v1` | 有 |
  | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | 有 |
  | Gemini | Google `generateContent` | 有 |
  | Claude | Anthropic Messages（带浏览器直连头） | 有 |
  | OpenAI | `https://api.openai.com/v1` | 有 |
  | 自定义 | 用户填名称 + https 接口根地址，请求 `地址/chat/completions`（OpenAI 兼容） | 请求 `地址/models` |

  - 已在真实 Chromium 里用假 Key 测过：DeepSeek、通义千问、Kimi、智谱、Gemini、Claude、OpenAI 都允许浏览器直连，并能正确识别“Key 无效”。
  - 豆包（火山方舟）不在列表里：火山方舟接口不支持浏览器直接跨域调用，需服务端中转，暂不支持。上一版存过的豆包 Key 会在打开页面时自动从本地删除。
  - 自定义服务商必须允许浏览器跨域调用，否则会显示“连不上”。
  - Key、自定义名称和地址只存在这个浏览器的 localStorage（`stall_ledger_byok_v1`），不上传、不经过我们的服务器，不写进导出的 JSON。点“删除 Key”立即清掉，并切回本地模式。
  - 因为支持自定义地址，页面 CSP 的 `connect-src` 放宽为 `'self' https:`（只限 https，不再限定域名）。页面不加载任何外部脚本，所有用户输入在显示前都会转义。
- **AI 模式（Pro + 已填 Key）**：切换时先弹确认，写明发给哪家、用哪个模型。只在点“生成 AI 复盘”时，浏览器直接请求服务商一次，内容是最近 14 天的日期、碗数、单价、收入、变动成本、净利、时薪；不传摊位名或任何个人信息。页面可以展开看“本次发给服务商的内容”。
- 我们不提供 AI 算力，也不限次数，Token 费用由用户自己的服务商账户结算。
- 没有 Key、或服务商报错（Key 无效、限流、模型名不对、网络不通）时，AI 复盘自动用本地模板生成，并写明原因。
- 进货清单、定价测算、多摊位对比、月度报表永远是本地算，不用 Key。

## 配置（环境变量，见 `.env.example`）
| 变量 | 说明 |
| --- | --- |
| `ALIPAY_APP_ID` / `ALIPAY_PRIVATE_KEY` / `ALIPAY_PUBLIC_KEY` / `ALIPAY_KEY_TYPE` | 可以和 1 号用同一个支付宝应用 |
| `LEDGER_BASIC_PRODUCT_ID` | 在“即刻收”**新建**的 9.9 永久买断商品 ID。不要填 1 号的商品 |
| `LEDGER_PRO_PRODUCT_ID` | 新建的 19.9 永久买断商品 ID。不填则 Pro 按钮置灰 |
| `PUBLIC_BASE_URL` | 本应用的公网地址，付款后跳回这里 |

两档必须是两个商品：买断商品的 `purchase.consult` 结果不区分档位，同一个商品里放两档就分不出用户买的是哪档。

## 部署到 Vercel
建议**新建一个 Vercel 项目**，不要动 1 号的项目：
1. Vercel → Add New… → Project → 导入 `xyn00618-collab/New-repository`，Framework Preset 选 `Other`。
2. 加上面的环境变量。
3. 项目 Settings → Environments → Production → Branch Tracking 改成 `stall-daily-ledger`，然后 Redeploy。
4. 把得到的 `https://xxx.vercel.app` 填进 `PUBLIC_BASE_URL`，再 Redeploy 一次。
5. 先用一个浏览器真付一笔，拿到解锁码；换另一个浏览器输入解锁码，确认能恢复。

如果直接用 1 号项目的 Preview 部署，Vercel 默认开着 Deployment Protection，评委可能打不开，所以不推荐。

## 成本设置（拉面只是默认模板）
- “成本设置”卡片里全部可改：卖什么、售卖单位（碗 / 份 / 杯 / 串…）、单价、每天工时；每份用料的名称、用量、用量单位、每份成本（可加、可删）；每天固定成本（摊位费、设备折旧、水电燃气，可加、可删、可改名）。
- 输入时实时显示每份变动成本、固定成本合计、每份毛利、保本销量；点“保存设置”才生效，“放弃修改”回到已保存的数。
- 保存后，**今天和以后**的记录按新设置重算；今天以前的记录保留当时的数（每条记录存了当时的成本快照）。单价、工时只有在那天还是旧默认值时才跟着改，那天手动填过的不动。
- “换成拉面模板”恢复默认（每碗 11 元、固定 130 元 / 天、单价 20、工时 7）；“换成空白模板”给别的摆摊类型从头填。页面上的“碗”会跟着售卖单位变。

## 部署到 Netlify（和 Vercel 并存，互不影响）
`netlify.toml` 指定静态目录 `public`；`netlify/functions/api.mjs` 把 `/api/*` 转给同一份 `server.js`。Vercel 不读这两个文件。
1. Netlify → Add new site → Import an existing project → GitHub → 选 `xyn00618-collab/New-repository`。
2. Branch to deploy 选 `stall-daily-ledger`；Build settings 保持默认（`netlify.toml` 已写好）。
3. Site configuration → Environment variables 加：`ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`、`ALIPAY_PUBLIC_KEY`、`ALIPAY_KEY_TYPE`（如需要）、`LEDGER_BASIC_PRODUCT_ID`、`LEDGER_PRO_PRODUCT_ID`。
4. Deploy 完拿到 `https://xxx.netlify.app`，把它填进 `PUBLIC_BASE_URL`，再 Trigger deploy 一次。不填时服务端用 Netlify 的正式地址。
5. 两份部署共用同一个即刻收商品，用同一个解锁码在哪边都能恢复；账本存在各自域名的浏览器里，换域名要导出 / 导入 JSON。

## 演示数据（虚构）
第一次打开会载入上一周周一到周五、每天 70 碗的演示记录，不占免费天数，可一键清除。
中档 70 碗：收入 1400、变动成本 770、毛利 630、净利 500、时薪约 71.4；面条 10.5kg、汤底 21L、叉烧 2.1kg、鸡蛋 70 个、青菜 3.5kg。周复盘：5 天净利 2500、收入 7000。
