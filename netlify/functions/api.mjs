// Netlify 函数入口：把 Web 标准的 Request 转成 server.js 需要的 Node 风格 req/res，路由和支付逻辑都在 ../../server.js
import { createRequire } from 'module';
import { Readable } from 'stream';
const require = createRequire(import.meta.url);
const handler = require('../../server.js');

export default async (request) => {
  const url = new URL(request.url);
  const body = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
  const req = Readable.from(body ? [Buffer.from(body)] : []);
  req.method = request.method;
  req.url = url.pathname + url.search;
  req.headers = Object.fromEntries(request.headers);
  return new Promise((resolve) => {
    let status = 200, headers = {};
    const res = {
      writeHead(s, h) { status = s; headers = h || {}; },
      end(b) { resolve(new Response(b === undefined ? null : b, { status, headers })); },
    };
    handler(req, res);
  });
};

export const config = { path: '/api/*' };
