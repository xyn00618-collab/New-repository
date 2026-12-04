/**
 * 账单到期小管家 - 服务端（只负责支付，账单数据不经过这里）
 *
 * 接入路径：支付宝 AI 付 · Vibe Pay · 智能收款套件（即刻收）· 直连模式 · 永久买断（ONE_TIME）
 * 官方文档：https://aipay.alipay.com/docs/vibe-pay/nowpay/direct/nowpay-direct.md
 *
 * 用到的官方接口（价格、档位都来自商户在“即刻收”小程序里配置的商品，代码里不写价格）：
 *   alipay.aipay.nowpaydirect.charge.query    查商品是否可售、档位和价格
 *   alipay.aipay.nowpaydirect.purchase.consult 查用户是否已买断；没买则返回支付宝托管购买入口
 *
 * 密钥只从环境变量读取，只在这个文件里使用，前端拿不到。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const QRCode = require('qrcode');
const { AlipaySdk, AlipayRequestError } = require('alipay-sdk');

const PORT = process.env.PORT || 3000;
// 公网地址：优先用 PUBLIC_BASE_URL；在 Vercel 上没设时退回 Vercel 分配的正式域名；本地用 localhost
const BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : `http://localhost:${PORT}`)
).replace(/\/$/, '');
// 商品 ID 不是密钥（每次请求都会带上），所以直接给默认值；也可用环境变量覆盖
const PRODUCT_ID = process.env.NOWPAY_PRODUCT_ID || 'DIRECT_995e9b74477939bdb0bb53b16dc2a9df';
const ENV_LABEL = process.env.ALIPAY_ENV === 'sandbox' ? 'sandbox' : 'live';
const PUBLIC_DIR = path.join(__dirname, 'public');
// Vercel 的函数文件系统只读（/tmp 除外）。这个文件只是本地备份，Vercel 上请看函数日志
const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL ? '/tmp/bill-reminder' : path.join(__dirname, 'data'));

const unescapeKey = (k) => (k || '').replace(/\\n/g, '\n');

// 延迟创建：没配密钥时 SDK 构造函数会直接报错，这样没配置也能正常启动并提示“未配置”
let alipaySdk;
const getAlipay = () => {
  if (!alipaySdk) {
    const sdk = new AlipaySdk({
      appId: process.env.ALIPAY_APP_ID || 'NOT_SET',
      privateKey: unescapeKey(process.env.ALIPAY_PRIVATE_KEY),
      alipayPublicKey: unescapeKey(process.env.ALIPAY_PUBLIC_KEY),
      gateway: process.env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do',
      keyType: process.env.ALIPAY_KEY_TYPE || 'PKCS8', // Java 工具生成的是 PKCS8；非 Java 工具生成的是 PKCS1
      camelcase: false, // 响应字段保持文档里的 snake_case
      timeout: 9000, // SDK 默认 5 秒，Vercel(美国) 到支付宝(中国) 可能超时；9 秒仍在 Vercel 的 10 秒限制内
    });
    // 支付宝对“报错”响应（如 isv.invalid-app-id）不带签名。SDK 验签时 sign 为 undefined 会直接崩溃，
    // 盖住真正的错误码。这里改成：没有签名就抛出一个带原始内容的错误，交给 describeFailure 解析。
    // 注意：没有签名的“成功”响应也一律不接受（见 describeFailure 里的 unsigned_success_rejected）。
    const verify = sdk.checkResponseSign.bind(sdk);
    sdk.checkResponseSign = (raw, key, sign, traceId) => {
      if (!sign) throw new AlipayRequestError('UNSIGNED_RESPONSE', { traceId, responseDataRaw: raw });
      return verify(raw, key, sign, traceId);
    };
    alipaySdk = sdk;
  }
  return alipaySdk;
};

const configured = () =>
  !!(process.env.ALIPAY_APP_ID && process.env.ALIPAY_PRIVATE_KEY && process.env.ALIPAY_PUBLIC_KEY && PRODUCT_ID);

// ---------- 诊断日志（不含任何密钥） ----------
const gatewayHost = () => { try { return new URL(process.env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do').host; } catch { return 'invalid-gateway-url'; } };

function toPem(raw, label) {
  const k = unescapeKey(raw).trim();
  if (k.includes('BEGIN')) return k;
  return `-----BEGIN ${label}-----\n${k.replace(/\s+/g, '').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----`;
}
const parses = (fn) => { try { fn(); return true; } catch { return false; } };

// 第一次调用时打印一次配置自检：只打印“有没有、能不能解析”，不打印密钥内容
let configLogged = false;
function logConfigOnce() {
  if (configLogged) return;
  configLogged = true;
  const keyType = process.env.ALIPAY_KEY_TYPE || 'PKCS8';
  console.log('[alipay-config]', JSON.stringify({
    gateway_host: gatewayHost(),
    env_label: ENV_LABEL,
    product_id: PRODUCT_ID,
    app_id_set: !!process.env.ALIPAY_APP_ID,
    app_id_looks_valid: /^\d{16}$/.test(process.env.ALIPAY_APP_ID || ''),
    private_key_parses: parses(() => crypto.createPrivateKey(toPem(process.env.ALIPAY_PRIVATE_KEY || '', keyType === 'PKCS1' ? 'RSA PRIVATE KEY' : 'PRIVATE KEY'))),
    private_key_type: keyType,
    alipay_public_key_parses: parses(() => crypto.createPublicKey(toPem(process.env.ALIPAY_PUBLIC_KEY || '', 'PUBLIC KEY'))),
    public_base_url: BASE_URL,
  }));
}

// 把一次失败变成一行日志，并归类原因。raw_preview 是支付宝返回的原始内容（JSON 才截取正文；HTML 只记标题）
function describeFailure(method, e) {
  const raw = typeof e.responseDataRaw === 'string' ? e.responseDataRaw : '';
  const looksHtml = /^\s*<(!doctype|html)/i.test(raw);
  const title = looksHtml ? ((raw.match(/<title>([^<]*)/i) || [])[1] || '').trim() : '';
  const headers = e.responseHttpHeaders || {};
  // SDK 遇到非 2xx 时只把状态码写在 message 里（“HTTP 请求错误, status: 504”）
  const status = e.responseHttpStatus || Number((String(e.message).match(/status:\s*(\d{3})/) || [])[1]) || null;
  // 无签名的报错响应：直接从原始 JSON 里取出真正的错误码
  let unsigned = null;
  if (/UNSIGNED_RESPONSE/.test(e.message || '')) {
    try {
      const body = JSON.parse(raw);
      unsigned = body[method.replace(/\./g, '_') + '_response'] || body.error_response || null;
    } catch { /* 解析不了就按原始内容记录 */ }
  }
  let kind = 'network';
  if (unsigned) kind = unsigned.code === '10000' ? 'unsigned_success_rejected' : unsigned.sub_code || unsigned.code || 'unsigned_error';
  else if (/UNSIGNED_RESPONSE/.test(e.message || '')) kind = 'unsigned_unparseable';
  else if (status && status >= 400) kind = 'http_' + status;
  else if (looksHtml) kind = 'gateway_not_json';
  else if (/验签失败/.test(e.message || '')) kind = 'bad_response_signature';
  else if (/Response 格式错误/.test(e.message || '')) kind = 'bad_response_format';
  else if (e.subCode) kind = e.subCode;
  const HINTS = {
    'isv.invalid-app-id': 'AppID 无效：核对 ALIPAY_APP_ID 是否是这个网关（正式/沙箱）对应的应用',
    'isv.invalid-signature': '网关验签失败：应用私钥与支付宝后台提交的应用公钥不匹配，或 ALIPAY_KEY_TYPE（PKCS8/PKCS1）不对',
    'isv.missing-signature-config': '应用没有配置应用公钥：到开放平台应用里提交应用公钥',
    'isv.insufficient-isv-permissions': '应用没有这个接口的权限：确认即刻收直连接口已对该应用开通',
    'aop.unauthorized-method': '应用没有这个接口的权限：确认即刻收直连接口已对该应用开通',
    unsigned_success_rejected: '收到没有签名的“成功”响应，已拒绝（不会解锁）',
  };
  const hint =
    HINTS[kind] ? HINTS[kind] :
    kind === 'gateway_not_json' && gatewayHost().includes('alipaydev')
      ? '沙箱网关对这个接口返回了网页而不是 JSON：沙箱网关不识别即刻收直连接口。请改用正式网关 openapi.alipay.com'
      : kind === 'gateway_not_json' ? '网关返回了网页而不是 JSON，请核对 ALIPAY_GATEWAY' : '';
  console.error('[alipay-error]', JSON.stringify({
    method,
    kind,
    gateway_host: gatewayHost(),
    http_status: status,
    signed: unsigned ? false : undefined,
    content_type: headers['content-type'] || null,
    trace_id: e.traceId || null,
    message: String(e.message || '').slice(0, 300),
    code: unsigned ? unsigned.code : undefined,
    msg: unsigned ? unsigned.msg : undefined,
    sub_code: unsigned ? unsigned.sub_code : undefined,
    sub_msg: unsigned ? unsigned.sub_msg : undefined,
    html_title: title || undefined,
    raw_length: raw.length,
    raw_preview: looksHtml ? undefined : raw.replace(/\s+/g, ' ').slice(0, 600),
    text_preview: looksHtml ? raw.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) : undefined,
    hint: hint || undefined,
  }));
  return kind;
}

// ---------- 调官方接口 ----------
// SDK 会验响应签名。网关返回码不是 10000 时当作失败；失败时把原始返回写进日志。
async function callAlipay(method, bizContent) {
  logConfigOnce();
  let r;
  try {
    r = await getAlipay().exec(method, { bizContent }, { validateSign: true });
  } catch (e) {
    const err = new Error(`${method} 请求失败`);
    err.kind = describeFailure(method, e);
    throw err;
  }
  if (r.code !== '10000') {
    console.error('[alipay-error]', JSON.stringify({ method, kind: r.sub_code || r.code, code: r.code, msg: r.msg, sub_code: r.sub_code, sub_msg: r.sub_msg, trace_id: r.traceId || null }));
    const err = new Error(`${method} 失败: ${r.code} ${r.sub_code || ''}`);
    err.kind = r.sub_code || r.code;
    err.subCode = r.sub_code;
    throw err;
  }
  return r;
}

const chargeQuery = () => callAlipay('alipay.aipay.nowpaydirect.charge.query', { out_product_id: PRODUCT_ID });

const purchaseConsult = (buyerId, withCallback) =>
  callAlipay('alipay.aipay.nowpaydirect.purchase.consult', {
    out_product_id: PRODUCT_ID,
    external_buyer_id: buyerId,
    ...(withCallback ? { callback_url: `${BASE_URL}/?pay=return` } : {}), // 仅页面返回，不代表付款成功
  });

// 没有登录体系：用浏览器里随机生成的 UUID 当“权益受益人标识”
const validBuyerId = (s) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);

// 第一次确认买断成功时留一条本地记录（正式凭证是支付宝/即刻收里的订单和收据）
function recordPurchase(buyerId) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, 'purchases.jsonl');
    const hash = crypto.createHash('sha256').update(buyerId).digest('hex').slice(0, 16);
    const seen = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (seen.includes(hash)) return;
    const line = JSON.stringify({ buyer: hash, product: PRODUCT_ID, env: ENV_LABEL, decision: 'ALLOW', at: new Date().toISOString() });
    console.log('purchase confirmed:', line); // Vercel 上这条会出现在函数日志里
    fs.appendFileSync(file, line + '\n');
  } catch (e) {
    console.error('写购买记录失败:', e.message);
  }
}

// ---------- HTTP ----------
function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10000) reject(new Error('too large'));
    });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, BASE_URL);

  // 1) 查商品：能不能买、多少钱（价格来自即刻收里配置的商品）
  if (req.method === 'GET' && url.pathname === '/api/product') {
    if (!configured()) return json(res, 200, { ready: false, reason: 'not_configured', env: ENV_LABEL });
    try {
      const r = await chargeQuery();
      const option = (r.charging_options || [])[0];
      const ready = r.capability_status === 'ENABLED' && r.billing_mode === 'ONE_TIME' && !!option;
      return json(res, 200, {
        ready,
        reason: ready ? '' : r.capability_status === 'ENABLED' ? 'unexpected_billing_mode' : r.capability_status,
        name: r.product_name || '',
        price: option ? option.price : '',
        env: ENV_LABEL,
      });
    } catch (e) {
      return json(res, 200, { ready: false, reason: e.kind || 'query_failed', env: ENV_LABEL });
    }
  }

  // 2) 用户是否已买断：只信 purchase.consult 的 decision
  if (req.method === 'GET' && url.pathname === '/api/entitlement') {
    const buyer = url.searchParams.get('buyer');
    if (!validBuyerId(buyer)) return json(res, 400, { error: 'bad_buyer' });
    if (!configured()) return json(res, 200, { allowed: false });
    try {
      const r = await purchaseConsult(buyer, false);
      const allowed = r.decision === 'ALLOW';
      if (allowed) recordPurchase(buyer);
      return json(res, 200, { allowed });
    } catch (e) {
      return json(res, 502, { allowed: false, error: 'check_failed', reason: e.kind || 'check_failed' }); // 查不到时不放行
    }
  }

  // 3) 用户点“支付”：返回支付宝官方托管购买页入口
  if (req.method === 'POST' && url.pathname === '/api/purchase') {
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'bad_json' }); }
    if (!validBuyerId(body.buyer)) return json(res, 400, { error: 'bad_buyer' });
    if (!configured()) return json(res, 503, { error: 'not_configured' });
    try {
      const r = await purchaseConsult(body.buyer, true);
      if (r.decision === 'ALLOW') return json(res, 200, { allowed: true });
      if (r.decision !== 'PURCHASE_REQUIRED' || !r.purchase_url) return json(res, 409, { error: 'not_purchasable', reason: r.reason_code || r.decision });
      const qr = r.purchase_qr_code ? await QRCode.toDataURL(r.purchase_qr_code, { margin: 1, width: 240 }) : '';
      return json(res, 200, { allowed: false, purchaseUrl: r.purchase_url, qrImage: qr });
    } catch (e) {
      return json(res, 502, { error: 'purchase_failed', reason: e.kind || 'purchase_failed' });
    }
  }

  // 4) 静态文件
  if (req.method === 'GET') {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
    return fs.readFile(file, (err, buf) => {
      if (err) return send(res, 404, 'Not found');
      send(res, 200, buf, `${{ '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' }[path.extname(file)] || 'application/octet-stream'}; charset=utf-8`);
    });
  }
  send(res, 404, 'Not found');
}

// 供 Vercel 函数使用（api/*.js 会 require 这个文件）；本地 `npm start` 时直接起服务
const onRequest = (req, res) => handle(req, res).catch((e) => { console.error(e); send(res, 500, 'Server error'); });
module.exports = onRequest;

if (require.main === module) {
  http
    .createServer(onRequest)
    .listen(PORT, () => console.log(`账单到期小管家 ${BASE_URL}  支付: ${configured() ? '已配置(' + ENV_LABEL + ')' : '未配置'}`));
}
