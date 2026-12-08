// Netlify 函数入口：只做格式转换，路由和支付逻辑都在 ../../server.js（和 Vercel 用的是同一份）。
// netlify.toml 把 /api/* 转到这里；这里把 Netlify 的 event 转成 Node 的 req/res，再交给 server.js。
const { Readable } = require('stream');

// Netlify 函数目录只读，购买记录备份写到 /tmp（只是备份，正式凭证在支付宝）
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/bill-reminder';

const handle = require('../../server');

exports.handler = async (event) => {
  // 还原成原来的 /api/xxx 路径（经过转发后可能是 /.netlify/functions/api/xxx）
  let path = event.path || '/';
  const m = path.match(/^\/\.netlify\/functions\/api(\/.*)?$/);
  if (m) path = '/api' + (m[1] || '');
  const query = event.rawQuery || new URLSearchParams(event.queryStringParameters || {}).toString();

  const body = event.body ? Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8') : Buffer.alloc(0);
  const req = Readable.from(body.length ? [body] : []);
  req.method = event.httpMethod;
  req.url = path + (query ? '?' + query : '');
  req.headers = event.headers || {};

  return new Promise((resolve) => {
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      writeHead(status, headers) { this.statusCode = status; Object.assign(this.headers, headers || {}); },
      end(data) {
        resolve({ statusCode: this.statusCode, headers: this.headers, body: data == null ? '' : Buffer.isBuffer(data) ? data.toString('utf8') : String(data) });
      },
    };
    handle(req, res);
  });
};
