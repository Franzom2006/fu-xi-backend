// 本地测试：用 pg-mem 内存数据库跑全部接口，不连真实 Postgres。
// 用法：npm install && npm test
'use strict';
process.env.USE_PG_MEM = '1';
const { app, initDb } = require('./server.js');

const BASE = 'http://127.0.0.1:3456';
let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  if (!cond) failures++;
}
async function req(method, path, body, headers) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await r.json(); } catch (e) { /* empty */ }
  return { status: r.status, data };
}

(async () => {
  await initDb();
  const server = app.listen(3456);
  try {
    // 健康检查 + 公共库只读
    let r = await req('GET', '/health');
    check('health ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/library');
    check('library 8 subjects', r.status === 200 && r.data.subjects.length === 8, r.data.subjects.map((s) => s.name));
    const totalQ = r.data.subjects.reduce((n, s) => n + s.question_count, 0);
    check('library 401 questions', totalQ === 401, totalQ);
    r = await req('GET', '/api/library/anatomy');
    check('anatomy normalized (title->name)', r.status === 200 && r.data.name === '解剖学' && r.data.chapters.length === 9, r.data.name);
    r = await req('POST', '/api/library', { name: 'hack' });
    check('POST /api/library rejected 403', r.status === 403 && r.data.error === 'read_only', r.data.error);
    r = await req('PUT', '/api/library/immunology', { name: 'hack' });
    check('PUT /api/library/:id rejected 403', r.status === 403, r.status);

    // 注册 + 身份
    r = await req('POST', '/api/users', { nickname: '' });
    check('empty nickname rejected', r.status === 400, r.status);
    r = await req('POST', '/api/users', { nickname: '测试同学' });
    check('register', r.status === 201 && r.data.user_key, r.data.user_key);
    const key = r.data.user_key;
    const H = { 'X-User-Key': key };
    r = await req('GET', '/api/me', undefined, {});
    check('no key -> 401', r.status === 401, r.status);
    r = await req('GET', '/api/me', undefined, { 'X-User-Key': 'nope' });
    check('bad key -> 401', r.status === 401, r.status);
    r = await req('GET', '/api/me', undefined, H);
    check('me ok', r.status === 200 && r.data.nickname === '测试同学', r.data);

    // 进度
    r = await req('PUT', '/api/me/progress', { items: [{ subject_id: 'immunology', chapter_id: 'imm-01', done: true }] }, H);
    check('progress put', r.status === 200 && r.data.updated === 1, r.data);
    r = await req('GET', '/api/me/progress', undefined, H);
    check('progress get', r.status === 200 && r.data.progress.length === 1 && r.data.progress[0].done === true, r.data.progress.length);

    // 刷题 + 错题本自动
    r = await req('POST', '/api/me/attempts', { question_id: 'imm-01-q1', subject_id: 'immunology', selected: 1, correct: false }, H);
    check('attempt wrong recorded', r.status === 201, r.status);
    r = await req('GET', '/api/me/wrong', undefined, H);
    check('wrong auto-added', r.status === 200 && r.data.wrong.length === 1, r.data.wrong);
    r = await req('POST', '/api/me/attempts', { question_id: 'imm-01-q2', subject_id: 'immunology', selected: 0, correct: true }, H);
    check('attempt right recorded', r.status === 201, r.status);
    r = await req('GET', '/api/me/wrong', undefined, H);
    check('wrong still 1 (right answer not added)', r.data.wrong.length === 1, r.data.wrong.length);
    r = await req('DELETE', '/api/me/wrong/imm-01-q1', undefined, H);
    check('wrong delete', r.status === 200, r.status);
    r = await req('GET', '/api/me/wrong', undefined, H);
    check('wrong empty after delete', r.data.wrong.length === 0, r.data.wrong.length);

    // 资料
    r = await req('POST', '/api/me/materials', { title: '免疫笔记', kind: 'note', content: '重点内容……' }, H);
    check('material add', r.status === 201 && r.data.id, r.data);
    const mid = r.data.id;
    r = await req('GET', '/api/me/materials', undefined, H);
    check('material list', r.status === 200 && r.data.materials.length === 1, r.data.materials.length);
    r = await req('GET', `/api/me/materials/${mid}`, undefined, H);
    check('material full', r.status === 200 && r.data.content === '重点内容……', r.data.title);

    // 设置
    r = await req('PUT', '/api/me/settings', { plan: { per_day: 3 } }, H);
    check('settings put', r.status === 200, r.status);
    r = await req('GET', '/api/me/settings', undefined, H);
    check('settings get', r.status === 200 && r.data.settings.plan.per_day === 3, r.data.settings);

    // AI 旁问（离线部分：缺 Key / 参数校验，不调真实 Qwen）
    r = await req('POST', '/api/ai/ask', { question: '胰岛素是什么？' }, H);
    check('ask no key -> 400 qwen_key_missing', r.status === 400 && r.data.error === 'qwen_key_missing', r.data.error);
    r = await req('POST', '/api/ai/ask', { question: '', api_key: 'sk-test' }, H);
    check('ask empty question -> 400', r.status === 400 && r.data.error === 'bad_question', r.data.error);
    r = await req('POST', '/api/ai/ask', { question: 'x'.repeat(501), api_key: 'sk-test' }, H);
    check('ask too long -> 400', r.status === 400, r.status);

    // 输科目自动搜集（离线部分：个人库 / 公共库命中 + 参数校验，不联网）
    r = await req('POST', '/api/search/subject', { subject: '' }, H);
    check('search empty subject -> 400', r.status === 400 && r.data.error === 'bad_subject', r.data.error);
    r = await req('POST', '/api/search/subject', { subject: '生理学' }, H);
    check('search library hit 生理学', r.status === 200 && r.data.origin === 'library' && r.data.subject.name === '生理学', r.data.origin);
    r = await req('PUT', '/api/me/settings', { customSubjects: [{ id: 'cus-test1', name: '测试科目', exam_date: null, textbook: '', source: 'custom', chapters: [] }] }, H);
    check('settings put custom subject', r.status === 200, r.status);
    r = await req('POST', '/api/search/subject', { subject: '测试科目' }, H);
    check('search personal hit 测试科目', r.status === 200 && r.data.origin === 'personal' && r.data.subject.name === '测试科目', r.data.origin);
    r = await req('POST', '/api/search/organize', { subject: '测试科目', text: '太短' }, H);
    check('organize short text -> 400', r.status === 400 && r.data.error === 'text_too_short', r.data.error);
    r = await req('POST', '/api/search/organize', { subject: '', text: 'x'.repeat(200) }, H);
    check('organize empty subject -> 400', r.status === 400 && r.data.error === 'bad_subject', r.data.error);

    // 导出 + 导入
    r = await req('GET', '/api/me/export', undefined, H);
    check('export', r.status === 200 && r.data.progress.length === 1 && r.data.materials.length === 1 && r.data.attempts.length === 2, {
      progress: r.data.progress.length, attempts: r.data.attempts.length, materials: r.data.materials.length,
    });
    const backup = r.data;
    r = await req('POST', '/api/me/import', backup, H);
    check('import restore', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/me', undefined, H);
    check('counts after import', r.data.counts.progress === 1 && r.data.counts.attempts === 2 && r.data.counts.materials === 1, r.data.counts);
  } finally {
    server.close();
  }
  console.log(failures === 0 ? 'ALL TESTS PASSED' : `${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
