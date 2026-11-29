// 公开版静态页冒烟测试：用最小 DOM 垫片 + mock 后端，在 Node 里跑起整页逻辑，
// 断言关键渲染（计划页、学科与考试日期区、倒计时、默认后端/昵称、自动注册）。
// 用法：node test-page.js [html路径]
'use strict';
const fs = require('fs');
const vm = require('vm');

const HTML_PATH = process.argv[2] || '/home/hatch/workspace/your_files/qi-mo-fu-xi-wang-zhan-gong-kai-ban/qi-mo-fu-xi-wang-zhan-gong-kai-ban.html';
const html = fs.readFileSync(HTML_PATH, 'utf8');

const scripts = [];
const re = /<script>([\s\S]*?)<\/script>/g;
let m;
while ((m = re.exec(html)) !== null) scripts.push(m[1]);
if (!scripts.length) { console.log('FAIL no script blocks'); process.exit(1); }

// ---------- 最小 DOM 垫片 ----------
function makeEl(id) {
  const el = {
    id: id || '',
    _html: '',
    _text: '',
    value: '',
    style: {},
    dataset: {},
    disabled: false,
    checked: false,
    className: '',
    _cls: new Set(),
    _listeners: {},
    addEventListener(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
    removeEventListener() {},
    querySelector() { return makeEl(''); },
    querySelectorAll() { return []; },
    appendChild() {},
    focus() {},
    click() {},
    setAttribute() {},
    getAttribute() { return null; },
    remove() {},
  };
  el.classList = {
    add(c) { el._cls.add(c); },
    remove(c) { el._cls.delete(c); },
    toggle(c, f) { if (f === undefined) f = !el._cls.has(c); if (f) el._cls.add(c); else el._cls.delete(c); },
    contains(c) { return el._cls.has(c); },
  };
  Object.defineProperty(el, 'innerHTML', { get() { return el._html; }, set(v) { el._html = String(v); } });
  Object.defineProperty(el, 'textContent', { get() { return el._text; }, set(v) { el._text = String(v); } });
  return el;
}
const elements = {};
function getEl(id) {
  if (!elements[id]) elements[id] = makeEl(id);
  return elements[id];
}
const store = {};
const localStorageStub = {
  getItem(k) { return k in store ? store[k] : null; },
  setItem(k, v) { store[k] = String(v); },
  removeItem(k) { delete store[k]; },
};
// ---------- mock 后端 ----------
function mockJson(obj, status) {
  return { ok: status >= 200 && status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
async function mockFetch(url, opts) {
  const path = String(url).replace(/^https?:\/\/[^/]+/, '');
  const method = (opts && opts.method) || 'GET';
  if (path === '/health') return mockJson({ ok: true, db: 'connected', time: new Date().toISOString() }, 200);
  if (path === '/api/users' && method === 'POST') return mockJson({ user_key: 'test-key-123', nickname: '同学' }, 201);
  if (path === '/api/me') return mockJson({ user_key: 'test-key-123', nickname: '同学', counts: { progress: 0, attempts: 0, wrong: 0, materials: 0 } }, 200);
  if (path === '/api/me/progress') return mockJson({ progress: [] }, 200);
  if (path === '/api/me/wrong') return mockJson({ wrong: [] }, 200);
  if (path === '/api/me/materials' || path === '/api/me/materials?full=1') return mockJson({ materials: [] }, 200);
  if (path === '/api/me/settings') return mockJson({ settings: {} }, 200);
  if (path === '/api/chaoxing/status') return mockJson({ logged_in: false, has_session: false }, 200);
  if (path === '/api/library') return mockJson({ subjects: [] }, 200);
  return mockJson({ ok: true }, 200);
}

const documentStub = {
  getElementById: getEl,
  querySelector: () => makeEl(''),
  querySelectorAll: () => [],
  createElement: () => makeEl(''),
  addEventListener: () => {},
  body: makeEl('body'),
};
const sandbox = {
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Date, Math, JSON, Object, Array, String, Number, Boolean, RegExp, Error,
  Promise, URL, URLSearchParams,
  document: documentStub,
  window: { addEventListener: () => {}, scrollTo: () => {} },
  navigator: { onLine: true },
  location: { reload: () => {} },
  localStorage: localStorageStub,
  fetch: mockFetch,
  AbortController,
};
sandbox.window.document = documentStub;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

const exportSnippet = '\n;this.__test = { S, B, SUBJECTS, KPS, QMAP, SUBJ, renderPlan, renderPlanSubjects, getEl: function(id){ return document.getElementById(id); } };';
const code = scripts.join('\n;\n') + exportSnippet;
try {
  vm.runInContext(code, sandbox, { filename: 'public-page.js' });
} catch (e) {
  console.log('FAIL page script threw on load:', e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n') : e);
  process.exit(1);
}

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (cond ? '' : ' -> ' + (extra !== undefined ? extra : '')));
  if (!cond) failures++;
}

setTimeout(() => {
  try {
    const T = sandbox.__test;
    const el = T.getEl;
    check('默认后端地址是 Render', T.S.cfg.backendUrl === 'https://fu-xi-backend.onrender.com', T.S.cfg.backendUrl);
    check('默认昵称是同学', T.S.cfg.nickname === '同学', T.S.cfg.nickname);
    check('自动注册拿到 user_key', T.S.cfg.userKey === 'test-key-123', T.S.cfg.userKey);
    check('后端状态已连接', T.B.status === 'online', T.B.status);
    check('欢迎遮罩未弹出', !el('welcomeMask').classList.contains('open'), 'mask open=' + el('welcomeMask').classList.contains('open'));
    check('状态文字云端已连接', el('statusText').textContent === '云端已连接', el('statusText').textContent);
    check('昵称显示同学', el('whoName').textContent === '同学', el('whoName').textContent);
    // 倒计时：三科都在
    const ex = el('examStrip').innerHTML;
    check('倒计时含免疫学', ex.includes('免疫学'), ex.slice(0, 200));
    check('倒计时含生物化学', ex.includes('生物化学'));
    check('倒计时含解剖学', ex.includes('解剖学'));
    check('倒计时含天数', /还有 <b>\d+<\/b> 天/.test(ex));
    // 学科与考试日期区
    const ps = el('planSubjects').innerHTML;
    const subjNames = ['免疫学', '生物化学', '解剖学', '生理学', '病理学', '药理学', '大学英语', '马克思主义基本原理'];
    subjNames.forEach((n) => check('学科区含 ' + n, ps.includes(n)));
    check('学科区每科有考试日期输入', (ps.match(/type='date'/g) || []).length >= 8, 'date inputs=' + (ps.match(/type='date'/g) || []).length);
    check('学科区有改后重算提示', ps.includes('改后计划自动重算'));
    // 计划任务：知识点直接出现、带详细讲解、可打钩
    const pl = el('planList').innerHTML;
    check('今日任务非空', pl.length > 100, 'len=' + pl.length);
    check('任务带详细讲解', pl.includes('看详细讲解'));
    check('任务带一句话总结', pl.includes('一句话总结'));
    check('任务有打钩按钮', pl.includes("class='tick'"));
    check('任务带科目·章节标记', /·/.test(pl));
    // 各科进度
    const sp = el('subjProgress').innerHTML;
    check('各科进度 8 科', (sp.match(/class='subj'/g) || []).length === 8, 'count=' + (sp.match(/class='subj'/g) || []).length);
    // 资料库
    const lib = el('libSubjects').innerHTML;
    check('资料库 8 科', (lib.match(/class='subj'/g) || []).length === 8, 'count=' + (lib.match(/class='subj'/g) || []).length);
    check('资料库含个人库/公共库标记', lib.includes('个人库') && lib.includes('公共库'));
    // 顺延：把一条知识点到期日改到昨天，重排后应出现在今日任务并标已顺延
    const someKp = T.KPS[0];
    const y = new Date(); y.setDate(y.getDate() - 1);
    const yStr = y.getFullYear() + '-' + String(y.getMonth() + 1).padStart(2, '0') + '-' + String(y.getDate()).padStart(2, '0');
    T.S.settings.dueDates[someKp.key] = yStr;
    T.renderPlan();
    const pl2 = el('planList').innerHTML;
    check('顺延任务标已顺延', pl2.includes('已顺延'), pl2.slice(0, 300));
    check('顺延任务在今日任务顶部', pl2.indexOf('已顺延') < pl2.indexOf('接下来还有') || !pl2.includes('接下来还有'));
    // 数据规模
    check('知识点总数 559', T.KPS.length === 559, T.KPS.length);
    check('题库总数 401', Object.keys(T.QMAP).length === 401, Object.keys(T.QMAP).length);
    check('科目总数 8', T.SUBJECTS.length === 8, T.SUBJECTS.length);
  } catch (e) {
    console.log('FAIL assertions threw:', e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n') : e);
    failures++;
  }
  console.log(failures === 0 ? 'ALL PAGE TESTS PASSED' : failures + ' PAGE TEST(S) FAILED');
  process.exit(failures === 0 ? 0 : 1);
}, 2500);
