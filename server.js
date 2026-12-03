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
const { AlipaySdk } = require('alipay-sdk');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
// 商品 ID 不是密钥（每次请求都会带上），所以直接给默认值；也可用环境变量覆盖
const PRODUCT_ID = process.env.NOWPAY_PRODUCT_ID || 'DIRECT_995e9b74477939bdb0bb53b16dc2a9df';
const ENV_LABEL = process.env.ALIPAY_ENV === 'sandbox' ? 'sandbox' : 'live';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');

const unescapeKey = (k) => (k || '').replace(/\\n/g, '\n');

const alipay = new AlipaySdk({
  appId: process.env.ALIPAY_APP_ID || 'NOT_SET',
  privateKey: unescapeKey(process.env.ALIPAY_PRIVATE_KEY),
  alipayPublicKey: unescapeKey(process.env.ALIPAY_PUBLIC_KEY),
  gateway: process.env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do',
  keyType: process.env.ALIPAY_KEY_TYPE || 'PKCS8', // Java 工具生成的是 PKCS8；非 Java 工具生成的是 PKCS1
  camelcase: false, // 响应字段保持文档里的 snake_case
});

const configured = () =>
  !!(process.env.ALIPAY_APP_ID && process.env.ALIPAY_PRIVATE_KEY && process.env.ALIPAY_PUBLIC_KEY && PRODUCT_ID);

// ---------- 调官方接口 ----------
// SDK 会验响应签名。网关返回码不是 10000 时当作失败。
async function callAlipay(method, bizContent) {
  const r = await alipay.exec(method, { bizContent }, { validateSign: true });
  if (r.code !== '10000') {
    const err = new Error(`${method} 失败: ${r.code} ${r.sub_code || ''}`);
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
    fs.appendFileSync(
      file,
      JSON.stringify({ buyer: hash, product: PRODUCT_ID, env: ENV_LABEL, decision: 'ALLOW', at: new Date().toISOString() }) + '\n'
    );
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
      console.error(e.message);
      return json(res, 200, { ready: false, reason: 'query_failed', env: ENV_LABEL });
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
      console.error(e.message);
      return json(res, 502, { allowed: false, error: 'check_failed' }); // 查不到时不放行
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
      console.error(e.message);
      return json(res, 502, { error: 'purchase_failed' });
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

http
  .createServer((req, res) => handle(req, res).catch((e) => { console.error(e); send(res, 500, 'Server error'); }))
  .listen(PORT, () => console.log(`账单到期小管家 ${BASE_URL}  支付: ${configured() ? '已配置(' + ENV_LABEL + ')' : '未配置'}`));
