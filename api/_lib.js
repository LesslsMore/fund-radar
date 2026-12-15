import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
// 用 Node 22 内置的 node:sqlite, 避免原生二进制依赖 (better-sqlite3 无法跨平台打包)
import { DatabaseSync } from 'node:sqlite';
import { buildQuery, ITEM_SQL } from './_query.js';

export { buildQuery };

// 注意: 变量名不能叫 __dirname, Netlify 打包器会注入同名声明导致冲突
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
// 数据库路径用运行时拼接 (nft 打包追踪会静态解析字面量路径, 导致被排除的 db 进部署清单)
const DB_REL = ["db", "funds.db"].join(path.sep);

// 兼容 Vercel 打包路径与本地 node 直跑两种情况
const CANDIDATES = [
  path.join(LIB_DIR, DB_REL),
  path.join(LIB_DIR, "api", DB_REL),
  path.join(process.cwd(), "api", DB_REL),
  path.join(process.cwd(), DB_REL),
];

// .vercelignore 上传时排除了 funds.db (太大导致本地上传不稳),
// 生产环境冷启动时从 GitHub raw 下载最新库(每日 Actions 自动更新)并缓存到 /tmp
const RAW_DB_URL = process.env.RAW_DB_URL ||
  'https://raw.githubusercontent.com/LesslsMore/fund-radar/main/api/db/funds.db';
const MAX_AGE_MS = 6 * 3600 * 1000; // /tmp 缓存超过 6 小时则重新下载
const RETRY_MS = 5 * 60 * 1000; // 下载失败后 5 分钟再试, 期间继续用旧库

// 线上 Serverless 的部署包里可能自带一份旧 funds.db (Netlify 的 zip 里就有)。
// 不能让它盖住 GitHub main 上每天更新的新库, 所以线上只认下载的 /tmp 副本。
const USE_REMOTE_DB = Boolean(
  process.env.FORCE_REMOTE_DB ||
  process.env.VERCEL ||
  process.env.NETLIFY ||
  process.env.AWS_LAMBDA_FUNCTION_NAME ||
  process.env.LAMBDA_TASK_ROOT
);

let _db = null;
let _loadedAt = 0;
let _loading = null;

async function resolveDbPath() {
  if (!USE_REMOTE_DB) {
    const local = CANDIDATES.find((c) => fs.existsSync(c));
    if (local) return local;
  }

  const dest = path.join(os.tmpdir(), 'fund-radar-funds.db');
  const stale = fs.existsSync(dest) &&
    Date.now() - fs.statSync(dest).mtimeMs > MAX_AGE_MS;
  if (!fs.existsSync(dest) || stale) {
    const res = await fetch(RAW_DB_URL);
    if (!res.ok) throw new Error(`db download failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024 * 1024 ||
        buf.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') {
      throw new Error(`db download invalid: ${buf.length} bytes`);
    }
    const tmp = dest + '.tmp';
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, dest);
  }
  return dest;
}

async function loadDb() {
  const p = await resolveDbPath();
  const db = new DatabaseSync(p);
  db.exec('PRAGMA query_only = 1');
  return db;
}

export async function getDb() {
  if (_db && Date.now() - _loadedAt < MAX_AGE_MS) return _db;
  if (!_loading) {
    _loading = (async () => {
      try {
        const db = await loadDb();
        const old = _db;
        _db = db;
        _loadedAt = Date.now();
        if (old) {
          try { old.close(); } catch {}
        }
        return db;
      } catch (e) {
        if (_db) {
          // 刷新失败 (网络/源站临时故障) 时继续用上一次的快照, 别把整站打挂。
          _loadedAt = Date.now() - MAX_AGE_MS + RETRY_MS;
          console.error('[fund-radar] refresh db failed, keep previous:', e.message);
          return _db;
        }
        throw e;
      }
    })().finally(() => { _loading = null; });
  }
  return _loading;
}

export function ok(res, data, cacheSec = 300) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', `public, max-age=${cacheSec}, s-maxage=${cacheSec}`);
  res.end(JSON.stringify({ code: 0, data, message: 'ok' }));
}

export function fail(res, status, message) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(JSON.stringify({ code: status, data: null, message }));
}

// ITEM_SQL / buildQuery 均来自 _query.js (三端共用), 在文件头部 import

// 查询参数 -> WHERE/ORDER BY: 见 _query.js (三端共用)

export async function runQuery(q = {}) {
  const db = await getDb();
  const { where, args, orderBy } = buildQuery(q);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = db.prepare(`SELECT COUNT(*) AS n FROM funds f LEFT JOIN returns r ON r.code=f.code LEFT JOIN risk k ON k.code=f.code ${whereSql}`).get(...args).n;

  let items;
  if (q.all === '1') {
    if (total > 20000) throw new Error('result too large for all=1');
    items = db.prepare(`${ITEM_SQL} ${whereSql} ORDER BY ${orderBy}`).all(...args);
  } else {
    const pageSize = Math.min(Math.max(parseInt(q.page_size || '50', 10) || 50, 1), 1000);
    const page = Math.max(parseInt(q.page || '1', 10) || 1, 1);
    items = db.prepare(`${ITEM_SQL} ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...args, pageSize, (page - 1) * pageSize);
    return { items, total, page, page_size: pageSize };
  }
  return { items, total, page: 1, page_size: total };
}
