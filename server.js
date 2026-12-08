/**
 * 摆摊每日算账助手 - 服务端
 *
 * 账本数据和用户的 AI Key 都不经过这里。服务端只做两件事：
 *   1. 支付：支付宝 AI 付 · Vibe Pay · 即刻收 · 直连模式 · 永久买断（ONE_TIME）
 *      官方文档：https://aipay.alipay.com/docs/vibe-pay/nowpay/direct/nowpay-direct.md
 *      alipay.aipay.nowpaydirect.charge.query     查商品是否可售、价格
 *      alipay.aipay.nowpaydirect.purchase.consult 查是否已买断；没买则返回支付宝托管购买入口
 *   2. 解锁码：解锁码本身就是 external_buyer_id。换浏览器输入同一个码，服务端用它再问一次
 *      purchase.consult，ALLOW 就恢复。即刻收接口不返回支付宝交易号，所以解锁码不从交易号生成。
 *   AI 周复盘不经过这里：用户在浏览器里填自己的 Key（BYOK），浏览器直接请求 Gemini / Claude / OpenAI。
 *
 * 两档各是一个即刻收商品（买断商品的 consult 结果不区分档位，所以必须分开）：
 *   基础版 9.9  -> LEDGER_BASIC_PRODUCT_ID，解锁码 9LM + 8 位数字
 *   Pro 版 19.9 -> LEDGER_PRO_PRODUCT_ID，  解锁码 2LM + 8 位数字
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const QRCode = require('qrcode');
const { AlipaySdk, AlipayRequestError } = require('alipay-sdk');

const PORT = process.env.PORT || 3000;
const BASE_URL = (
  process.env.PUBLIC_BASE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : process.env.NETLIFY && process.env.URL ? process.env.URL // Netlify 的正式地址
    : `http://localhost:${PORT}`)
).replace(/\/$/, '');
// 这个应用的商品 ID 必须在“即刻收”里新建，不要填 1 号《账单到期小管家》的商品 ID
const PRODUCTS = {
  basic: process.env.LEDGER_BASIC_PRODUCT_ID || '',
  pro: process.env.LEDGER_PRO_PRODUCT_ID || '',
};
const ENV_LABEL = process.env.ALIPAY_ENV === 'sandbox' ? 'sandbox' : 'live';
const PUBLIC_DIR = path.join(__dirname, 'public');
// Vercel / Netlify 的函数文件系统只读（/tmp 除外）
const DATA_DIR = process.env.DATA_DIR || (process.env.VERCEL || process.env.NETLIFY || process.env.AWS_LAMBDA_FUNCTION_NAME ? '/tmp/stall-ledger' : path.join(__dirname, 'data'));

const unescapeKey = (k) => (k || '').replace(/\\n/g, '\n');

let alipaySdk;
const getAlipay = () => {
  if (!alipaySdk) {
    const sdk = new AlipaySdk({
      appId: process.env.ALIPAY_APP_ID || 'NOT_SET',
      privateKey: unescapeKey(process.env.ALIPAY_PRIVATE_KEY),
      alipayPublicKey: unescapeKey(process.env.ALIPAY_PUBLIC_KEY),
      gateway: process.env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do',
      keyType: process.env.ALIPAY_KEY_TYPE || 'PKCS8',
      camelcase: false,
      timeout: 9000, // Vercel(美国) 到支付宝(中国) 可能慢；9 秒仍在函数时限内
    });
    // 支付宝“报错”响应不带签名，SDK 验签会崩溃并盖住真正的错误码；没签名就抛出带原文的错误。
    // 没有签名的“成功”响应一律不接受（见 describeFailure 的 unsigned_success_rejected）。
    const verify = sdk.checkResponseSign.bind(sdk);
    sdk.checkResponseSign = (raw, key, sign, traceId) => {
      if (!sign) throw new AlipayRequestError('UNSIGNED_RESPONSE', { traceId, responseDataRaw: raw });
      return verify(raw, key, sign, traceId);
    };
    alipaySdk = sdk;
  }
  return alipaySdk;
};

const alipayConfigured = () => !!(process.env.ALIPAY_APP_ID && process.env.ALIPAY_PRIVATE_KEY && process.env.ALIPAY_PUBLIC_KEY);
const tierConfigured = (tier) => alipayConfigured() && !!PRODUCTS[tier];

// ---------- 诊断日志（不含任何密钥） ----------
const gatewayHost = () => { try { return new URL(process.env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do').host; } catch { return 'invalid-gateway-url'; } };

function toPem(raw, label) {
  const k = unescapeKey(raw).trim();
  if (k.includes('BEGIN')) return k;
  return `-----BEGIN ${label}-----\n${(k.replace(/\s+/g, '').match(/.{1,64}/g) || []).join('\n')}\n-----END ${label}-----`;
}
const parses = (fn) => { try { fn(); return true; } catch { return false; } };

let configLogged = false;
function logConfigOnce() {
  if (configLogged) return;
  configLogged = true;
  const keyType = process.env.ALIPAY_KEY_TYPE || 'PKCS8';
  console.log('[alipay-config]', JSON.stringify({
    gateway_host: gatewayHost(),
    env_label: ENV_LABEL,
    basic_product_id: PRODUCTS.basic || null,
    pro_product_id: PRODUCTS.pro || null,
    app_id_set: !!process.env.ALIPAY_APP_ID,
    app_id_looks_valid: /^\d{16}$/.test(process.env.ALIPAY_APP_ID || ''),
    private_key_parses: parses(() => crypto.createPrivateKey(toPem(process.env.ALIPAY_PRIVATE_KEY || '', keyType === 'PKCS1' ? 'RSA PRIVATE KEY' : 'PRIVATE KEY'))),
    private_key_type: keyType,
    alipay_public_key_parses: parses(() => crypto.createPublicKey(toPem(process.env.ALIPAY_PUBLIC_KEY || '', 'PUBLIC KEY'))),
    public_base_url: BASE_URL,
  }));
}

function describeFailure(method, e) {
  const raw = typeof e.responseDataRaw === 'string' ? e.responseDataRaw : '';
  const looksHtml = /^\s*<(!doctype|html)/i.test(raw);
  const title = looksHtml ? ((raw.match(/<title>([^<]*)/i) || [])[1] || '').trim() : '';
  const headers = e.responseHttpHeaders || {};
  const status = e.responseHttpStatus || Number((String(e.message).match(/status:\s*(\d{3})/) || [])[1]) || null;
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
      ? '沙箱网关不识别即刻收直连接口，请改用正式网关 openapi.alipay.com'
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
    throw err;
  }
  return r;
}

const chargeQuery = (tier) => callAlipay('alipay.aipay.nowpaydirect.charge.query', { out_product_id: PRODUCTS[tier] });

const purchaseConsult = (code, withCallback) =>
  callAlipay('alipay.aipay.nowpaydirect.purchase.consult', {
    out_product_id: PRODUCTS[tierOf(code)],
    external_buyer_id: buyerIdOf(code),
    ...(withCallback ? { callback_url: `${BASE_URL}/?pay=return` } : {}), // 仅页面返回，不代表付款成功
  });

// ---------- 解锁码 ----------
// 9LM + 8 位数字 = 基础版；2LM + 8 位数字 = Pro 版。码在付款前由浏览器随机生成，作为权益受益人标识。
const CODE_RE = /^[92]LM\d{8}$/;
const normalizeCode = (s) => (typeof s === 'string' ? s.trim().toUpperCase().replace(/\s+/g, '') : '');
const validCode = (s) => CODE_RE.test(s);
const tierOf = (code) => (code[0] === '2' ? 'pro' : 'basic');
const buyerIdOf = (code) => `stall-ledger-${code}`;

function recordPurchase(code) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const file = path.join(DATA_DIR, 'purchases.jsonl');
    const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 16);
    const seen = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (seen.includes(hash)) return;
    const line = JSON.stringify({ code_hash: hash, tier: tierOf(code), product: PRODUCTS[tierOf(code)], env: ENV_LABEL, decision: 'ALLOW', at: new Date().toISOString() });
    console.log('purchase confirmed:', line); // Vercel 上看函数日志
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

  // 1) 查商品：?tier=basic|pro
  if (req.method === 'GET' && url.pathname === '/api/product') {
    const tier = url.searchParams.get('tier');
    if (tier !== 'basic' && tier !== 'pro') return json(res, 400, { error: 'bad_tier' });
    if (!tierConfigured(tier)) return json(res, 200, { ready: false, reason: 'not_configured', env: ENV_LABEL });
    try {
      const r = await chargeQuery(tier);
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

  // 2) 解锁码是否有效：只信 purchase.consult 的 decision
  if (req.method === 'GET' && url.pathname === '/api/entitlement') {
    const code = normalizeCode(url.searchParams.get('code'));
    if (!validCode(code)) return json(res, 400, { error: 'bad_code' });
    const tier = tierOf(code);
    if (!tierConfigured(tier)) return json(res, 503, { allowed: false, error: 'not_configured' });
    try {
      const r = await purchaseConsult(code, false);
      const allowed = r.decision === 'ALLOW';
      if (allowed) recordPurchase(code);
      return json(res, 200, { allowed, tier });
    } catch (e) {
      return json(res, 502, { allowed: false, error: 'check_failed', reason: e.kind || 'check_failed' }); // 查不到时不放行
    }
  }

  // 3) 发起购买：返回支付宝官方托管购买页入口
  if (req.method === 'POST' && url.pathname === '/api/purchase') {
    let body;
    try { body = await readJson(req); } catch { return json(res, 400, { error: 'bad_json' }); }
    const code = normalizeCode(body.code);
    if (!validCode(code)) return json(res, 400, { error: 'bad_code' });
    if (!tierConfigured(tierOf(code))) return json(res, 503, { error: 'not_configured' });
    try {
      const r = await purchaseConsult(code, true);
      if (r.decision === 'ALLOW') return json(res, 200, { allowed: true, tier: tierOf(code) });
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

const onRequest = (req, res) => handle(req, res).catch((e) => { console.error(e); send(res, 500, 'Server error'); });
module.exports = onRequest;

if (require.main === module) {
  http.createServer(onRequest).listen(PORT, () =>
    console.log(`摆摊每日算账助手 ${BASE_URL}  基础版: ${tierConfigured('basic') ? '已配置' : '未配置'}  Pro: ${tierConfigured('pro') ? '已配置' : '未配置'}`));
}
