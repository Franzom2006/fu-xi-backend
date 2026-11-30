// 期末复习网站 - 云端后端 (Render 免费版)
// Node.js + Express + PostgreSQL
// 设计：公共库只读共享；个人数据按 user_key 隔离；个人 -> 公共的写入一律拒绝。
// 身份：v2 账号系统。注册用昵称 + 手机号 + 密码（bcrypt 哈希存库，绝不存明文）；
//       登录成功返回该账号的 user_key，之后所有个人接口照旧带 X-User-Key 头。
//       老用户（只有昵称 + user_key）无需迁移，照旧用 key 访问，也可绑定手机号 + 密码。
// 免费版限制（Render 官方文档）：Web 服务 15 分钟无流量休眠，唤醒约 1 分钟；
// 免费 PostgreSQL 创建后 30 天过期，过期后 14 天宽限期可升级，之后删库删数据。
// 所以必须定期用 GET /api/me/export 导出备份。
'use strict';

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

// ---------------- 公共库（只读，启动时从 data/ 载入） ----------------
function normalizeSubject(s) {
  const chapters = (s.chapters || []).map((c) => ({
    id: c.id,
    number: c.number,
    title: c.title,
    source: c.source || '',
    key_points: c.key_points || [],
    questions: (c.questions || []).map((q) => ({
      id: q.id,
      type: q.type || 'choice',
      stem: q.stem,
      options: q.options || [],
      answer: q.answer,
      explanation: q.explanation || '',
      source: q.source || '',
    })),
  }));
  return {
    id: s.id,
    name: s.name || s.title || s.id, // 注意：解剖学用的是 title 键
    exam_date: s.exam_date || null,
    textbook: s.textbook || s.source_note || '',
    chapters,
    chapter_count: chapters.length,
    question_count: chapters.reduce((n, c) => n + c.questions.length, 0),
    key_point_count: chapters.reduce((n, c) => n + c.key_points.length, 0),
  };
}

function loadLibrary() {
  const subjects = [];
  for (const f of ['ziliao-ku.json', 'gong-gong-ku.json']) {
    const p = path.join(__dirname, 'data', f);
    if (!fs.existsSync(p)) {
      console.warn('[library] missing file:', p);
      continue;
    }
    const d = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const s of d.subjects || []) subjects.push(normalizeSubject(s));
  }
  return subjects;
}

const LIBRARY = loadLibrary();
const LIB_BY_ID = Object.fromEntries(LIBRARY.map((s) => [s.id, s]));
console.log(
  `[library] ${LIBRARY.length} subjects, ` +
    `${LIBRARY.reduce((n, s) => n + s.question_count, 0)} questions, ` +
    `${LIBRARY.reduce((n, s) => n + s.key_point_count, 0)} key points`
);

// ---------------- 数据库 ----------------
function createPool() {
  // 本地测试用：USE_PG_MEM=1 时用内存数据库（不连真实 Postgres）
  if (!process.env.DATABASE_URL && process.env.USE_PG_MEM === '1') {
    const { newDb } = require('pg-mem');
    const db = newDb();
    const { Pool: MemPool } = db.adapters.createPg();
    return new MemPool();
  }
  if (!process.env.DATABASE_URL) return null;
  return new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }, // Render Postgres 需要 SSL
  });
}

const pool = createPool();

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  user_key TEXT PRIMARY KEY,
  nickname TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- v2 账号系统：已建库的表用 ALTER 补列（IF NOT EXISTS，重复启动不报错）
ALTER TABLE users ADD COLUMN IF NOT EXISTS login_name TEXT UNIQUE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
-- 恢复码：只存 SHA-256 哈希，明文只在生成那一次返回给用户本人
ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_code_hash TEXT;
-- 管理员用整数 id 寻址（不暴露 user_key）；序列在 initDb 里建（pg-mem 不支持
-- CREATE SEQUENCE IF NOT EXISTS），默认值 + 回填保证新老行都有 id
ALTER TABLE users ADD COLUMN IF NOT EXISTS id INTEGER;
ALTER TABLE users ALTER COLUMN id SET DEFAULT nextval('users_id_seq');
UPDATE users SET id = nextval('users_id_seq') WHERE id IS NULL;
CREATE INDEX IF NOT EXISTS idx_users_id ON users(id);
-- 通用键值表：存管理员密码哈希等单例配置
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 管理员会话：只存 token 的 SHA-256 哈希，7 天过期
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);
-- 学科分享码：code 随机生成、主键保证唯一；revoked_at 为空 = 有效
CREATE TABLE IF NOT EXISTS share_codes (
  code TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  owner_key TEXT NOT NULL REFERENCES users(user_key) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ
);
-- 分享领取记录：每人每码只领一次（UNIQUE 约束）；shared_subject_id 是领到的个人学科副本 id
CREATE TABLE IF NOT EXISTS shared_subjects (
  id SERIAL PRIMARY KEY,
  recipient_key TEXT NOT NULL REFERENCES users(user_key) ON DELETE CASCADE,
  code TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  shared_subject_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recipient_key, code)
);
CREATE INDEX IF NOT EXISTS idx_share_codes_owner ON share_codes(owner_key, subject_id);
CREATE INDEX IF NOT EXISTS idx_shared_subjects_code ON shared_subjects(code);
CREATE TABLE IF NOT EXISTS progress (
  user_key TEXT NOT NULL REFERENCES users(user_key) ON DELETE CASCADE,
  subject_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL,
  done BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_key, subject_id, chapter_id)
);
CREATE TABLE IF NOT EXISTS attempts (
  id SERIAL PRIMARY KEY,
  user_key TEXT NOT NULL REFERENCES users(user_key) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  selected INT,
  correct BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS wrong (
  user_key TEXT NOT NULL REFERENCES users(user_key) ON DELETE CASCADE,
  question_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_key, question_id)
);
CREATE TABLE IF NOT EXISTS materials (
  id SERIAL PRIMARY KEY,
  user_key TEXT NOT NULL REFERENCES users(user_key) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  content TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS settings (
  user_key TEXT PRIMARY KEY REFERENCES users(user_key) ON DELETE CASCADE,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_attempts_user ON attempts(user_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_materials_user ON materials(user_key, created_at DESC);
CREATE TABLE IF NOT EXISTS chaoxing_sessions (
  user_key TEXT PRIMARY KEY REFERENCES users(user_key) ON DELETE CASCADE,
  cookies JSONB NOT NULL DEFAULT '{}'::jsonb,
  qr_uuid TEXT,
  qr_enc TEXT,
  qr_created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

let dbReady = false;
async function initDb() {
  if (!pool) {
    console.warn('[db] DATABASE_URL not set; /api/me/* will return 503, library stays available');
    return;
  }
  // users.id 的序列：pg-mem 不支持 CREATE SEQUENCE IF NOT EXISTS，
  // 建一次、已存在就忽略（真实 Postgres 重启时走这里）。
  try {
    await pool.query('CREATE SEQUENCE users_id_seq');
  } catch (e) {
    if (!/already exists/i.test(e && e.message ? e.message : '')) throw e;
  }
  await pool.query(SCHEMA);
  dbReady = true;
  console.log('[db] schema ready');
}

function needDb(req, res, next) {
  if (!pool || !dbReady) {
    return res.status(503).json({
      error: 'database_not_configured',
      message: '后端数据库未配置，数据暂只保存在本机浏览器（localStorage），恢复后可再同步。',
    });
  }
  next();
}

async function requireUser(req, res, next) {
  const key = req.header('X-User-Key');
  if (!key) {
    return res.status(401).json({ error: 'missing_user_key', message: '缺少 X-User-Key 请求头，请先注册/取昵称。' });
  }
  try {
    const r = await pool.query('SELECT user_key, nickname, login_name, created_at FROM users WHERE user_key = $1', [key]);
    if (r.rows.length === 0) {
      return res.status(401).json({ error: 'unknown_user_key', message: '未知的用户 key，请重新注册。' });
    }
    req.userKey = key;
    req.nickname = r.rows[0].nickname;
    req.loginName = r.rows[0].login_name || null;
    next();
  } catch (e) {
    next(e);
  }
}

// ---------------- 工具 ----------------
function isValidId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 128;
}
function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

// ---------------- 根 / 健康检查 ----------------
app.get('/', (req, res) => {
  res.type('html').send(
    '<!doctype html><meta charset="utf-8"><title>期末复习后端</title>' +
      '<h1>期末复习网站 · 云端后端</h1>' +
      '<p>状态：运行中。数据库：' + (dbReady ? '已连接' : '未配置（个人数据暂只存浏览器）') + '</p>' +
      '<ul><li>健康检查：<a href="/health">/health</a></li>' +
      '<li>公共库（只读）：<a href="/api/library">/api/library</a></li>' +
      '<li>备份导出：登录后 GET /api/me/export</li></ul>' +
      '<p>免费版限制：Web 服务 15 分钟无流量会休眠（唤醒约 1 分钟）；免费数据库创建后 30 天过期，过期后 14 天内可升级，之后删除数据。请定期导出备份。</p>'
  );
});

app.get('/health', (req, res) => {
  res.json({ ok: true, db: dbReady ? 'connected' : 'not_configured', time: new Date().toISOString() });
});

// ---------------- 公共库（只读） ----------------
app.get('/api/library', (req, res) => {
  res.json({
    subjects: LIBRARY.map((s) => ({
      id: s.id,
      name: s.name,
      exam_date: s.exam_date,
      textbook: s.textbook,
      chapter_count: s.chapter_count,
      question_count: s.question_count,
      key_point_count: s.key_point_count,
    })),
  });
});


// ---------------- 学科分享码 ----------------
// 分享码：8 位字符（去掉易混的 0/O/1/I/l），随机生成、难猜；码本身不含任何信息，
// 只在服务端映射到学科 + 分享者。主键保证唯一，冲突时重抽。
const SHARE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function genShareCode() {
  const buf = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) code += SHARE_ALPHABET[buf[i] % SHARE_ALPHABET.length];
  return code;
}
async function genUniqueShareCode() {
  for (let i = 0; i < 10; i++) {
    const code = genShareCode();
    const r = await pool.query('SELECT code FROM share_codes WHERE code=$1', [code]);
    if (!r.rows.length) return code;
  }
  throw new Error('share_code_collision');
}
// 把资料库整科复制成领取者的个人学科：新 id/新章节 id/新题目 id（避免与原学科
// 的 id 撞车），内容（章节、知识点、题）原样复制。领走的是副本，分享者原内容不动。
function copySubjectForShare(subject) {
  const stamp = Date.now().toString(36);
  const sid = 'shared-' + subject.id + '-' + stamp + Math.floor(Math.random() * 1000);
  const chapters = (subject.chapters || []).map((ch, i) => ({
    id: sid + '-ch' + (i + 1),
    number: ch.number != null ? ch.number : i + 1,
    title: ch.title,
    source: ch.source || '',
    key_points: JSON.parse(JSON.stringify(ch.key_points || [])),
    questions: (ch.questions || []).map((q, j) => ({
      id: sid + '-q' + (i + 1) + '-' + (j + 1),
      type: q.type || 'choice',
      stem: q.stem,
      options: q.options || [],
      answer: q.answer,
      explanation: q.explanation || '',
      source: q.source || '',
    })),
  }));
  return {
    id: sid,
    name: subject.name,
    exam_date: subject.exam_date || null,
    textbook: subject.textbook || '',
    source: 'shared',
    shared_from: subject.id,
    chapters,
  };
}

// 生成分享码：每科每人默认一个有效的码（重复调用返回同一个）；force_new=true 时
// 作废旧码、发一个新码（= 作废重发）。
app.post(
  '/api/library/:subjectId/share',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const subject = LIB_BY_ID[req.params.subjectId];
    if (!subject) return res.status(404).json({ error: 'subject_not_found', message: '没有这个学科。' });
    const forceNew = req.body && req.body.force_new === true;
    const existing = await pool.query(
      'SELECT code, created_at FROM share_codes WHERE owner_key=$1 AND subject_id=$2 AND revoked_at IS NULL ORDER BY created_at DESC LIMIT 1',
      [req.userKey, subject.id]
    );
    if (existing.rows.length && !forceNew) {
      return res.json({
        code: existing.rows[0].code,
        subject_id: subject.id,
        subject_name: subject.name,
        existed: true,
        created_at: existing.rows[0].created_at,
      });
    }
    if (existing.rows.length && forceNew) {
      await pool.query('UPDATE share_codes SET revoked_at=now() WHERE owner_key=$1 AND subject_id=$2 AND revoked_at IS NULL', [
        req.userKey,
        subject.id,
      ]);
    }
    const code = await genUniqueShareCode();
    await pool.query('INSERT INTO share_codes(code, subject_id, owner_key) VALUES($1,$2,$3)', [code, subject.id, req.userKey]);
    res.status(201).json({ code, subject_id: subject.id, subject_name: subject.name, existed: false });
  })
);

// 我发过的分享码（含已作废的、被领次数）
app.get(
  '/api/library/shares',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT sc.code, sc.subject_id, sc.created_at, sc.revoked_at,
              count(ss.id)::int AS redeemed_count
       FROM share_codes sc
       LEFT JOIN shared_subjects ss ON ss.code = sc.code
       WHERE sc.owner_key=$1
       GROUP BY sc.code, sc.subject_id, sc.created_at, sc.revoked_at
       ORDER BY sc.created_at DESC`,
      [req.userKey]
    );
    res.json({
      shares: r.rows.map((row) => ({
        code: row.code,
        subject_id: row.subject_id,
        subject_name: (LIB_BY_ID[row.subject_id] || {}).name || row.subject_id,
        created_at: row.created_at,
        revoked_at: row.revoked_at,
        status: row.revoked_at ? 'revoked' : 'active',
        redeemed_count: row.redeemed_count,
      })),
    });
  })
);

// 作废分享码（只能作废自己发的）
app.post(
  '/api/library/shares/:code/revoke',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const code = String(req.params.code || '')
      .trim()
      .toUpperCase();
    const r = await pool.query('SELECT code, owner_key, revoked_at FROM share_codes WHERE code=$1', [code]);
    if (!r.rows.length) return res.status(404).json({ error: 'code_not_found', message: '分享码不存在。' });
    if (r.rows[0].owner_key !== req.userKey) {
      return res.status(403).json({ error: 'not_owner', message: '只能作废自己发的分享码。' });
    }
    if (r.rows[0].revoked_at) return res.json({ ok: true, already: true, message: '这个码已经作废了。' });
    await pool.query('UPDATE share_codes SET revoked_at=now() WHERE code=$1', [code]);
    res.json({ ok: true });
  })
);

// 领取分享码：把整科复制一份进领取者的个人资料库（settings.customSubjects，
// 与联网搜集入库同一位置；只读复制，分享者原内容不受影响，也写不进公共库）。
// 每人每码只领一次，重复领取幂等返回、不重复复制。
app.post(
  '/api/share/redeem',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const code = String((req.body && req.body.code) || '')
      .trim()
      .toUpperCase();
    if (!code) return res.status(400).json({ error: 'bad_code', message: '请填写分享码。' });
    const r = await pool.query('SELECT code, subject_id, owner_key, revoked_at FROM share_codes WHERE code=$1', [code]);
    if (!r.rows.length) return res.status(404).json({ error: 'invalid_code', message: '分享码不存在，请核对后重试。' });
    const row = r.rows[0];
    if (row.revoked_at) {
      return res.status(410).json({ error: 'code_revoked', message: '这个分享码已被分享者作废，请找对方要一个新的。' });
    }
    const subject = LIB_BY_ID[row.subject_id];
    if (!subject) return res.status(404).json({ error: 'subject_not_found', message: '分享码对应的学科已经不在库里了。' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const done = await client.query('SELECT shared_subject_id FROM shared_subjects WHERE recipient_key=$1 AND code=$2', [
        req.userKey,
        code,
      ]);
      if (done.rows.length) {
        await client.query('ROLLBACK');
        const settings0 = await getUserSettings(req.userKey);
        const mine0 = (settings0.customSubjects || []).find((s) => s && s.id === done.rows[0].shared_subject_id);
        return res.json({ ok: true, already: true, subject: mine0 || null, code, message: '你已经领过这个学科了。' });
      }
      const copy = copySubjectForShare(subject);
      const srow = await client.query('SELECT data FROM settings WHERE user_key=$1', [req.userKey]);
      const settings = srow.rows.length ? srow.rows[0].data || {} : {};
      const customs = Array.isArray(settings.customSubjects) ? settings.customSubjects : [];
      customs.push(copy);
      const next = Object.assign({}, settings, { customSubjects: customs });
      await client.query(
        `INSERT INTO settings(user_key, data, updated_at) VALUES($1,$2,now())
         ON CONFLICT (user_key) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`,
        [req.userKey, JSON.stringify(next)]
      );
      await client.query('INSERT INTO shared_subjects(recipient_key, code, subject_id, shared_subject_id) VALUES($1,$2,$3,$4)', [
        req.userKey,
        code,
        subject.id,
        copy.id,
      ]);
      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        already: false,
        code,
        subject: copy,
        key_points: copy.chapters.reduce((n, c) => n + c.key_points.length, 0),
        questions: copy.chapters.reduce((n, c) => n + c.questions.length, 0),
        message: '已把《' + subject.name + '》领进你的个人资料库。',
      });
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {}
      throw e;
    } finally {
      client.release();
    }
  })
);

app.get('/api/library/:subjectId', (req, res) => {
  const s = LIB_BY_ID[req.params.subjectId];
  if (!s) return res.status(404).json({ error: 'subject_not_found' });
  res.json(s);
});

// 公共库一律拒绝写入（个人 -> 公共也不行，防止污染）
app.all(['/api/library', '/api/library/*', '/api/public', '/api/public/*'], (req, res) => {
  if (req.method === 'GET') return res.status(404).json({ error: 'not_found' });
  res.status(403).json({
    error: 'read_only',
    message: '公共库只读，个人数据不能写入公共库（防止污染）。个人资料请用 /api/me/materials。',
  });
});

// ---------------- 注册（取昵称，发 user_key） ----------------
app.post(
  '/api/users',
  needDb,
  asyncHandler(async (req, res) => {
    const nickname = typeof req.body.nickname === 'string' ? req.body.nickname.trim() : '';
    if (!nickname || nickname.length > 50) {
      return res.status(400).json({ error: 'bad_nickname', message: '昵称不能为空，最多 50 字。' });
    }
    const userKey = crypto.randomUUID();
    await pool.query('INSERT INTO users(user_key, nickname) VALUES($1, $2)', [userKey, nickname]);
    res.status(201).json({ user_key: userKey, nickname });
  })
);

// ---------------- 账号系统（v2）：手机号 + 密码，一人一账号 ----------------
// 登录名用手机号（11 位大陆手机号）。密码只存 bcrypt 哈希（bcryptjs，cost 10），
// 绝不存明文、不记日志。会话凭证复用现有 user_key：登录成功返回该账号的 user_key，
// 之后所有个人接口照旧带 X-User-Key。老用户（只有昵称 + user_key）无需迁移，
// 照旧用 key 访问；也可调 POST /api/auth/bind 给现有账号绑定手机号 + 密码。
const PHONE_RE = /^1[3-9]\d{9}$/;
const BCRYPT_COST = 10;
const LOGIN_MAX_FAILS = 5; // 同一手机号连续输错 5 次
const LOGIN_LOCK_MS = 15 * 60 * 1000; // 锁 15 分钟
const loginFails = new Map(); // phone -> { count, firstAt, lockedUntil }
function loginLocked(phone) {
  const e = loginFails.get(phone);
  return !!(e && e.lockedUntil && Date.now() < e.lockedUntil);
}
function recordLoginFail(phone) {
  const now = Date.now();
  const e = loginFails.get(phone) || { count: 0, firstAt: now, lockedUntil: 0 };
  if (now - e.firstAt > LOGIN_LOCK_MS) {
    e.count = 0;
    e.firstAt = now;
    e.lockedUntil = 0;
  }
  e.count += 1;
  if (e.count >= LOGIN_MAX_FAILS) e.lockedUntil = now + LOGIN_LOCK_MS;
  loginFails.set(phone, e);
  return e;
}
function clearLoginFails(phone) {
  loginFails.delete(phone);
}
// 账号不存在时也用一个固定假哈希做 compare，避免用时差泄露“手机号是否注册过”
const DUMMY_HASH = bcrypt.hashSync('fu-xi-dummy-password-never-used', BCRYPT_COST);
function validPhonePassword(body) {
  const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!PHONE_RE.test(phone)) return { error: 'bad_phone', message: '手机号格式不对（11 位大陆手机号）。' };
  if (password.length < 6 || password.length > 64) return { error: 'bad_password', message: '密码至少 6 位，最多 64 位。' };
  return { phone, password };
}

// ---------------- 恢复码：16 位，分 4 组显示；只存 SHA-256 哈希 ----------------
// 字母表去掉易混字符（0/O/1/I/l）。明文只在生成那一次返回，服务端绝不存明文。
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function genRecoveryCode() {
  const bytes = crypto.randomBytes(16);
  let raw = '';
  for (let i = 0; i < 16; i++) raw += RECOVERY_ALPHABET[bytes[i] % 32];
  return raw;
}
function formatRecoveryCode(raw) {
  return String(raw).match(/.{1,4}/g).join('-');
}
function normRecoveryCode(input) {
  return String(input || '').toUpperCase().replace(/[\s-]/g, '');
}
function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
  } catch {
    return false;
  }
}
// 通用失败计数（找回、管理认领、管理员登录共用；登录沿用已有的 loginFails）
function newFailState() {
  return { count: 0, firstAt: Date.now(), lockedUntil: 0 };
}
function isFailLocked(st) {
  return !!(st && st.lockedUntil && Date.now() < st.lockedUntil);
}
function recordFailState(st) {
  const now = Date.now();
  if (now - st.firstAt > LOGIN_LOCK_MS) {
    st.count = 0;
    st.firstAt = now;
    st.lockedUntil = 0;
  }
  st.count += 1;
  if (st.count >= LOGIN_MAX_FAILS) st.lockedUntil = now + LOGIN_LOCK_MS;
  return st;
}
const recoverFails = new Map(); // phone -> fail state（找回恢复码连续错 5 次锁 15 分钟）

// ---------------- 管理员：认领码 + token ----------------
// 认领码是 24 位（同样去掉易混字符），这里只存它的 SHA-256 哈希；
// 明文只在首次交付时由人工转交，绝不写进仓库或日志。测试时可用环境变量
// ADMIN_SETUP_CODE 覆盖（仅本地测试用，生产环境不设该变量）。
const ADMIN_SETUP_HASH = process.env.ADMIN_SETUP_CODE
  ? sha256hex(normRecoveryCode(process.env.ADMIN_SETUP_CODE))
  : 'f4d3fe84d3642754857e2bef5443a0f41ff99f98e504871fda6c3a80d2d2c6bf';
const ADMIN_TOKEN_DAYS = 7;
const adminSetupState = newFailState(); // 认领连续错 5 次锁 15 分钟（全局）
const adminLoginState = newFailState(); // 管理员登录连续错 5 次锁 15 分钟（全局）
function hashAdminToken(token) {
  return sha256hex('admin-token:' + token);
}
async function createAdminSession() {
  const token = crypto.randomUUID();
  const expires = new Date(Date.now() + ADMIN_TOKEN_DAYS * 24 * 3600 * 1000);
  await pool.query('INSERT INTO admin_sessions(token_hash, expires_at) VALUES($1,$2)', [
    hashAdminToken(token),
    expires.toISOString(),
  ]);
  return token;
}
async function getMeta(key) {
  const r = await pool.query('SELECT value FROM meta WHERE key=$1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}
async function setMeta(key, value) {
  const r = await pool.query('SELECT key FROM meta WHERE key=$1', [key]);
  if (r.rows.length) await pool.query('UPDATE meta SET value=$1 WHERE key=$2', [value, key]);
  else await pool.query('INSERT INTO meta(key, value) VALUES($1,$2)', [key, value]);
}
async function requireAdmin(req, res, next) {
  const token = req.header('X-Admin-Key') || '';
  if (!token) {
    return res.status(401).json({ error: 'admin_auth_required', message: '需要管理员登录。' });
  }
  try {
    const r = await pool.query(
      'SELECT token_hash FROM admin_sessions WHERE token_hash=$1 AND expires_at > now()',
      [hashAdminToken(token)]
    );
    if (!r.rows.length) {
      return res.status(401).json({ error: 'admin_auth_required', message: '管理员登录已失效，请重新登录。' });
    }
    next();
  } catch (e) {
    next(e);
  }
}
// 管理员按整数 id 找用户（绝不拿 user_key 当地址暴露出去）
async function findUserByAdminId(id) {
  const n = Number.parseInt(id, 10);
  if (!Number.isInteger(n)) return null;
  const r = await pool.query('SELECT user_key, nickname, login_name FROM users WHERE id=$1', [n]);
  return r.rows[0] || null;
}
// 登录锁状态（内存 loginFails 里的，管理员列表要展示）
function lockStateForPhone(phone) {
  if (!phone) return { locked_until: null, failed_attempts: 0 };
  const e = loginFails.get(phone);
  if (!e) return { locked_until: null, failed_attempts: 0 };
  if (Date.now() - e.firstAt > LOGIN_LOCK_MS) return { locked_until: null, failed_attempts: 0 };
  return {
    locked_until: e.lockedUntil && Date.now() < e.lockedUntil ? new Date(e.lockedUntil).toISOString() : null,
    failed_attempts: e.count,
  };
}

// 注册账号：昵称 + 手机号 + 密码
app.post(
  '/api/auth/register',
  needDb,
  asyncHandler(async (req, res) => {
    const nickname = typeof req.body.nickname === 'string' ? req.body.nickname.trim() : '';
    if (!nickname || nickname.length > 50) {
      return res.status(400).json({ error: 'bad_nickname', message: '昵称不能为空，最多 50 字。' });
    }
    const v = validPhonePassword(req.body || {});
    if (v.error) return res.status(400).json({ error: v.error, message: v.message });
    const dup = await pool.query('SELECT user_key FROM users WHERE login_name=$1', [v.phone]);
    if (dup.rows.length) {
      return res.status(409).json({ error: 'phone_taken', message: '这个手机号已经注册过账号，请直接登录。' });
    }
    const hash = await bcrypt.hash(v.password, BCRYPT_COST);
    const userKey = crypto.randomUUID();
    const recCode = genRecoveryCode();
    await pool.query(
      'INSERT INTO users(user_key, nickname, login_name, password_hash, recovery_code_hash) VALUES($1,$2,$3,$4,$5)',
      [userKey, nickname, v.phone, hash, sha256hex(recCode)]
    );
    // 恢复码明文只在这一次返回，页面要当场展示、让用户保存好
    res.status(201).json({ user_key: userKey, nickname, login_name: v.phone, recovery_code: formatRecoveryCode(recCode) });
  })
);

// 登录：手机号 + 密码，成功返回该账号的 user_key（之后照旧带 X-User-Key）
app.post(
  '/api/auth/login',
  needDb,
  asyncHandler(async (req, res) => {
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!PHONE_RE.test(phone) || !password) {
      return res.status(401).json({ error: 'invalid_credentials', message: '手机号或密码不对。' });
    }
    if (loginLocked(phone)) {
      return res.status(429).json({ error: 'too_many_attempts', message: '密码连续错太多次，请 15 分钟后再试。' });
    }
    const r = await pool.query('SELECT user_key, nickname, password_hash FROM users WHERE login_name=$1', [phone]);
    const row = r.rows[0];
    const ok = await bcrypt.compare(password, (row && row.password_hash) || DUMMY_HASH);
    if (!ok || !row) {
      recordLoginFail(phone);
      if (loginLocked(phone)) {
        return res.status(429).json({ error: 'too_many_attempts', message: '密码连续错太多次，请 15 分钟后再试。' });
      }
      return res.status(401).json({ error: 'invalid_credentials', message: '手机号或密码不对。' });
    }
    clearLoginFails(phone);
    res.json({ user_key: row.user_key, nickname: row.nickname, login_name: phone });
  })
);

// 给老账号绑定手机号 + 密码（老用户自愿绑定，不强制；绑过一次就不能再绑）
app.post(
  '/api/auth/bind',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const me = await pool.query('SELECT login_name, recovery_code_hash FROM users WHERE user_key=$1', [req.userKey]);
    if (me.rows.length && me.rows[0].login_name) {
      return res.status(400).json({ error: 'already_bound', message: '这个账号已经绑定过手机号。' });
    }
    const v = validPhonePassword(req.body || {});
    if (v.error) return res.status(400).json({ error: v.error, message: v.message });
    const dup = await pool.query('SELECT user_key FROM users WHERE login_name=$1', [v.phone]);
    if (dup.rows.length) {
      return res.status(409).json({ error: 'phone_taken', message: '这个手机号已经被别的账号绑定了。' });
    }
    const hash = await bcrypt.hash(v.password, BCRYPT_COST);
    await pool.query('UPDATE users SET login_name=$1, password_hash=$2 WHERE user_key=$3', [v.phone, hash, req.userKey]);
    // 老账号之前没有恢复码的，绑定时补发一个（明文只给这一次）
    let recovery_code;
    if (!me.rows[0].recovery_code_hash) {
      const rc = genRecoveryCode();
      await pool.query('UPDATE users SET recovery_code_hash=$1 WHERE user_key=$2', [sha256hex(rc), req.userKey]);
      recovery_code = formatRecoveryCode(rc);
    }
    res.json({ ok: true, login_name: v.phone, ...(recovery_code ? { recovery_code } : {}) });
  })
);


// 找回密码：手机号 + 恢复码 + 新密码。没有短信服务商，恢复码是唯一自助找回路。
// 错码不透露手机号是否注册过；连续错 5 次锁 15 分钟；成功后旧恢复码作废并换发新码。
app.post(
  '/api/auth/recover',
  needDb,
  asyncHandler(async (req, res) => {
    const phone = typeof req.body.phone === 'string' ? req.body.phone.trim() : '';
    const code = normRecoveryCode(req.body && req.body.recovery_code);
    const newPassword = typeof req.body.new_password === 'string' ? req.body.new_password : '';
    if (!PHONE_RE.test(phone) || !/^[A-HJ-NP-Z2-9]{16}$/.test(code)) {
      return res.status(401).json({ error: 'invalid_recovery', message: '手机号或恢复码不对。' });
    }
    if (newPassword.length < 6 || newPassword.length > 64) {
      return res.status(400).json({ error: 'bad_password', message: '新密码至少 6 位，最多 64 位。' });
    }
    const st = recoverFails.get(phone) || newFailState();
    if (isFailLocked(st)) {
      return res.status(429).json({ error: 'too_many_attempts', message: '恢复码连续错太多次，请 15 分钟后再试。' });
    }
    const r = await pool.query('SELECT user_key, nickname, recovery_code_hash FROM users WHERE login_name=$1', [phone]);
    const row = r.rows[0];
    const ok =
      !!row &&
      !!row.recovery_code_hash &&
      timingSafeEqualHex(sha256hex(code), row.recovery_code_hash);
    if (!ok) {
      recordFailState(st);
      recoverFails.set(phone, st);
      if (isFailLocked(st)) {
        return res.status(429).json({ error: 'too_many_attempts', message: '恢复码连续错太多次，请 15 分钟后再试。' });
      }
      return res.status(401).json({ error: 'invalid_recovery', message: '手机号或恢复码不对。' });
    }
    recoverFails.delete(phone);
    clearLoginFails(phone);
    const hash = await bcrypt.hash(newPassword, BCRYPT_COST);
    const newCode = genRecoveryCode();
    await pool.query('UPDATE users SET password_hash=$1, recovery_code_hash=$2 WHERE user_key=$3', [
      hash,
      sha256hex(newCode),
      row.user_key,
    ]);
    res.json({
      ok: true,
      user_key: row.user_key,
      nickname: row.nickname,
      recovery_code: formatRecoveryCode(newCode),
    });
  })
);

// 登录态下重新生成恢复码（旧码立即作废；明文只给这一次）
app.post(
  '/api/auth/recovery-code',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const code = genRecoveryCode();
    await pool.query('UPDATE users SET recovery_code_hash=$1 WHERE user_key=$2', [sha256hex(code), req.userKey]);
    res.json({ ok: true, recovery_code: formatRecoveryCode(code) });
  })
);

// 登录态下改密码（需当前密码）
app.post(
  '/api/auth/change-password',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const cur = typeof req.body.current_password === 'string' ? req.body.current_password : '';
    const next = typeof req.body.new_password === 'string' ? req.body.new_password : '';
    if (next.length < 6 || next.length > 64) {
      return res.status(400).json({ error: 'bad_password', message: '新密码至少 6 位，最多 64 位。' });
    }
    const r = await pool.query('SELECT password_hash, login_name FROM users WHERE user_key=$1', [req.userKey]);
    const row = r.rows[0];
    if (!row || !row.password_hash) {
      return res.status(400).json({ error: 'no_password', message: '这个账号没有设置登录密码，请先绑定手机号。' });
    }
    const ok = await bcrypt.compare(cur, row.password_hash);
    if (!ok) {
      return res.status(401).json({ error: 'invalid_credentials', message: '当前密码不对。' });
    }
    const hash = await bcrypt.hash(next, BCRYPT_COST);
    await pool.query('UPDATE users SET password_hash=$1 WHERE user_key=$2', [hash, req.userKey]);
    if (row.login_name) {
      clearLoginFails(row.login_name);
      recoverFails.delete(row.login_name);
    }
    res.json({ ok: true });
  })
);

// ---------------- 管理员：认领一次，之后凭 token 管理账号 ----------------
// 认领码只认哈希；管理员密码 bcrypt 存 meta 表；token 随机 UUID 只存哈希，7 天过期。
app.get(
  '/api/admin/status',
  needDb,
  asyncHandler(async (req, res) => {
    const hash = await getMeta('admin_password_hash');
    res.json({ setup: !!hash });
  })
);

app.post(
  '/api/admin/setup',
  needDb,
  asyncHandler(async (req, res) => {
    const existing = await getMeta('admin_password_hash');
    if (existing) {
      return res.status(403).json({ error: 'admin_exists', message: '管理员已经设置过，不能重复认领。' });
    }
    if (isFailLocked(adminSetupState)) {
      return res.status(429).json({ error: 'too_many_attempts', message: '认领码连续错太多次，请 15 分钟后再试。' });
    }
    const code = normRecoveryCode(req.body && req.body.code);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const okCode =
      /^[A-HJ-NP-Z2-9]{24}$/.test(code) && timingSafeEqualHex(sha256hex(code), ADMIN_SETUP_HASH);
    if (!okCode) {
      recordFailState(adminSetupState);
      if (isFailLocked(adminSetupState)) {
        return res.status(429).json({ error: 'too_many_attempts', message: '认领码连续错太多次，请 15 分钟后再试。' });
      }
      return res.status(401).json({ error: 'invalid_setup_code', message: '认领码不对。' });
    }
    if (password.length < 8 || password.length > 64) {
      return res.status(400).json({ error: 'bad_password', message: '管理员密码至少 8 位，最多 64 位。' });
    }
    // 再查一次防并发重复认领
    if (await getMeta('admin_password_hash')) {
      return res.status(403).json({ error: 'admin_exists', message: '管理员已经设置过，不能重复认领。' });
    }
    adminSetupState.count = 0;
    adminSetupState.lockedUntil = 0;
    const hash = await bcrypt.hash(password, BCRYPT_COST);
    await setMeta('admin_password_hash', hash);
    const token = await createAdminSession();
    res.status(201).json({ ok: true, admin_token: token });
  })
);

app.post(
  '/api/admin/login',
  needDb,
  asyncHandler(async (req, res) => {
    const hash = await getMeta('admin_password_hash');
    if (!hash) {
      return res.status(403).json({ error: 'admin_not_setup', message: '管理员还没认领，请先用认领码设置管理员密码。' });
    }
    if (isFailLocked(adminLoginState)) {
      return res.status(429).json({ error: 'too_many_attempts', message: '管理员密码连续错太多次，请 15 分钟后再试。' });
    }
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const ok = await bcrypt.compare(password, hash);
    if (!ok) {
      recordFailState(adminLoginState);
      if (isFailLocked(adminLoginState)) {
        return res.status(429).json({ error: 'too_many_attempts', message: '管理员密码连续错太多次，请 15 分钟后再试。' });
      }
      return res.status(401).json({ error: 'invalid_credentials', message: '管理员密码不对。' });
    }
    adminLoginState.count = 0;
    adminLoginState.lockedUntil = 0;
    const token = await createAdminSession();
    res.json({ ok: true, admin_token: token });
  })
);

app.post(
  '/api/admin/logout',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const token = req.header('X-Admin-Key') || '';
    await pool.query('DELETE FROM admin_sessions WHERE token_hash=$1', [hashAdminToken(token)]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/admin/stats',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const [u, m] = await Promise.all([
      pool.query('SELECT count(*)::int AS n FROM users'),
      pool.query('SELECT count(*)::int AS n FROM materials'),
    ]);
    let locked = 0;
    const now = Date.now();
    for (const e of loginFails.values()) {
      if (e.lockedUntil && now < e.lockedUntil) locked += 1;
    }
    res.json({ users: u.rows[0].n, locked_users: locked, materials: m.rows[0].n });
  })
);

// 用户列表：分页；绝不返回密码哈希、恢复码哈希、完整 user_key
app.get(
  '/api/admin/users',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(Number.parseInt(req.query.limit, 10) || 50, 1), 200);
    const offset = Math.max(Number.parseInt(req.query.offset, 10) || 0, 0);
    const total = await pool.query('SELECT count(*)::int AS n FROM users');
    // 计数分开查再合并：SELECT 列表里的相关子查询在 pg-mem 里解析不了外层别名。
    // user_key 只在服务端内存里做合并键，返回的每行只挑白名单字段，绝不带出去。
    const [rows, mCounts, pCounts, wCounts, sCounts] = await Promise.all([
      pool.query(
        `SELECT id, user_key, nickname, login_name, created_at,
          (recovery_code_hash IS NOT NULL) AS has_recovery_code
        FROM users ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
        [limit, offset]
      ),
      pool.query('SELECT user_key, count(*)::int AS n FROM materials GROUP BY user_key'),
      pool.query('SELECT user_key, count(*)::int AS n FROM progress GROUP BY user_key'),
      pool.query('SELECT user_key, count(*)::int AS n FROM wrong GROUP BY user_key'),
      pool.query('SELECT owner_key AS user_key, count(*)::int AS n FROM share_codes WHERE revoked_at IS NULL GROUP BY owner_key'),
    ]);
    const countOf = (rows2, key) => {
      const m = new Map(rows2.map((r2) => [r2.user_key, r2.n]));
      return m.get(key) || 0;
    };
    const users = rows.rows.map((row) => {
      const lock = lockStateForPhone(row.login_name);
      return {
        id: row.id,
        nickname: row.nickname,
        login_name: row.login_name || null,
        created_at: row.created_at,
        locked_until: lock.locked_until,
        failed_attempts: lock.failed_attempts,
        has_recovery_code: !!row.has_recovery_code,
        counts: {
          materials: countOf(mCounts.rows, row.user_key),
          progress: countOf(pCounts.rows, row.user_key),
          wrong: countOf(wCounts.rows, row.user_key),
          shares: countOf(sCounts.rows, row.user_key),
        },
      };
    });
    res.json({ users, total: total.rows[0].n, limit, offset });
  })
);

app.post(
  '/api/admin/users/:id/unlock',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await findUserByAdminId(req.params.id);
    if (!user) return res.status(404).json({ error: 'user_not_found', message: '没有这个账号。' });
    if (user.login_name) {
      clearLoginFails(user.login_name);
      recoverFails.delete(user.login_name);
    }
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/users/:id/reset-password',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await findUserByAdminId(req.params.id);
    if (!user) return res.status(404).json({ error: 'user_not_found', message: '没有这个账号。' });
    if (!user.login_name) {
      return res.status(400).json({ error: 'no_phone', message: '这个账号没绑定手机号，没有登录密码可重设。' });
    }
    const next = typeof req.body.new_password === 'string' ? req.body.new_password : '';
    if (next.length < 6 || next.length > 64) {
      return res.status(400).json({ error: 'bad_password', message: '新密码至少 6 位，最多 64 位。' });
    }
    const hash = await bcrypt.hash(next, BCRYPT_COST);
    await pool.query('UPDATE users SET password_hash=$1 WHERE user_key=$2', [hash, user.user_key]);
    clearLoginFails(user.login_name);
    recoverFails.delete(user.login_name);
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/users/:id/recovery-code',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await findUserByAdminId(req.params.id);
    if (!user) return res.status(404).json({ error: 'user_not_found', message: '没有这个账号。' });
    const code = genRecoveryCode();
    await pool.query('UPDATE users SET recovery_code_hash=$1 WHERE user_key=$2', [sha256hex(code), user.user_key]);
    res.json({ ok: true, recovery_code: formatRecoveryCode(code) });
  })
);

app.delete(
  '/api/admin/users/:id',
  needDb,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const user = await findUserByAdminId(req.params.id);
    if (!user) return res.status(404).json({ error: 'user_not_found', message: '没有这个账号。' });
    const key = user.user_key;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM progress WHERE user_key=$1', [key]);
      await client.query('DELETE FROM attempts WHERE user_key=$1', [key]);
      await client.query('DELETE FROM wrong WHERE user_key=$1', [key]);
      await client.query('DELETE FROM materials WHERE user_key=$1', [key]);
      await client.query('DELETE FROM settings WHERE user_key=$1', [key]);
      await client.query('DELETE FROM share_codes WHERE owner_key=$1', [key]);
      await client.query('DELETE FROM shared_subjects WHERE recipient_key=$1', [key]);
      await client.query('DELETE FROM chaoxing_sessions WHERE user_key=$1', [key]);
      await client.query('DELETE FROM users WHERE user_key=$1', [key]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    if (user.login_name) {
      clearLoginFails(user.login_name);
      recoverFails.delete(user.login_name);
    }
    res.json({ ok: true });
  })
);


// ---------------- 个人数据（需 X-User-Key） ----------------
app.use('/api/me', needDb, requireUser);

app.get(
  '/api/me',
  asyncHandler(async (req, res) => {
    const [p, a, w, m] = await Promise.all([
      pool.query('SELECT count(*)::int AS n FROM progress WHERE user_key=$1', [req.userKey]),
      pool.query('SELECT count(*)::int AS n FROM attempts WHERE user_key=$1', [req.userKey]),
      pool.query('SELECT count(*)::int AS n FROM wrong WHERE user_key=$1', [req.userKey]),
      pool.query('SELECT count(*)::int AS n FROM materials WHERE user_key=$1', [req.userKey]),
    ]);
    res.json({
      user_key: req.userKey,
      nickname: req.nickname,
      login_name: req.loginName || null,
      counts: { progress: p.rows[0].n, attempts: a.rows[0].n, wrong: w.rows[0].n, materials: m.rows[0].n },
    });
  })
);

// 复习计划打钩 / 进度
app.get(
  '/api/me/progress',
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      'SELECT subject_id, chapter_id, done, updated_at FROM progress WHERE user_key=$1 ORDER BY updated_at DESC',
      [req.userKey]
    );
    res.json({ progress: r.rows });
  })
);

app.put(
  '/api/me/progress',
  asyncHandler(async (req, res) => {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (items.length > 200) return res.status(400).json({ error: 'too_many', message: '一次最多 200 条。' });
    for (const it of items) {
      if (!isValidId(it.subject_id) || !isValidId(it.chapter_id) || typeof it.done !== 'boolean') {
        return res.status(400).json({ error: 'bad_item', message: 'progress 条目格式不对：{subject_id, chapter_id, done:boolean}。' });
      }
    }
    for (const it of items) {
      await pool.query(
        `INSERT INTO progress(user_key, subject_id, chapter_id, done, updated_at)
         VALUES($1,$2,$3,$4,now())
         ON CONFLICT (user_key, subject_id, chapter_id)
         DO UPDATE SET done=EXCLUDED.done, updated_at=now()`,
        [req.userKey, it.subject_id, it.chapter_id, it.done]
      );
    }
    res.json({ ok: true, updated: items.length });
  })
);

// 刷题记录
app.post(
  '/api/me/attempts',
  asyncHandler(async (req, res) => {
    const { question_id, subject_id, selected, correct } = req.body;
    if (!isValidId(question_id) || !isValidId(subject_id) || typeof correct !== 'boolean') {
      return res.status(400).json({ error: 'bad_attempt', message: '需要 question_id、subject_id、correct。' });
    }
    const r = await pool.query(
      'INSERT INTO attempts(user_key, question_id, subject_id, selected, correct) VALUES($1,$2,$3,$4,$5) RETURNING id',
      [req.userKey, question_id, subject_id, typeof selected === 'number' ? selected : null, correct]
    );
    // 答错自动进错题本
    if (!correct) {
      await pool.query(
        'INSERT INTO wrong(user_key, question_id, subject_id) VALUES($1,$2,$3) ON CONFLICT (user_key, question_id) DO NOTHING',
        [req.userKey, question_id, subject_id]
      );
    }
    res.status(201).json({ ok: true, id: r.rows[0].id });
  })
);

app.get(
  '/api/me/attempts',
  asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const r = await pool.query(
      'SELECT id, question_id, subject_id, selected, correct, created_at FROM attempts WHERE user_key=$1 ORDER BY created_at DESC LIMIT $2',
      [req.userKey, limit]
    );
    res.json({ attempts: r.rows });
  })
);

// 错题本
app.get(
  '/api/me/wrong',
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      'SELECT question_id, subject_id, added_at FROM wrong WHERE user_key=$1 ORDER BY added_at DESC',
      [req.userKey]
    );
    res.json({ wrong: r.rows });
  })
);

app.post(
  '/api/me/wrong',
  asyncHandler(async (req, res) => {
    const { question_id, subject_id } = req.body;
    if (!isValidId(question_id) || !isValidId(subject_id)) {
      return res.status(400).json({ error: 'bad_wrong', message: '需要 question_id、subject_id。' });
    }
    await pool.query(
      'INSERT INTO wrong(user_key, question_id, subject_id) VALUES($1,$2,$3) ON CONFLICT (user_key, question_id) DO NOTHING',
      [req.userKey, question_id, subject_id]
    );
    res.status(201).json({ ok: true });
  })
);

app.delete(
  '/api/me/wrong/:questionId',
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM wrong WHERE user_key=$1 AND question_id=$2', [req.userKey, req.params.questionId]);
    res.json({ ok: true });
  })
);

// 上传的资料（只进个人库）
app.get(
  '/api/me/materials',
  asyncHandler(async (req, res) => {
    const full = req.query.full === '1';
    const r = await pool.query(
      'SELECT id, title, kind, content, created_at FROM materials WHERE user_key=$1 ORDER BY created_at DESC',
      [req.userKey]
    );
    // 预览截断在 JS 里做（不在 SQL 里用 left()，兼容性更好）
    const materials = r.rows.map((row) =>
      full ? row : { id: row.id, title: row.title, kind: row.kind, created_at: row.created_at, content_preview: (row.content || '').slice(0, 200) }
    );
    res.json({ materials });
  })
);

app.get(
  '/api/me/materials/:id',
  asyncHandler(async (req, res) => {
    const r = await pool.query('SELECT id, title, kind, content, created_at FROM materials WHERE user_key=$1 AND id=$2', [
      req.userKey,
      req.params.id,
    ]);
    if (r.rows.length === 0) return res.status(404).json({ error: 'material_not_found' });
    res.json(r.rows[0]);
  })
);

app.post(
  '/api/me/materials',
  asyncHandler(async (req, res) => {
    const title = typeof req.body.title === 'string' ? req.body.title.trim() : '';
    const kind = typeof req.body.kind === 'string' ? req.body.kind.trim() : 'note';
    const content = typeof req.body.content === 'string' ? req.body.content : '';
    if (!title || title.length > 200) return res.status(400).json({ error: 'bad_title', message: '标题不能为空，最多 200 字。' });
    if (content.length > 500000) return res.status(400).json({ error: 'too_large', message: '单篇资料最多 50 万字。' });
    const r = await pool.query(
      'INSERT INTO materials(user_key, title, kind, content) VALUES($1,$2,$3,$4) RETURNING id',
      [req.userKey, title, kind, content]
    );
    res.status(201).json({ ok: true, id: r.rows[0].id });
  })
);

app.delete(
  '/api/me/materials/:id',
  asyncHandler(async (req, res) => {
    await pool.query('DELETE FROM materials WHERE user_key=$1 AND id=$2', [req.userKey, req.params.id]);
    res.json({ ok: true });
  })
);

// 设置（复习计划配置等）
app.get(
  '/api/me/settings',
  asyncHandler(async (req, res) => {
    const r = await pool.query('SELECT data FROM settings WHERE user_key=$1', [req.userKey]);
    res.json({ settings: r.rows.length ? r.rows[0].data : {} });
  })
);

app.put(
  '/api/me/settings',
  asyncHandler(async (req, res) => {
    const data = req.body && typeof req.body === 'object' ? req.body : {};
    await pool.query(
      `INSERT INTO settings(user_key, data, updated_at) VALUES($1,$2,now())
       ON CONFLICT (user_key) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`,
      [req.userKey, JSON.stringify(data)]
    );
    res.json({ ok: true });
  })
);

// 一键导出 / 备份（全部个人数据打包成 JSON 下载）
app.get(
  '/api/me/export',
  asyncHandler(async (req, res) => {
    const [u, p, a, w, m, s] = await Promise.all([
      pool.query('SELECT user_key, nickname, created_at FROM users WHERE user_key=$1', [req.userKey]),
      pool.query('SELECT subject_id, chapter_id, done, updated_at FROM progress WHERE user_key=$1', [req.userKey]),
      pool.query('SELECT question_id, subject_id, selected, correct, created_at FROM attempts WHERE user_key=$1 ORDER BY created_at', [req.userKey]),
      pool.query('SELECT question_id, subject_id, added_at FROM wrong WHERE user_key=$1', [req.userKey]),
      pool.query('SELECT id, title, kind, content, created_at FROM materials WHERE user_key=$1 ORDER BY created_at', [req.userKey]),
      pool.query('SELECT data FROM settings WHERE user_key=$1', [req.userKey]),
    ]);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="fu-xi-backup-${stamp}.json"`);
    res.json({
      app: 'fu-xi-backend',
      version: 1,
      exported_at: new Date().toISOString(),
      user: u.rows[0],
      progress: p.rows,
      attempts: a.rows,
      wrong: w.rows,
      materials: m.rows,
      settings: s.rows.length ? s.rows[0].data : {},
    });
  })
);

// 导入恢复（用导出的 JSON 恢复到本账号，会先清空现有个人数据）
app.post(
  '/api/me/import',
  asyncHandler(async (req, res) => {
    const d = req.body || {};
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM progress WHERE user_key=$1', [req.userKey]);
      await client.query('DELETE FROM attempts WHERE user_key=$1', [req.userKey]);
      await client.query('DELETE FROM wrong WHERE user_key=$1', [req.userKey]);
      await client.query('DELETE FROM materials WHERE user_key=$1', [req.userKey]);
      await client.query('DELETE FROM settings WHERE user_key=$1', [req.userKey]);
      for (const it of Array.isArray(d.progress) ? d.progress : []) {
        await client.query(
          'INSERT INTO progress(user_key, subject_id, chapter_id, done) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
          [req.userKey, it.subject_id, it.chapter_id, !!it.done]
        );
      }
      for (const it of Array.isArray(d.attempts) ? d.attempts : []) {
        await client.query(
          'INSERT INTO attempts(user_key, question_id, subject_id, selected, correct) VALUES($1,$2,$3,$4,$5)',
          [req.userKey, it.question_id, it.subject_id, typeof it.selected === 'number' ? it.selected : null, !!it.correct]
        );
      }
      for (const it of Array.isArray(d.wrong) ? d.wrong : []) {
        await client.query(
          'INSERT INTO wrong(user_key, question_id, subject_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [req.userKey, it.question_id, it.subject_id]
        );
      }
      for (const it of Array.isArray(d.materials) ? d.materials : []) {
        await client.query('INSERT INTO materials(user_key, title, kind, content) VALUES($1,$2,$3,$4)', [
          req.userKey,
          it.title || '未命名',
          it.kind || 'note',
          it.content || '',
        ]);
      }
      if (d.settings && typeof d.settings === 'object') {
        await client.query('INSERT INTO settings(user_key, data) VALUES($1,$2) ON CONFLICT (user_key) DO UPDATE SET data=EXCLUDED.data', [
          req.userKey,
          JSON.stringify(d.settings),
        ]);
      }
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  })
);

// ---------------- AI 出题（Qwen） ----------------
// POST /api/ai/questions {subject_id, chapter_id, count, focus, api_key}
// Key 由用户在页面上填、存在自己浏览器里，随请求发来；后端只当次使用、不存 Key，不用环境变量。
// 没有 Key 直接报 503，不假装成功；上游失败报 502。
const QWEN_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';

function parseAiQuestions(text) {
  if (!text) return [];
  let s = String(text);
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) s = fenced[1];
  const start = s.indexOf('[');
  const end = s.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let arr;
  try {
    arr = JSON.parse(s.slice(start, end + 1));
  } catch (e) {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const it of arr) {
    if (!it || typeof it.stem !== 'string' || !Array.isArray(it.options)) continue;
    const options = it.options.map((o) => String(o)).filter((o) => o.length > 0);
    if (options.length < 2 || options.length > 6) continue;
    let ans = it.answer;
    if (typeof ans === 'string') {
      const t = ans.trim().toUpperCase();
      if (/^[A-F]$/.test(t)) ans = t.charCodeAt(0) - 65;
      else ans = parseInt(t, 10);
    }
    if (typeof ans !== 'number' || ans < 0 || ans >= options.length) continue;
    if (!it.stem.trim()) continue;
    out.push({
      stem: it.stem.trim(),
      options,
      answer: ans,
      explanation: typeof it.explanation === 'string' ? it.explanation.trim() : '',
    });
  }
  return out;
}

app.post(
  '/api/ai/questions',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    // Key 只认请求里带的（用户在页面上填的自己的 Key）；后端不存 Key，也不用环境变量
    const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    if (!apiKey) {
      return res.status(400).json({
        error: 'qwen_key_missing',
        message: '还没填千问 API Key。请在设置页或 AI 出题页的「千问 API Key」里填入你的 Key（旁边有「如何获取 API Key」教程链接），填好就能出题。',
      });
    }
    const subjectId = typeof body.subject_id === 'string' ? body.subject_id : '';
    const chapterId = typeof body.chapter_id === 'string' ? body.chapter_id : '';
    const count = Math.min(Math.max(parseInt(body.count, 10) || 5, 1), 10);
    const focus = typeof body.focus === 'string' ? body.focus.trim().slice(0, 200) : '';
    const subject = subjectId ? LIB_BY_ID[subjectId] : null;
    const chapter = subject && chapterId ? subject.chapters.find((c) => c.id === chapterId) : null;
    const subjectName = subject ? subject.name : subjectId || '该科目';
    const chapterTitle = chapter ? chapter.title : '';
    const kps = chapter
      ? chapter.key_points.map((kp) => (kp && typeof kp === 'object' ? kp.text : String(kp))).slice(0, 12)
      : [];
    const scope = kps.length ? '\n本章知识点范围：\n' + kps.map((k, i) => i + 1 + '. ' + k).join('\n') : '';
    const prompt =
      '你是大学医学/通识课程的出题老师，按人卫教材口径出题。' +
      '请为《' + subjectName + '》' + (chapterTitle ? '第' + chapterTitle + '章' : '') + '出 ' + count + ' 道单项选择题。' +
      (focus ? '出题聚焦：' + focus + '。' : '') + scope +
      '\n要求：每道题 4 个选项，有且只有一个正确答案；题干清晰、选项之间有区分度；每道题附一句话解析（讲清为什么选这个）。' +
      '\n只返回一个 JSON 数组，不要任何其他文字，不要用代码块包裹。数组每项格式：{"stem": "题干", "options": ["A", "B", "C", "D"], "answer": 0, "explanation": "解析"}，其中 answer 是正确选项的下标（0-3）。';
    // 走 callQwen：429/5xx 自动退避重试，失败时给友好提示，不直接把 Qwen 原文丢给用户。
    let content;
    try {
      content = await callQwen(apiKey, [{ role: 'user', content: prompt }], { timeout: 90000, maxTokens: 4000 });
    } catch (e) {
      return res.status(e.status || 502).json({ error: e.code || 'ai_upstream_error', message: e.message });
    }
    const questions = parseAiQuestions(content);
    if (!questions.length) {
      return res.status(502).json({ error: 'ai_bad_response', message: 'Qwen 返回的内容无法解析为题目，请重试。' });
    }
    const stamp = Date.now().toString(36);
    const out = questions.slice(0, count).map((q, i) => ({
      id: 'ai-' + (subjectId || 'gen') + '-' + (chapterId || 'all') + '-' + stamp + '-' + i,
      type: 'choice',
      stem: q.stem,
      options: q.options,
      answer: q.answer,
      explanation: q.explanation || '',
      source: 'AI出题',
    }));
    res.json({ questions: out, source: 'ai', subject_id: subjectId || null, chapter_id: chapterId || null, model: 'qwen-turbo' });
  })
);

// ---------------- 输科目自动搜集 + AI 旁问 ----------------
// 搜集顺序（与站内版一致）：先查个人库（本账号自加学科），再查公共库（内置 8 科），
// 都没有才联网搜集（中文维基百科 + A+医学百科，免费、无 Key；多查询词变体、
// 标题相关性打分、正文门槛，见 collectWebSubject），整理后由页面写进自加学科（随账号同步）。
// 整理分两种：填了千问 Key 就用千问整理成知识点 + 选择题；没填 Key 就用规则整理
// （章节拆知识点 + 完形填空式选择题），返回里标明 organized_by，页面会提示填 Key 可出更好的题。
// 粘贴资料整理：同一套整理逻辑，来源是用户自己粘贴的文字。
// Key 只认请求里带的（用户在页面上填的自己的 Key）；后端只当次使用、不存 Key，不用环境变量。
const WIKI_API = 'https://zh.wikipedia.org/w/api.php';
// 描述性 UA（维基 API 规范要求）：不要用假冒的浏览器 UA，数据中心 IP 更容易被限流
const WIKI_UA = 'FuXi-Review-Site/1.0 (study site; Node.js) (+https://fu-xi-backend.onrender.com)';
const WIKI_ARTICLE = 'https://zh.wikipedia.org/wiki/';

// 千问通用调用（新接口共用；/api/ai/questions 保持原样不动）
async function callQwen(apiKey, messages, opts) {
  opts = opts || {};
  // Qwen 429（限流）/5xx 时退避重试：免费 Key 的每分钟请求数很低，连续点几次就会 429。
  // 尊重 Retry-After，没有时按 2s、5s、10s 退避，最多 3 次；重试仍失败才抛错。
  const maxAttempts = 3;
  let lastErr = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), opts.timeout || 60000);
    let r;
    try {
      r = await fetch(QWEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: opts.model || 'qwen-turbo',
          messages,
          temperature: opts.temperature != null ? opts.temperature : 0.7,
          max_tokens: opts.maxTokens || 4000,
        }),
        signal: ctrl.signal,
      });
    } catch (e) {
      clearTimeout(to);
      lastErr = new Error('调用 Qwen 失败（网络/超时）：' + (e && e.message ? e.message : '未知错误'));
      lastErr.status = 502;
      lastErr.code = 'ai_upstream_error';
      if (attempt < maxAttempts - 1) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw lastErr;
    }
    clearTimeout(to);
    if (r.ok) {
      let data;
      try {
        data = await r.json();
      } catch (e) {
        const err = new Error('Qwen 返回的内容不是合法 JSON。');
        err.status = 502;
        err.code = 'ai_bad_response';
        throw err;
      }
      const content =
        data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '';
      if (!content) {
        const err = new Error('Qwen 返回了空内容。');
        err.status = 502;
        err.code = 'ai_bad_response';
        throw err;
      }
      return content;
    }
    // 非 200：读出错误体，429/5xx 可重试，其他直接抛。
    const t = await r.text().catch(() => '');
    const retryAfter = parseRetryAfter(r.headers && r.headers.get ? r.headers.get('retry-after') : null);
    if ((r.status === 429 || r.status >= 500) && attempt < maxAttempts - 1) {
      const waitMs = retryAfter != null ? retryAfter : [2000, 5000, 10000][attempt] || 10000;
      await sleep(waitMs);
      continue;
    }
    if (r.status === 429) {
      const err = new Error('千问请求太频繁（限流），请稍等一会儿再试。如果经常出现，说明这个 Key 的每分钟请求数已到上限。');
      err.status = 429;
      err.code = 'qwen_rate_limited';
      throw err;
    }
    const err = new Error('Qwen 返回 HTTP ' + r.status + '：' + t.slice(0, 300));
    err.status = 502;
    err.code = 'ai_upstream_error';
    throw err;
  }
  throw lastErr || new Error('调用 Qwen 失败。');
}

function parseRetryAfter(v) {
  if (!v) return null;
  const n = parseInt(String(v).trim(), 10);
  if (!Number.isNaN(n) && n >= 0 && n <= 120) return n * 1000;
  const d = Date.parse(v);
  if (!Number.isNaN(d)) {
    const ms = d - Date.now();
    if (ms > 0 && ms <= 120000) return ms;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJsonObject(text) {
  if (!text) return null;
  let s = String(text);
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) s = fenced[1];
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const o = JSON.parse(s.slice(start, end + 1));
    return o && typeof o === 'object' ? o : null;
  } catch (e) {
    return null;
  }
}

// ---------------- 维基百科（免费联网搜索源） ----------------
async function wikiGet(url) {
  // 429/5xx 时退避重试（维基会对短时间多次请求限流；尊重 Retry-After）
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 20000);
    try {
      const r = await fetch(url, { headers: { 'User-Agent': WIKI_UA }, signal: ctrl.signal });
      if (r.ok) return await r.json();
      if ((r.status === 429 || r.status >= 500) && attempt < 2) {
        const ra = parseInt(r.headers.get('retry-after') || '0', 10);
        const wait = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 10) * 1000 : (attempt + 1) * 2000;
        await new Promise((res) => setTimeout(res, wait));
        continue;
      }
      return null;
    } catch (e) {
      if (attempt < 2) {
        await new Promise((res) => setTimeout(res, (attempt + 1) * 2000));
        continue;
      }
      return null;
    } finally {
      clearTimeout(to);
    }
  }
  return null;
}
// ---------------- 联网搜集：多源并行 + 查询词变体 + 标题相关性打分 ----------------
// 背景（2026-11-30 实测 26 个真实科目名）：旧版只用中文维基百科、单次精确查询、
// 取第一个命中——命中率虽 100%，但 2 个完全搜错（诊断学→中医诊断学、麻醉生理学→
// 针刺麻醉），6 个只剩泛化父条目（局部/系统解剖学→解剖学），6 个正文是 150–370 字
// 的短 stub、规则整理出 0 道题。新流程：
//   1）查询词变体（精确 → 去课程编号后缀 → 去“医学”前缀 → 上级学科），窄→宽依次试；
//   2）每组变体取维基搜索前 5 命中，按标题相关性打分（精确/包含/字重叠；标题前缀是
//      另一学科时扣分，如“中医/针刺”），低于阈值弃用；
//   3）与 A+医学百科（直接按标题取页，404=无此条目）并行；
//   4）正文过相关性门槛（正文含查询词的二字片段）才可用；按标题分取最优，
//      最优正文是短 stub（<800 字）时把另一源正文拼接补充。
// Bing/DDG/百度百科在当前出口均不可用（Bing 返回无关结果、DDG 出人机验证、
// 百度 403），故不接入；如出口变化再评估。
const WIKI_MIN_SCORE = 60;
const WIKI_THIN_CHARS = 800;
// 标题前缀是这些词时，说明是另一学科/流派的条目（如 中医诊断学 之于 诊断学）
const DISCIPLINE_PREFIX = ['中医', '西医', '针刺', '藏医', '蒙医', '维医', '兽医', '民间', '古代', '影像', '超声', '放射'];
const GENERIC_PREFIX = ['临床', '现代', '基础', '实用', '简明', '新编'];
// 医学/通识领域常见繁简字（只用于比较打分，不改存量标题）
const TRAD_TO_SIMP = {
  '醫': '医', '學': '学', '診': '诊', '斷': '断', '兒': '儿', '婦': '妇', '產': '产',
  '頭': '头', '頸': '颈', '臨': '临', '檢': '检', '視': '视', '覺': '觉', '體': '体',
  '係': '系', '關': '关', '節': '节', '臟': '脏', '腦': '脑', '術': '术', '藥': '药',
  '劑': '剂', '療': '疗', '衛': '卫', '護': '护', '號': '号', '對': '对', '發': '发',
  '現': '现', '實': '实', '驗': '验', '應': '应', '廣': '广', '門': '门', '開': '开',
  '長': '长', '間': '间', '內': '内', '來': '来', '時': '时', '個': '个', '會': '会',
  '後': '后', '為': '为', '與': '与', '從': '从', '說': '说', '讀': '读', '書': '书',
  '業': '业', '專': '专', '級': '级', '處': '处', '機': '机', '歷': '历', '達': '达',
  '獻': '献', '導': '导', '纖': '纤', '維': '维', '壓': '压', '測': '测', '類': '类',
  '態': '态', '變': '变', '適': '适', '選': '选', '擇': '择', '徵': '征', '傳': '传',
  '染': '染', '預': '预', '防': '防', '數': '数', '據': '据', '統': '统', '計': '计',
};
function simNorm(s) {
  return String(s || '')
    .split('')
    .map((ch) => TRAD_TO_SIMP[ch] || ch)
    .join('')
    .replace(/[\s　·•\-—_]+/g, '');
}
// 标题与查询词的相关性分（0–100）：精确 100；互相包含 85；字重叠 ≥一半 40–80；
// 前缀是另一学科扣 30（如 中医诊断学），是通用词（临床）加 5。
function scoreWikiTitle(title, query) {
  const t = simNorm(title);
  const q = simNorm(query);
  if (!t || !q) return 0;
  if (t === q) return 100;
  const tHasQ = t.indexOf(q) >= 0;
  const qHasT = q.indexOf(t) >= 0;
  if (tHasQ || qHasT) {
    // 查询词包含的标题只有 2 个字时（如 科学 之于 儿科学）不算命中：太泛，
    // 否则它会挤掉真正相关的条目（小兒科）。
    if (qHasT && t.length <= 2) return 40;
    let score = 85;
    const rest = tHasQ ? t.slice(0, t.indexOf(q)) + t.slice(t.indexOf(q) + q.length) : '';
    if (rest && DISCIPLINE_PREFIX.some((w) => rest.indexOf(w) >= 0)) score -= 30;
    if (rest && GENERIC_PREFIX.some((w) => rest.indexOf(w) >= 0)) score += 5;
    return Math.max(0, Math.min(score, 100));
  }
  const qChars = [...new Set(q.split(''))];
  let overlap = 0;
  for (const ch of qChars) if (t.indexOf(ch) >= 0) overlap++;
  const ratio = qChars.length ? overlap / qChars.length : 0;
  if (ratio < 0.5) return 0;
  return Math.round(40 + 40 * ratio);
}
// 查询词变体（窄→宽）：精确 → 去课程编号后缀（A/B/Ⅰ/Ⅱ）→ 去“医学”前缀 → 上级学科。
function buildSubjectVariants(subject) {
  const out = [];
  const push = (v) => {
    v = String(v || '').trim();
    if (v && v.length >= 2 && !out.includes(v)) out.push(v);
  };
  push(subject);
  push(
    subject
      .replace(/[A-Z0-9ⅠⅡⅢⅣⅤ]+$/, '')
      .replace(/（[上下]）$/, '')
      .replace(/[（(][上下][）)]$/, '')
  );
  if (subject.startsWith('医学') && subject.length > 4) push(subject.slice(2));
  if (/生理学$/.test(subject) && subject.length >= 5) push(subject.slice(0, -3) + '学');
  if (/解剖学$/.test(subject) && subject.length > 3) push('解剖学');
  return out.slice(0, 4);
}
// 正文相关性门槛：正文前 3000 字里出现查询词的任意二字片段才算对得上。
// （标题打分是主防线；这道是第二道，防止标题擦边但正文完全无关。）
function textRelevanceGate(text, subject) {
  const q = simNorm(subject);
  if (q.length < 2) return true;
  const hay = simNorm(String(text || '').slice(0, 3000));
  for (let i = 0; i + 2 <= q.length; i++) {
    if (hay.indexOf(q.slice(i, i + 2)) >= 0) return true;
  }
  return false;
}
async function wikiSearchRanked(query) {
  const q = encodeURIComponent(query);
  const d = await wikiGet(
    WIKI_API + '?action=query&list=search&srsearch=' + q + '&format=json&srlimit=5&utf8=1&variant=zh-cn'
  );
  const hits = (d && d.query && d.query.search) || [];
  return hits
    .filter((h) => h && h.ns === 0 && h.title)
    .map((h) => ({ title: h.title, score: scoreWikiTitle(h.title, query) }))
    .sort((a, b) => b.score - a.score);
}
// 维基消歧义页一律作废：正文含“可以指：”或消歧义标记的不是正文条目，
// 而是同名人名/地名/作品的清单（如“马原可以指：马原（作家）……”）。
// 命中消歧义页时不取它、继续试下一个命中——与科目相关的义项
// （如马克思主义基本原理概论）通常就在后面的命中里；都没有就返回
// null（判未找到），绝不把消歧义清单当成正文拼进小结。
function isDisambiguationText(text, title) {
  if (typeof title === 'string' && title.indexOf('消歧义') >= 0) return true;
  const t = String(text || '');
  if (t.indexOf('可以指') >= 0) return true;
  if (/^(本页面|此条目|本条目).*消歧义/.test(t.trim())) return true;
  if (t.indexOf('以下是消歧义') >= 0) return true;
  return false;
}
// 维基路径：变体依次试，每组取打分最高的命中（≥阈值），正文过门槛才算搜到。
async function wikiPickCandidate(subject) {
  for (const v of buildSubjectVariants(subject)) {
    const ranked = await wikiSearchRanked(v);
    for (const hit of ranked.slice(0, 3)) {
      if (hit.score < WIKI_MIN_SCORE) break;
      const text = await wikiExtract(hit.title);
      if (!text) continue;
      if (isDisambiguationText(text, hit.title)) continue;
      if (text.length >= 100 && textRelevanceGate(text, subject)) {
        return {
          title: hit.title,
          text,
          url: WIKI_ARTICLE + encodeURIComponent(hit.title.replace(/ /g, '_')),
          score: hit.score,
          source: '维基百科',
        };
      }
    }
  }
  return null;
}
// ---------------- A+医学百科（第二联网源） ----------------
// 直接按标题取页：200=有此条目，404=无。取 bodyContent 内正文，截到
// “出自A+醫學百科”之前，去掉导航/留言区；正文 <200 字视为无可用内容。
const APLUS_ARTICLE = 'https://cht.a-hospital.com/w/';
const APLUS_JUNK_LINE = /^(跳轉到|導航|搜索|A\+醫學百科|個人工具|登入|建立新賬號|討論|檢視|編輯|歷史|列印|更多|分類|1個分類|以下是|醫學電子書|（重定向自|重定向自)/;
// A+医学百科很多科目页只是电子书目录（章节标题列表、没有正文句子），
// 规则整理需要 12–120 字的完整句子才能出知识点和填空题；目录页 0 句，
// 必须判为无可用内容，否则会挤掉有正文的维基条目。
function aplusHasProse(text) {
  return splitSentences(text).length >= 2;
}
async function aplusFetch(title) {
  const url = APLUS_ARTICLE + encodeURIComponent(title);
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': WIKI_UA }, signal: ctrl.signal });
    if (!r.ok) return null;
    const html = await r.text();
    const start = html.indexOf('id="bodyContent"');
    if (start < 0) return null;
    let seg = html.slice(html.indexOf('>', start) + 1);
    for (const marker of ['出自A+醫學百科', '更多醫學百科條目', '關於「']) {
      const i = seg.indexOf(marker);
      if (i > 0) seg = seg.slice(0, i);
    }
    // 块级标签断行、行内标签直接去掉（否则句子会被链接切碎成单字行）；
    // 再去掉导航/目录提示等 junk 行。
    let text = seg
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ')
      .replace(/<\/(p|li|h[1-6]|div|tr|ul|ol|table)>/gi, '\n')
      .replace(/<br[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'");
    text = text
      .split('\n')
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s && !APLUS_JUNK_LINE.test(s))
      .join('\n');
    // 最短 60 字 + 至少 2 句完整句子：局部解剖學这类短定义条目正文只有 78 字，
    // 但 2 句都是有效定义，不能因长度一刀切；目录页 0 句已被 prose 检查挡掉。
    if (!text || text.length < 60 || !aplusHasProse(text)) return null;
    return { title, text: text.slice(0, 8000), url, source: 'A+医学百科' };
  } catch (e) {
    return null;
  } finally {
    clearTimeout(to);
  }
}
// 联网搜集总入口：维基与 A+ 并行；按标题分取最优，最优正文是短 stub 时拼接另一源补充。
async function collectWebSubject(subject) {
  const variants = buildSubjectVariants(subject);
  const [wiki, aplus] = await Promise.all([
    wikiPickCandidate(subject),
    (async () => {
      for (const v of variants.slice(0, 2)) {
        const hit = await aplusFetch(v);
        // A+ 是按标题直取，分也要按“取到的标题与科目名的相关性”算：
        // 用变体“解剖学”取到的通用页不能冒充 100 分的“局部解剖学”。
        if (hit && textRelevanceGate(hit.text, subject)) {
          hit.score = scoreWikiTitle(v, subject);
          return hit;
        }
      }
      return null;
    })(),
  ]);
  const cands = [];
  if (wiki) cands.push(wiki);
  if (aplus) cands.push(aplus);
  if (!cands.length) return null;
  cands.sort((a, b) => b.score - a.score || b.text.length - a.text.length);
  const main = cands[0];
  let text = main.text;
  const others = cands.slice(1).filter((c) => c.text && c.text.length >= 200);
  if (main.text.length < WIKI_THIN_CHARS && others.length) {
    text = main.text + '\n\n' + others.map((c) => c.text).join('\n\n');
  }
  return {
    text: text.slice(0, 12000),
    title: main.title,
    source: main.source,
    sources: cands.map((c) => ({ title: c.title, url: c.url })),
  };
}
async function wikiExtract(title) {
  const t = encodeURIComponent(title);
  const d = await wikiGet(
    WIKI_API +
      '?action=query&prop=extracts&explaintext=1&exsectionformat=plain&titles=' +
      t +
      '&format=json&variant=zh-cn'
  );
  const pages = (d && d.query && d.query.pages) || {};
  for (const k of Object.keys(pages)) {
    const p = pages[k];
    if (p && typeof p.extract === 'string' && p.extract.trim()) return p.extract;
  }
  return '';
}

// ---------------- 资料文本 → 章节 ----------------
// 按行解析：小标题行（第X章 / 一、 / 1. / ## 等，或短行 + 下一行是长段落）切出章节；
// 参考文献/参见等章节跳过（连同其内容一起跳过）。没有小标题时全文当一章“知识要点”。
const REF_HEADINGS = /^(参考文献|参考资料|参见|参看|注释|外部链接|延伸阅读|相关条目|脚注|附录)/;
const LINE_HEADING_RE =
  /^(第[一二三四五六七八九十\d]+[章节编]|[一二三四五六七八九十]+[、.．\s]|\d+[、.．\s]|#{1,3}\s+|[（(][一二三四五六七八九十\d]+[）)])/;
function parseSourceSections(text) {
  const lines = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return [];
  const isHeading = (line, next) => {
    if (line.length > 25 || line.length < 2) return false;
    if (/[。！？；：、，]$/.test(line)) return false;
    if (LINE_HEADING_RE.test(line)) return true;
    return line.length <= 15 && next && next.length > 40;
  };
  const chapters = [];
  let cur = null;
  let skipping = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const next = lines[i + 1] || '';
    if (REF_HEADINGS.test(line)) {
      skipping = true;
      cur = null;
      continue;
    }
    if (isHeading(line, next)) {
      skipping = false;
      const title = line
        .replace(/^#{1,3}\s+/, '')
        .replace(/^[（(][一二三四五六七八九十\d]+[）)]\s*/, '')
        .slice(0, 30);
      cur = { title, text: '' };
      chapters.push(cur);
    } else if (skipping) {
      continue;
    } else if (cur) {
      cur.text += (cur.text ? ' ' : '') + line;
    } else {
      cur = { title: '概述', text: line };
      chapters.push(cur);
    }
  }
  const out = chapters
    .map((c) => ({ title: c.title, text: c.text.slice(0, 3000) }))
    .filter((c) => c.text && c.text.length >= 20)
    .slice(0, 6);
  if (!out.length) {
    const all = lines.join(' ').slice(0, 3000);
    if (all.length >= 20) return [{ title: '知识要点', text: all }];
  }
  return out;
}

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[。！？；])\s*/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && s.length <= 120);
}

// ---------------- 规则整理（没填 Key 时用） ----------------
const CLZ_STOP = new Set(
  '概述 简介 历史 发展 定义 概念 参考 参见 注释 目录 附录 前言 绪论 总结 结语 导言 概论 作用 功能 结构 分类 特点 意义 应用 方法 原理 过程 结果 影响 原因 类型 形式 内容 问题 研究 分析 介绍 说明 性质 条件 标准 要求 目的 背景 现状 趋势 关系 区别 联系'.split(' ')
);
// 边界字：标点 / 虚词 / 空白 / 数字拉丁（词的前后是这些，才算独立成词，不是长词的一部分）
const BOUNDARY_CHARS = new Set(
  ['，', '。', '、', '；', '：', '！', '？', '（', '）', '《', '》', '“', '”', '‘', '’', '…', '—', '～', '·', ' ', '\t', '\n', "'", '"'].concat(
    '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'.split('')
  )
);
const BOUNDARY_PARTICLES = new Set(
  '的 是 在 和 与 或 有 为 由 从 到 对 就 都 也 及 并 但 若 如 被 把 给 让 向 往 于 则 而 且 者 们 了 着 过 之 其 以 每 各 该 此 彼 这 那 个'.split(' ')
);
function isBoundaryCh(ch) {
  if (ch === undefined || ch === '') return true;
  if (BOUNDARY_CHARS.has(ch)) return true;
  if (BOUNDARY_PARTICLES.has(ch)) return true;
  return false;
}
function isStandalone(text, idx, len) {
  // 词在文本中某次出现时，前后都是边界（标点/虚词/起止），才是独立成词
  const before = idx > 0 ? text[idx - 1] : '';
  const after = idx + len < text.length ? text[idx + len] : '';
  return isBoundaryCh(before) && isBoundaryCh(after);
}
function collectTerms(sections) {
  const terms = [];
  const seen = {};
  const add = (t) => {
    t = String(t || '').trim();
    if (t.length < 2 || t.length > 6) return;
    if (/[。！？；：、，\s]/.test(t)) return;
    if (CLZ_STOP.has(t)) return;
    if (!seen[t]) {
      seen[t] = 1;
      terms.push(t);
    }
  };
  for (const s of sections) {
    (s.title || '').split(/[、，,；;：:\s的与和及]/).forEach(add);
    const txt = s.text || '';
    (txt.match(/《([^》]{2,6})》/g) || []).forEach((x) => add(x.slice(1, -1)));
    (txt.match(/“([^”]{2,6})”/g) || []).forEach((x) => add(x.slice(1, -1)));
  }
  // 高频词：全文里出现 >=3 次、后继字多样的 2-3 字词（后继字太单一的只是长词的一部分，如“织学”）
  const full = sections.map((s) => (s.title || '') + ' ' + (s.text || '')).join(' ');
  const freq = {};
  const followers = {};
  for (let len = 2; len <= 3; len++) {
    for (let i = 0; i + len <= full.length; i++) {
      const sub = full.slice(i, i + len);
      if (!/^[\u4e00-\u9fff]+$/.test(sub)) continue;
      freq[sub] = (freq[sub] || 0) + 1;
      const fol = full[i + len] || '';
      if (fol && /[\u4e00-\u9fff]/.test(fol)) {
        followers[sub] = followers[sub] || {};
        followers[sub][fol] = 1;
      }
    }
  }
  const frequent = Object.keys(freq)
    .filter((t) => freq[t] >= 3 && Object.keys(followers[t] || {}).length >= 2)
    .sort((a, b) => freq[b] - freq[a])
    .slice(0, 40);
  frequent.forEach(add);
  // 只留至少有一次独立成词出现的术语（“物体”只在“动物体”里出现、“的研究”只在“X的研究”里出现，都不是独立词，滤掉）
  return terms.filter((t) => {
    let idx = full.indexOf(t);
    while (idx >= 0) {
      if (isStandalone(full, idx, t.length)) return true;
      idx = full.indexOf(t, idx + t.length);
    }
    return false;
  });
}
function buildClozeQuestions(sections, maxQ) {
  const terms = collectTerms(sections);
  if (terms.length < 4) return [];
  const out = [];
  const usedStems = {};
  for (const s of sections) {
    const sentences = splitSentences(s.text);
    for (const sent of sentences) {
      if (out.length >= maxQ) break;
      if (sent.length < 15 || sent.length > 60) continue;
      // 句中出现且只出现一次、且在句中独立成词的术语，才能挖空（“物体”在“动物体”里不算）
      let hits = terms.filter((t) => {
        let n = 0;
        let idx = sent.indexOf(t);
        let standalone = false;
        while (idx >= 0) {
          n++;
          if (isStandalone(sent, idx, t.length)) standalone = true;
          idx = sent.indexOf(t, idx + t.length);
        }
        return n === 1 && standalone;
      });
      hits = hits.filter((t) => !hits.some((o) => o !== t && o.indexOf(t) >= 0 && o.length > t.length));
      if (hits.length !== 1) continue;
      const term = hits[0];
      // 干扰项：池里其他术语，长度相近优先；排除与答案互相包含的词（“组织学”与“组织学研究”不能同题）
      const distractors = terms
        .filter((t) => t !== term && t.indexOf(term) < 0 && term.indexOf(t) < 0)
        .sort((a, b) => Math.abs(a.length - term.length) - Math.abs(b.length - term.length))
        .slice(0, 3);
      if (distractors.length < 3) continue;
      const options = [term].concat(distractors);
      const rot = sent.length % options.length;
      const shuffled = options.slice(rot).concat(options.slice(0, rot));
      const stem = sent.replace(term, '____');
      if (usedStems[stem]) continue;
      usedStems[stem] = 1;
      out.push({
        stem,
        options: shuffled,
        answer: shuffled.indexOf(term),
        explanation: '原文：' + sent,
        source: '网络搜集',
      });
    }
    if (out.length >= maxQ) break;
  }
  return out;
}
function organizeHeuristic(subjectName, sections) {
  const chapters = [];
  let totalKp = 0;
  for (const s of sections.slice(0, 5)) {
    const sentences = splitSentences(s.text);
    const kps = [];
    for (let i = 0; i < sentences.length && kps.length < 3 && totalKp < 6; i++) {
      const sent = sentences[i];
      const detail = sentences[i + 1] ? sent + ' ' + sentences[i + 1] : sent;
      kps.push({ text: sent, detail, summary: sent });
    }
    if (kps.length) {
      chapters.push({ title: s.title, key_points: kps });
      totalKp += kps.length;
    }
  }
  if (!chapters.length) return { chapters: [], questions: [], organized_by: 'heuristic' };
  const questions = buildClozeQuestions(sections, 5);
  return { chapters, questions, organized_by: 'heuristic' };
}

// ---------------- 千问整理（填了 Key 时用） ----------------
async function organizeWithQwen(apiKey, subjectName, sourceText) {
  const src = String(sourceText || '').slice(0, 8000);
  const prompt =
    '你是大学医学/通识课程的教研老师。请把下面关于《' +
    subjectName +
    '》的参考资料整理成复习用的知识点和选择题。' +
    '\n参考资料（可能来自百科，内容以它为准，不要编造超出资料的内容）：\n' +
    src +
    '\n要求：只返回一个 JSON 对象，不要任何其他文字，不要用代码块包裹。格式：{"chapters": [{"title": "章节名", "key_points": [{"text": "知识点（一句话概念）", "detail": "详细讲解（2-4句）", "summary": "一句话总结"}]}], "questions": [{"stem": "题干", "options": ["A", "B", "C", "D"], "answer": 0, "explanation": "解析"}]}。' +
    '\n章节 2-4 个；知识点一共 4-6 个（每个都要有 detail 和 summary）；题目 5-6 道单项选择题，每题 4 个选项、有且只有一个正确答案，答案是正确选项的下标（0-3），每题附一句话解析。题目要紧扣上面资料里的事实。';
  const content = await callQwen(apiKey, [{ role: 'user', content: prompt }], { maxTokens: 5000, timeout: 75000 });
  const obj = parseJsonObject(content);
  if (!obj || !Array.isArray(obj.chapters)) return null;
  const chapters = [];
  for (const ch of obj.chapters.slice(0, 5)) {
    const kps = (Array.isArray(ch.key_points) ? ch.key_points : [])
      .filter((kp) => kp && typeof kp.text === 'string' && kp.text.trim())
      .slice(0, 4)
      .map((kp) => ({
        text: kp.text.trim().slice(0, 200),
        detail: typeof kp.detail === 'string' ? kp.detail.trim().slice(0, 600) : '',
        summary: typeof kp.summary === 'string' ? kp.summary.trim().slice(0, 200) : '',
      }));
    if (kps.length) chapters.push({ title: String(ch.title || '知识要点').slice(0, 30), key_points: kps });
  }
  const questions = (Array.isArray(obj.questions) ? obj.questions : [])
    .map((q) => {
      if (!q || typeof q.stem !== 'string' || !Array.isArray(q.options)) return null;
      const options = q.options.map((o) => String(o)).filter(Boolean);
      if (options.length < 2 || options.length > 6) return null;
      let ans = q.answer;
      if (typeof ans === 'string') {
        const t = ans.trim().toUpperCase();
        if (/^[A-F]$/.test(t)) ans = t.charCodeAt(0) - 65;
        else ans = parseInt(t, 10);
      }
      if (typeof ans !== 'number' || ans < 0 || ans >= options.length) return null;
      if (!q.stem.trim()) return null;
      return {
        stem: q.stem.trim(),
        options,
        answer: ans,
        explanation: typeof q.explanation === 'string' ? q.explanation.trim() : '',
        source: 'AI出题',
      };
    })
    .filter(Boolean)
    .slice(0, 8);
  if (!chapters.length) return null;
  return { chapters, questions, organized_by: 'qwen' };
}

// 把整理结果拼成页面自加学科的对象（与页面 customSubjects 结构一致）
function buildCollectedSubject(name, organized, sourceLabel) {
  const stamp = Date.now().toString(36);
  const sid = 'web-' + stamp + Math.floor(Math.random() * 1000);
  const chapters = (organized.chapters || []).map((ch, i) => ({
    id: sid + '-ch' + (i + 1),
    number: i + 1,
    title: ch.title || '第' + (i + 1) + '章',
    key_points: (ch.key_points || []).map((kp, j) => ({
      kid: 'kp-' + (i + 1) + '-' + (j + 1),
      text: kp.text || '',
      detail: kp.detail || '',
      summary: kp.summary || '',
    })),
    questions: [],
  }));
  // 题目按章节轮流分配，页面刷题按章节取题
  (organized.questions || []).forEach((q, i) => {
    if (!chapters.length) return;
    const ch = chapters[i % chapters.length];
    ch.questions.push({
      id: sid + '-q' + (i + 1),
      type: 'choice',
      stem: q.stem,
      options: q.options,
      answer: q.answer,
      explanation: q.explanation || '',
      source: q.source || '网络搜集',
    });
  });
  return {
    id: sid,
    name: String(name).slice(0, 50),
    exam_date: null,
    textbook: sourceLabel || '网络搜集',
    source: 'custom',
    chapters,
  };
}

function normName(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/[\s·・]/g, '');
}
function nameMatches(a, b) {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length < 2 || y.length < 2) return false;
  return x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
}
async function getUserSettings(userKey) {
  const r = await pool.query('SELECT data FROM settings WHERE user_key=$1', [userKey]);
  const d = r.rows.length ? r.rows[0].data : {};
  return d && typeof d === 'object' ? d : {};
}

// POST /api/search/subject {subject, api_key?}
// 顺序：个人库 → 公共库 → 联网搜集。搜集结果由页面写进自加学科（随账号同步），
// 后端只做搜索 + 整理，不直接写设置（避免与页面整量同步设置互相覆盖）。
app.post(
  '/api/search/subject',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    if (!subject || subject.length > 50) {
      return res.status(400).json({ error: 'bad_subject', message: '科目名不能为空，最多 50 字。' });
    }
    const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    const forceWeb = body.force_web === true;
    // 1. 个人库（本账号自加学科）
    const settings = await getUserSettings(req.userKey);
    const customs = Array.isArray(settings.customSubjects) ? settings.customSubjects : [];
    const mineExact = customs.find((s) => s && normName(s.name) === normName(subject));
    const mine = mineExact || customs.find((s) => s && nameMatches(s.name, subject));
    if (mine) {
      return res.json({
        origin: 'personal',
        match: mineExact ? 'exact' : 'related',
        subject: mine,
        message: mineExact
          ? '你的个人库里已经有《' + mine.name + '》。'
          : '你的个人库里没有《' + subject + '》，但有相关的《' + mine.name + '》。',
      });
    }
    // 2. 公共库（内置 8 科）；force_web 时跳过（用户要点名联网搜集）
    if (!forceWeb) {
      const libExact = LIBRARY.find((s) => normName(s.name) === normName(subject));
      const lib = libExact || LIBRARY.find((s) => nameMatches(s.name, subject));
      if (lib) {
        return res.json({
          origin: 'library',
          match: libExact ? 'exact' : 'related',
          subject: lib,
          message: libExact
            ? '公共库里有《' + lib.name + '》，直接就能用。'
            : '公共库里没有《' + subject + '》，但有相关的《' + lib.name + '》。',
        });
      }
    }
    // 3. 联网搜集（维基百科 + A+医学百科，多变体 + 标题打分 + 正文门槛）
    const collected = await collectWebSubject(subject);
    if (!collected) {
      return res.json({
        origin: 'none',
        message: '网上没搜到《' + subject + '》的相关内容。可以换个名字再试，或把手头的大纲/笔记粘贴进来整理入库。',
      });
    }
    const title = collected.title;
    const text = collected.text;
    if (!text || text.length < 100) {
      return res.json({
        origin: 'none',
        message: '搜到了《' + title + '》，但内容太少没法整理。可以换个名字再试，或粘贴资料整理入库。',
      });
    }
    const sections = parseSourceSections(text);
    let organized = null;
    let organizedBy = 'heuristic';
    let qwenError = '';
    if (apiKey) {
      try {
        organized = await organizeWithQwen(apiKey, subject, text);
        if (organized) organizedBy = 'qwen';
      } catch (e) {
        qwenError = e && e.message ? e.message : '千问调用失败';
        organized = null;
      }
    }
    if (!organized) organized = organizeHeuristic(subject, sections);
    const subj = buildCollectedSubject(subject, organized, '网络搜集（' + collected.source + '：' + title + '）');
    res.json({
      origin: 'web',
      subject: subj,
      organized_by: organizedBy,
      qwen_error: qwenError || undefined,
      sources: collected.sources,
      key_points: subj.chapters.reduce((n, c) => n + c.key_points.length, 0),
      questions: subj.chapters.reduce((n, c) => n + c.questions.length, 0),
      message:
        organizedBy === 'qwen'
          ? '已从网上搜集并用 AI 整理入库。'
          : '已从网上搜集并整理入库（没填千问 Key，用规则整理；填 Key 后可让 AI 整理出更好的题目）。',
    });
  })
);

// POST /api/search/organize {subject, text, api_key?}
// 粘贴资料整理入库：用户把自己的大纲/笔记粘贴进来，按同一套逻辑整理成学科。
app.post(
  '/api/search/organize',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
    const text = typeof body.text === 'string' ? body.text : '';
    if (!subject || subject.length > 50) {
      return res.status(400).json({ error: 'bad_subject', message: '科目名不能为空，最多 50 字。' });
    }
    if (text.trim().length < 100) {
      return res.status(400).json({ error: 'text_too_short', message: '粘贴的内容太少（至少 100 字），再多贴一点。' });
    }
    if (text.length > 50000) {
      return res.status(400).json({ error: 'text_too_long', message: '粘贴的内容太多（最多 5 万字），分两次整理。' });
    }
    const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    let sections = parseSourceSections(text);
    if (!sections.length) sections = [{ title: '知识要点', text: text.slice(0, 3000) }];
    let organized = null;
    let organizedBy = 'heuristic';
    let qwenError = '';
    if (apiKey) {
      try {
        organized = await organizeWithQwen(apiKey, subject, text);
        if (organized) organizedBy = 'qwen';
      } catch (e) {
        qwenError = e && e.message ? e.message : '千问调用失败';
        organized = null;
      }
    }
    if (!organized) organized = organizeHeuristic(subject, sections);
    const subj = buildCollectedSubject(subject, organized, '粘贴资料整理');
    res.json({
      origin: 'paste',
      subject: subj,
      organized_by: organizedBy,
      qwen_error: qwenError || undefined,
      key_points: subj.chapters.reduce((n, c) => n + c.key_points.length, 0),
      questions: subj.chapters.reduce((n, c) => n + c.questions.length, 0),
      message:
        organizedBy === 'qwen'
          ? '已用 AI 整理入库。'
          : '已整理入库（没填千问 Key，用规则整理；填 Key 后可让 AI 整理出更好的题目）。',
    });
  })
);

// POST /api/ai/ask {question, subject?, api_key}
// AI 旁问：随时追问不懂的知识点，返回详细讲解 + 一句话总结（与站内版 asktutor 同款）。
app.post(
  '/api/ai/ask',
  needDb,
  requireUser,
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const apiKey = typeof body.api_key === 'string' ? body.api_key.trim() : '';
    if (!apiKey) {
      return res.status(400).json({
        error: 'qwen_key_missing',
        message: '还没填千问 API Key。请在设置页的「千问 API Key」里填入你的 Key（旁边有「如何获取 API Key」教程链接），填好就能旁问。',
      });
    }
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question || question.length > 500) {
      return res.status(400).json({ error: 'bad_question', message: '问题不能为空，最多 500 字。' });
    }
    const subjectName = typeof body.subject === 'string' ? body.subject.trim().slice(0, 50) : '';
    let context = '';
    if (subjectName) {
      const subj =
        LIBRARY.find((s) => normName(s.name) === normName(subjectName)) ||
        LIBRARY.find((s) => nameMatches(s.name, subjectName));
      if (subj) {
        const kps = [];
        subj.chapters.forEach((c) =>
          (c.key_points || []).forEach((kp) => {
            if (kps.length < 8) kps.push(typeof kp === 'object' ? kp.text : String(kp));
          })
        );
        if (kps.length) {
          context = '\n本科相关知识点（仅供参考，回答以教材口径为准）：\n' + kps.map((k, i) => i + 1 + '. ' + k).join('\n');
        }
      }
    }
    const prompt =
      '你是大学医学/通识课程的辅导老师，学生正在复习，问了一个不懂的知识点。请用中文回答' +
      (subjectName ? '（科目：' + subjectName + '）' : '') +
      '。' +
      context +
      '\n学生的问题：' +
      question +
      '\n要求：先详细讲解（3-6 句话，讲清概念、机制和要点，按人卫教材口径，不要编造）；最后给一句话总结。' +
      '只返回一个 JSON 对象，不要任何其他文字，不要用代码块包裹。格式：{"detail": "详细讲解", "summary": "一句话总结"}。';
    let content;
    try {
      content = await callQwen(apiKey, [{ role: 'user', content: prompt }], { maxTokens: 2000 });
    } catch (e) {
      return res.status(e.status || 502).json({ error: e.code || 'ai_upstream_error', message: e.message });
    }
    const obj = parseJsonObject(content);
    let detail = '';
    let summary = '';
    if (obj && typeof obj.detail === 'string') {
      detail = obj.detail.trim();
      summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
    }
    if (!detail) {
      detail = String(content || '').trim();
      const m = detail.match(/一句话总结[：:]\s*(.+)$/);
      if (m) {
        summary = m[1].trim();
        detail = detail.slice(0, m.index).trim();
      }
      if (!detail) {
        return res.status(502).json({ error: 'ai_bad_response', message: 'Qwen 返回的内容无法解析，请重试。' });
      }
      if (!summary) {
        const ss = detail.split(/(?<=[。！？])\s*/).filter(Boolean);
        summary = ss.length > 1 ? ss[ss.length - 1] : '';
      }
    }
    res.json({ answer: detail, summary, model: 'qwen-turbo' });
  })
);

// ---------------- 学习通（Chaoxing，直连取资料） ----------------
// 只取资料：登录 / 扫码 / Cookie 导入 / 课程与章节同步。不刷课、不答题、不碰考试。
// 密码只在本次请求内存中使用，不存、不记日志；只保存会话 Cookie。
const CX = {
  passport: 'https://passport2.chaoxing.com',
  loginPage: 'https://passport2.chaoxing.com/login',
  fanyalogin: 'https://passport2.chaoxing.com/fanyalogin',
  createqr: 'https://passport2.chaoxing.com/createqr',
  getauthstatus: 'https://passport2.chaoxing.com/getauthstatus',
  backclazz: 'https://mooc1-api.chaoxing.com/mycourse/backclazzdata',
  studentcourse: 'https://mooc1.chaoxing.com/mycourse/studentcourse',
  // 网页版登录密码 AES-CBC 加密固定密钥（t=true 时使用），IV 与密钥相同
  TRANSFER_KEY: 'u2oh6Vu^HWe4_AES',
};
const CX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function cxParseSetCookie(headers, jar) {
  let list = [];
  if (typeof headers.getSetCookie === 'function') {
    try {
      list = headers.getSetCookie();
    } catch (e) {}
  }
  if (!list.length && typeof headers.raw === 'function') {
    try {
      list = headers.raw()['set-cookie'] || [];
    } catch (e) {}
  }
  for (const sc of list) {
    const semi = sc.indexOf(';');
    const pair = semi >= 0 ? sc.slice(0, semi) : sc;
    const eq = pair.indexOf('=');
    if (eq > 0) jar[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
}
function cxCookieHeader(jar) {
  return Object.keys(jar)
    .map((k) => k + '=' + jar[k])
    .join('; ');
}
// 带 Cookie 罐、手动跟随重定向（每步都收 Cookie）的请求
async function cxFetch(url, opts, jar) {
  opts = opts || {};
  let current = url;
  let method = opts.method || 'GET';
  let body = opts.body;
  for (let i = 0; i < 6; i++) {
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), opts.timeout || 20000);
    let res;
    try {
      res = await fetch(current, {
        method,
        headers: Object.assign({ 'User-Agent': CX_UA, Cookie: cxCookieHeader(jar) }, opts.headers || {}),
        body,
        redirect: 'manual',
        signal: ctrl.signal,
      });
    } finally {
      clearTimeout(to);
    }
    cxParseSetCookie(res.headers, jar);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return res;
      current = new URL(loc, current).toString();
      method = 'GET';
      body = undefined;
      continue;
    }
    return res;
  }
  throw new Error('too_many_redirects');
}
function cxEncryptPassword(pwd) {
  const key = Buffer.from(CX.TRANSFER_KEY, 'utf8');
  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  return Buffer.concat([cipher.update(pwd, 'utf8'), cipher.final()]).toString('base64');
}
function cxPickHidden(html, name) {
  // 先定位含 id/name 的整行 input，再取 value（不依赖属性顺序；uuid/enc 行是 value 在前、id 在后）
  const tagRe = new RegExp('<input[^>]*(?:id|name)=["\']' + name + '["\'][^>]*>', 'i');
  const m = html.match(tagRe);
  if (!m) return '';
  const vm = m[0].match(/value=["']([^"']*)["']/i);
  return vm ? vm[1] : '';
}
async function cxGetLoginPage(jar) {
  const res = await cxFetch(CX.loginPage, { timeout: 20000 }, jar);
  const html = await res.text();
  return { uuid: cxPickHidden(html, 'uuid'), enc: cxPickHidden(html, 'enc'), t: cxPickHidden(html, 't'), fid: cxPickHidden(html, 'fid'), refer: cxPickHidden(html, 'refer') };
}
async function cxValidate(jar) {
  try {
    const res = await cxFetch(CX.backclazz, { timeout: 15000 }, jar);
    const text = await res.text();
    if (!text || /<html/i.test(text.slice(0, 500))) return { ok: false };
    let d = null;
    try {
      d = JSON.parse(text);
    } catch (e) {
      return { ok: false };
    }
    return { ok: true, data: d };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
function cxParseCourses(data) {
  let arr = null;
  if (Array.isArray(data)) arr = data;
  else if (data && Array.isArray(data.result)) arr = data.result;
  else if (data && Array.isArray(data.data)) arr = data.data;
  else if (data && Array.isArray(data.list)) arr = data.list;
  else if (data && Array.isArray(data.channelList)) arr = data.channelList;
  if (!arr) return [];
  return arr
    .map((c) => ({
      courseId: String(c.courseId || c.courseid || c.id || ''),
      clazzId: String(c.clazzId || c.clazzid || c.classId || ''),
      cpi: String(c.cpi || ''),
      name: c.courseName || c.name || c.title || '',
      teacher: c.teacherName || c.teacher || '',
      raw: c,
    }))
    .filter((c) => c.courseId && c.clazzId);
}
// 章节解析：章节接口返回 200 时，可能是 JSON（根 data，里面是班级对象 + 嵌套的章节数组），
// 也可能是课程页 HTML（章节名嵌在 "chapterName"/"knowledgeName" 里）。
// 按真实结构解析：只从“章节数组”里的条目取名字。班级对象自身的 name 是课程名、不是章节，不取。
// 真实返回结构（用户实测）：根 data；班级对象字段 allowdownload、chatid、name、information、id、
// state、bbsid、classscore、isstart、discuss，cpi 有。章节嵌在班级对象里的章节数组中。
const CX_CHAPTER_KEYS = /^(knowledges?|chapterList|chapters?|knowledge|catalog|subChapters?|subKnowledges?)$/i;
const CX_LOOSE_KEYS = /^(nodes|children|items|list)$/i;
const CX_CHILD_KEYS = /^(children|knowledges?|chapterList|chapters?|subChapters?|subKnowledges?|nodes|items)$/i;
const CX_NAME_KEYS = ['chapterName', 'knowledgeName', 'name', 'label', 'title', 'text'];
function cxChapterName(obj) {
  if (!obj || typeof obj !== 'object') return '';
  for (const k of CX_NAME_KEYS) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}
function cxPushChapter(out, seen, t) {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  if (s && s.length <= 80 && !seen[s]) {
    seen[s] = 1;
    out.push(s);
  }
}
function cxIsChapterArray(arr) {
  // 一组对象，每项有名字，且至少一项带 id/顺序/子节点字段（像章节，不像普通名单）
  if (!Array.isArray(arr) || !arr.length) return false;
  let named = 0;
  for (const it of arr) {
    if (it && typeof it === 'object' && cxChapterName(it)) named++;
  }
  if (!named) return false;
  return arr.some(function (it) {
    if (!it || typeof it !== 'object') return false;
    if (it.id !== undefined || it.chapterId !== undefined || it.knowledgeId !== undefined || it.order !== undefined || it.index !== undefined || it.level !== undefined || it.parentId !== undefined || it.pid !== undefined) return true;
    return Object.keys(it).some(function (k) { return CX_CHILD_KEYS.test(k) && Array.isArray(it[k]); });
  });
}
function cxWalkChapters(node, out, seen, depth) {
  if (!node || depth > 8) return;
  if (Array.isArray(node)) {
    for (const it of node) cxWalkChapters(it, out, seen, depth + 1);
    return;
  }
  if (typeof node === 'object') {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v) && (CX_CHAPTER_KEYS.test(k) || (CX_LOOSE_KEYS.test(k) && cxIsChapterArray(v)))) {
        // 章节数组：按顺序取名字，再递归进子节点
        for (const it of v) {
          if (it && typeof it === 'object') {
            const nm = cxChapterName(it);
            if (nm) cxPushChapter(out, seen, nm);
            cxWalkChapters(it, out, seen, depth + 1);
          }
        }
      } else if (typeof v === 'string' && v.length > 2 && (v[0] === '{' || v[0] === '[')) {
        // information 这类字段可能是 JSON 字符串，解析后继续找
        try {
          cxWalkChapters(JSON.parse(v), out, seen, depth + 1);
        } catch (e) {}
      } else if (v && typeof v === 'object') {
        cxWalkChapters(v, out, seen, depth + 1);
      }
    }
    return;
  }
}
function cxFindAnyChapterArray(node, depth) {
  // 兜底：整棵树里找第一个像章节的数组（章节 key 不在预料中时用）
  if (!node || depth > 8) return null;
  if (Array.isArray(node)) {
    if (cxIsChapterArray(node)) return node;
    for (const it of node) {
      const r = cxFindAnyChapterArray(it, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof node === 'object') {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v) && cxIsChapterArray(v)) return v;
      const r = cxFindAnyChapterArray(v, depth + 1);
      if (r) return r;
    }
  }
  return null;
}
function cxExtractChapters(text) {
  const out = [];
  const seen = {};
  if (typeof text === 'string' && text.trim()) {
    const t = text.trim();
    if (t[0] === '{' || t[0] === '[') {
      let d = null;
      try {
        d = JSON.parse(t);
      } catch (e) {}
      if (d) {
        cxWalkChapters(d, out, seen, 0);
        if (!out.length) {
          const any = cxFindAnyChapterArray(d, 0);
          if (any) {
            for (const it of any) {
              if (it && typeof it === 'object') {
                const nm = cxChapterName(it);
                if (nm) cxPushChapter(out, seen, nm);
                cxWalkChapters(it, out, seen, 1);
              }
            }
          }
        }
      }
    }
    // JSON 里没找到，再用正则兜底（HTML 课程页、嵌在脚本里的 JSON 都能抓到）
    if (!out.length) {
      let m;
      const re1 = /"chapterName"\s*:\s*"([^"]+)"/g;
      while ((m = re1.exec(text)) !== null) cxPushChapter(out, seen, m[1]);
      const re2 = /"knowledgeName"\s*:\s*"([^"]+)"/g;
      while ((m = re2.exec(text)) !== null) cxPushChapter(out, seen, m[1]);
    }
  }
  return out.slice(0, 100);
}
async function cxGetSession(userKey) {
  const r = await pool.query('SELECT cookies, qr_uuid, qr_enc, qr_created_at FROM chaoxing_sessions WHERE user_key=$1', [userKey]);
  if (!r.rows.length) return null;
  const row = r.rows[0];
  return { cookies: row.cookies || {}, qrUuid: row.qr_uuid, qrEnc: row.qr_enc, qrCreatedAt: row.qr_created_at };
}
async function cxSaveSession(userKey, cookies) {
  // 真正登录成功：清掉二维码标记（二维码已被消费），只留会话 Cookie
  await pool.query(
    `INSERT INTO chaoxing_sessions(user_key, cookies, qr_uuid, qr_enc, qr_created_at, updated_at) VALUES($1,$2,NULL,NULL,NULL,now())
     ON CONFLICT (user_key) DO UPDATE SET cookies=EXCLUDED.cookies, qr_uuid=NULL, qr_enc=NULL, qr_created_at=NULL, updated_at=now()`,
    [userKey, JSON.stringify(cookies || {})]
  );
}
async function cxSaveQr(userKey, jar, uuid, enc) {
  await pool.query(
    `INSERT INTO chaoxing_sessions(user_key, cookies, qr_uuid, qr_enc, qr_created_at, updated_at)
     VALUES($1,$2,$3,$4,now(),now())
     ON CONFLICT (user_key) DO UPDATE SET cookies=EXCLUDED.cookies, qr_uuid=EXCLUDED.qr_uuid, qr_enc=EXCLUDED.qr_enc, qr_created_at=now(), updated_at=now()`,
    [userKey, JSON.stringify(jar || {}), uuid, enc]
  );
}
async function cxClearSession(userKey) {
  await pool.query('DELETE FROM chaoxing_sessions WHERE user_key=$1', [userKey]);
}

// 学习通接口统一走 /api/chaoxing，需注册用户（X-User-Key）+ 数据库（存会话）
app.use('/api/chaoxing', needDb, requireUser);

// 登录态
app.get(
  '/api/chaoxing/status',
  asyncHandler(async (req, res) => {
    const sess = await cxGetSession(req.userKey);
    if (!sess || !sess.cookies || !Object.keys(sess.cookies).length) {
      return res.json({ logged_in: false, has_session: false });
    }
    const jar = Object.assign({}, sess.cookies);
    const v = await cxValidate(jar);
    res.json({ logged_in: !!v.ok, has_session: true });
  })
);

// 账号密码登录（密码只用一次，不存）
app.post(
  '/api/chaoxing/login',
  asyncHandler(async (req, res) => {
    const username = typeof req.body.username === 'string' ? req.body.username.trim() : '';
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!username || !password) {
      return res.status(400).json({ error: 'bad_login', message: '请填写学习通账号和密码。' });
    }
    const jar = {};
    let page = { t: 'true', fid: '', refer: '' };
    try {
      page = await cxGetLoginPage(jar);
    } catch (e) {
      // 登录页取不到就按 t=true 继续，失败时再报
      page = { t: 'true', fid: '', refer: '' };
    }
    const encPwd = page.t === 'true' ? cxEncryptPassword(password) : password;
    const form = new URLSearchParams({
      fid: page.fid || '',
      uname: username,
      password: encPwd,
      refer: page.refer || '',
      t: page.t || 'true',
    });
    let r;
    try {
      r = await cxFetch(CX.fanyalogin, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        timeout: 20000,
      }, jar);
    } catch (e) {
      return res.status(502).json({ error: 'cx_network', message: '连接学习通失败：' + (e && e.message ? e.message : '网络错误') });
    }
    const text = await r.text();
    let d = null;
    try {
      d = JSON.parse(text);
    } catch (e) {
      return res.status(502).json({ error: 'cx_bad_response', message: '学习通返回的内容无法解析。' });
    }
    if (d && d.status) {
      await cxSaveSession(req.userKey, jar);
      const v = await cxValidate(jar);
      if (!v.ok) {
        return res.status(502).json({ error: 'cx_validate_failed', message: '登录后校验会话失败，请重试或改用扫码/导入 Cookie。' });
      }
      return res.json({ ok: true, message: '登录成功。' });
    }
    const msg2 = (d && d.msg2) || '账号或密码错误。';
    if (/验证|短信|扫码|二次/.test(msg2)) {
      return res.status(401).json({ error: 'login_verification_required', message: '学习通要求二次验证（' + msg2 + '）。请改用扫码登录或导入 Cookie。' });
    }
    return res.status(401).json({ error: 'login_failed', message: msg2 });
  })
);

// 生成登录二维码（手机扫码用）
app.get(
  '/api/chaoxing/qr',
  asyncHandler(async (req, res) => {
    const jar = {};
    let page;
    try {
      page = await cxGetLoginPage(jar);
    } catch (e) {
      return res.status(502).json({ error: 'cx_network', message: '取学习通登录页失败：' + (e && e.message ? e.message : '网络错误') });
    }
    if (!page.uuid) {
      return res.status(502).json({ error: 'cx_no_uuid', message: '没取到登录二维码参数（uuid），请重试。' });
    }
    let img;
    try {
      img = await cxFetch(CX.createqr + '?uuid=' + encodeURIComponent(page.uuid), { timeout: 20000 }, jar);
    } catch (e) {
      return res.status(502).json({ error: 'cx_network', message: '取二维码失败：' + (e && e.message ? e.message : '网络错误') });
    }
    const buf = Buffer.from(await img.arrayBuffer());
    const isPng = buf.length > 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const isJpeg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    if (!isPng && !isJpeg) {
      return res.status(502).json({ error: 'cx_bad_qr', message: '学习通没有返回二维码图片，请重试。' });
    }
    await cxSaveQr(req.userKey, jar, page.uuid, page.enc || '');
    res.json({
      qr_image: 'data:' + (isPng ? 'image/png' : 'image/jpeg') + ';base64,' + buf.toString('base64'),
      expires_in: 180,
    });
  })
);

// 轮询扫码状态（前端每 3 秒调一次，最多 50 次）
app.get(
  '/api/chaoxing/qr/status',
  asyncHandler(async (req, res) => {
    const sess = await cxGetSession(req.userKey);
    if (!sess || !sess.qrUuid) {
      return res.json({ status: 'expired', message: '二维码不存在或已过期，请重新生成。' });
    }
    if (sess.qrCreatedAt && Date.now() - new Date(sess.qrCreatedAt).getTime() > 180000) {
      return res.json({ status: 'expired', message: '二维码已过期（3 分钟），请重新生成。' });
    }
    const jar = Object.assign({}, sess.cookies || {});
    const form = new URLSearchParams({ uuid: sess.qrUuid, enc: sess.qrEnc || '' });
    let r;
    try {
      r = await cxFetch(CX.getauthstatus, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        timeout: 15000,
      }, jar);
    } catch (e) {
      return res.status(502).json({ error: 'cx_network', message: '查询扫码状态失败：' + (e && e.message ? e.message : '网络错误') });
    }
    const text = await r.text();
    let d = null;
    try {
      d = JSON.parse(text);
    } catch (e) {
      return res.json({ status: 'waiting' });
    }
    if (d && d.status === true) {
      await cxSaveSession(req.userKey, jar);
      const v = await cxValidate(jar);
      if (!v.ok) {
        return res.json({ status: 'waiting', message: '已扫码，正在确认会话…' });
      }
      return res.json({ status: 'confirmed' });
    }
    if (d && (d.type === 4 || d.type === '4')) {
      return res.json({ status: 'scanned', message: '已扫码，请在学习通 App 里点确认。' });
    }
    return res.json({ status: 'waiting' });
  })
);

// 导入 Cookie（先校验有效才存）
app.post(
  '/api/chaoxing/cookie',
  asyncHandler(async (req, res) => {
    const jar = {};
    if (typeof req.body.cookie === 'string' && req.body.cookie.trim()) {
      req.body.cookie.split(';').forEach((part) => {
        const eq = part.indexOf('=');
        if (eq > 0) jar[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
      });
    } else if (Array.isArray(req.body.cookies)) {
      req.body.cookies.forEach((c) => {
        if (c && c.name && typeof c.value === 'string') jar[c.name] = c.value;
      });
    }
    if (!Object.keys(jar).length) {
      return res.status(400).json({ error: 'bad_cookie', message: '没有读到 Cookie，请按教程从浏览器里复制。' });
    }
    const v = await cxValidate(jar);
    if (!v.ok) {
      return res.status(401).json({ error: 'invalid_cookie', message: 'Cookie 无效或已过期，请重新登录学习通后再复制。' });
    }
    await cxSaveSession(req.userKey, jar);
    res.json({ ok: true, message: 'Cookie 已导入并校验通过。' });
  })
);

// 同步课程资料（课程列表 + 每门课章节目录，存进个人库）
app.post(
  '/api/chaoxing/sync',
  asyncHandler(async (req, res) => {
    const sess = await cxGetSession(req.userKey);
    if (!sess || !sess.cookies || !Object.keys(sess.cookies).length) {
      return res.status(401).json({ error: 'not_logged_in', message: '还没登录学习通，请先扫码/账号密码/导入 Cookie 登录。' });
    }
    const jar = Object.assign({}, sess.cookies);
    const v = await cxValidate(jar);
    if (!v.ok) {
      // 还带着二维码标记 = 只生成过二维码、从未真正登录；否则是登录过的会话过期
      if (sess.qrUuid) {
        return res.status(401).json({ error: 'not_logged_in', message: '还没登录学习通，请先扫码/账号密码/导入 Cookie 登录。' });
      }
      return res.status(401).json({ error: 'session_expired', message: '学习通会话已过期，请重新登录。' });
    }
    const courses = cxParseCourses(v.data);
    if (!courses.length) {
      return res.json({ ok: true, courses: 0, chapters: 0, saved: 0, message: '账号下没有读到课程。' });
    }
    // 先清掉上次同步的学习通课程，再重新写入（重复同步即更新）
    await pool.query("DELETE FROM materials WHERE user_key=$1 AND kind='chaoxing-course'", [req.userKey]);
    let chapterTotal = 0;
    let saved = 0;
    for (const c of courses.slice(0, 30)) {
      let chapters = [];
      // 课程对象里自带的章节数组（有的接口会带）
      for (const k of Object.keys(c.raw || {})) {
        if (/chapter|knowledge/i.test(k) && Array.isArray(c.raw[k])) {
          chapters = c.raw[k].map((x) => (x && (x.chapterName || x.knowledgeName || x.name || x.title)) || '').filter(Boolean);
          if (chapters.length) break;
        }
      }
      if (!chapters.length) {
        try {
          const url = CX.studentcourse + '?courseId=' + encodeURIComponent(c.courseId) + '&clazzid=' + encodeURIComponent(c.clazzId) + '&cpi=' + encodeURIComponent(c.cpi);
          const r = await cxFetch(url, { timeout: 15000 }, jar);
          const html = await r.text();
          chapters = cxExtractChapters(html);
        } catch (e) {
          chapters = [];
        }
      }
      chapterTotal += chapters.length;
      const lines = ['【学习通】' + c.name, '教师：' + (c.teacher || '—'), 'courseId：' + c.courseId + '  clazzId：' + c.clazzId];
      if (chapters.length) lines.push('章节目录：', ...chapters.map((t, i) => i + 1 + '. ' + t));
      else lines.push('章节目录：本次未能解析到章节（可进学习通查看），课程信息已保存。');
      lines.push('同步时间：' + new Date().toISOString().slice(0, 19).replace('T', ' '));
      await pool.query(
        "INSERT INTO materials(user_key, title, kind, content) VALUES($1,$2,'chaoxing-course',$3)",
        [req.userKey, '【学习通】' + c.name, lines.join('\n')]
      );
      saved++;
    }
    // 同步后会话可能刷新了 Cookie，存回去
    await cxSaveSession(req.userKey, jar);
    res.json({ ok: true, courses: courses.length, chapters: chapterTotal, saved, message: '已同步 ' + saved + ' 门课，共 ' + chapterTotal + ' 个章节标题。' });
  })
);

// 退出登录（删会话）
app.post(
  '/api/chaoxing/logout',
  asyncHandler(async (req, res) => {
    await cxClearSession(req.userKey);
    res.json({ ok: true });
  })
);

// ---------------- 错误处理 ----------------
app.use((req, res) => res.status(404).json({ error: 'not_found', message: '接口不存在。' }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'server_error', message: err.message || '服务器出错。' });
});

// ---------------- 启动 ----------------
async function start() {
  await initDb();
  const port = process.env.PORT || 3000;
  app.listen(port, () => console.log(`[server] listening on ${port}`));
}

if (require.main === module) {
  start().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = {
  app,
  initDb,
  createPool,
  LIBRARY,
  cxExtractChapters,
  parseSourceSections,
  organizeHeuristic,
  buildCollectedSubject,
  nameMatches,
  normName,
  buildSubjectVariants,
  scoreWikiTitle,
  textRelevanceGate,
  isDisambiguationText,
  collectWebSubject,
};
