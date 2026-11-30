// 本地测试：用 pg-mem 内存数据库跑全部接口，不连真实 Postgres。
// 用法：npm install && npm test
'use strict';
process.env.USE_PG_MEM = '1';
// 管理员认领码的测试覆盖值：只覆盖本地测试进程的哈希，
// 真实认领码明文绝不在任何文件里；生产环境不设该变量时用内置哈希。
process.env.ADMIN_SETUP_CODE = 'TESTADMNSETUPCDE23456789';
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


    // ---- 账号系统 v2：手机号 + 密码 ----
    r = await req('POST', '/api/auth/register', { nickname: '账号同学', phone: '123', password: 'pass1234' });
    check('register bad phone -> 400', r.status === 400 && r.data.error === 'bad_phone', r.data.error);
    r = await req('POST', '/api/auth/register', { nickname: '账号同学', phone: '13800000001', password: '12345' });
    check('register short password -> 400', r.status === 400 && r.data.error === 'bad_password', r.data.error);
    r = await req('POST', '/api/auth/register', { nickname: '', phone: '13800000001', password: 'pass1234' });
    check('register empty nickname -> 400', r.status === 400, r.status);
    r = await req('POST', '/api/auth/register', { nickname: '账号同学', phone: '13800000001', password: 'pass1234' });
    check('register ok', r.status === 201 && r.data.user_key && r.data.login_name === '13800000001' && !('password_hash' in r.data), r.data.login_name);
    const keyA = r.data.user_key;
    const HA = { 'X-User-Key': keyA };
    r = await req('POST', '/api/auth/register', { nickname: '重复', phone: '13800000001', password: 'pass1234' });
    check('register duplicate phone -> 409', r.status === 409 && r.data.error === 'phone_taken', r.data.error);
    r = await req('POST', '/api/auth/login', { phone: '13800000001', password: 'wrongpass' });
    check('login wrong password -> 401', r.status === 401 && r.data.error === 'invalid_credentials', r.data.error);
    r = await req('POST', '/api/auth/login', { phone: '13999999999', password: 'wrongpass' });
    check('login unknown phone -> 401 (no leak)', r.status === 401 && r.data.error === 'invalid_credentials', r.data.error);
    r = await req('POST', '/api/auth/login', { phone: '13800000001', password: 'pass1234' });
    check('login ok returns same user_key', r.status === 200 && r.data.user_key === keyA && r.data.nickname === '账号同学' && !('password_hash' in r.data), r.data.user_key === keyA);
    r = await req('GET', '/api/me', undefined, HA);
    check('me shows login_name', r.status === 200 && r.data.login_name === '13800000001', r.data.login_name);
    // 暴力破解限流：同一手机号连续错 5 次后锁 15 分钟（用专用号，不影响其他测试）
    await req('POST', '/api/auth/register', { nickname: '限流号', phone: '13800000009', password: 'pass1234' });
    for (let i = 0; i < 5; i++) {
      r = await req('POST', '/api/auth/login', { phone: '13800000009', password: 'wrongpass' });
      // 第 5 次失败即触发锁定（当次就返回 429）
      check('lockout attempt ' + (i + 1) + (i < 4 ? ' -> 401' : ' -> 429'), i < 4 ? r.status === 401 : r.status === 429, r.status);
    }
    r = await req('POST', '/api/auth/login', { phone: '13800000009', password: 'wrongpass' });
    check('lockout 6th attempt -> 429', r.status === 429 && r.data.error === 'too_many_attempts', r.data.error);
    r = await req('POST', '/api/auth/login', { phone: '13800000009', password: 'pass1234' });
    check('locked even with right password -> 429', r.status === 429, r.status);
    // 老用户绑定：昵称-only 账号绑定手机号 + 密码
    r = await req('POST', '/api/users', { nickname: '老用户' });
    const keyOld = r.data.user_key;
    const HOld = { 'X-User-Key': keyOld };
    r = await req('POST', '/api/auth/bind', { phone: '13800000003', password: 'pass1234' }, HOld);
    check('bind ok', r.status === 200 && r.data.login_name === '13800000003', r.data);
    r = await req('POST', '/api/auth/login', { phone: '13800000003', password: 'pass1234' });
    check('login after bind ok', r.status === 200 && r.data.user_key === keyOld, r.data.user_key === keyOld);
    r = await req('POST', '/api/auth/bind', { phone: '13800000004', password: 'pass1234' }, HOld);
    check('bind twice -> 400', r.status === 400 && r.data.error === 'already_bound', r.data.error);
    r = await req('POST', '/api/users', { nickname: '老用户2' });
    const HOld2 = { 'X-User-Key': r.data.user_key };
    r = await req('POST', '/api/auth/bind', { phone: '13800000003', password: 'pass1234' }, HOld2);
    check('bind phone taken by other -> 409', r.status === 409 && r.data.error === 'phone_taken', r.data.error);

    // ---- 学科分享码 ----
    r = await req('POST', '/api/auth/register', { nickname: '同学B', phone: '13800000012', password: 'pass1234' });
    const keyB = r.data.user_key;
    const HB = { 'X-User-Key': keyB };
    r = await req('POST', '/api/auth/register', { nickname: '同学C', phone: '13800000013', password: 'pass1234' });
    const keyC = r.data.user_key;
    const HC = { 'X-User-Key': keyC };
    r = await req('POST', '/api/library/nope/share', {}, HA);
    check('share unknown subject -> 404', r.status === 404 && r.data.error === 'subject_not_found', r.data.error);
    r = await req('POST', '/api/library/immunology/share', {}, HA);
    check('share immunology -> 201 code', r.status === 201 && /^[A-Z2-9]{8}$/.test(r.data.code) && r.data.subject_name === '免疫学', r.data.code);
    const code1 = r.data.code;
    r = await req('POST', '/api/library/immunology/share', {}, HA);
    check('share again returns same code', r.status === 200 && r.data.existed === true && r.data.code === code1, r.data.code);
    r = await req('GET', '/api/library/shares', undefined, HA);
    check('my shares list', r.status === 200 && r.data.shares.length === 1 && r.data.shares[0].status === 'active' && r.data.shares[0].redeemed_count === 0, r.data.shares);
    r = await req('POST', '/api/share/redeem', { code: 'ZZZZZZZZ' }, HB);
    check('redeem bad code -> 404', r.status === 404 && r.data.error === 'invalid_code', r.data.error);
    r = await req('POST', '/api/share/redeem', { code: code1.toLowerCase() }, HB);
    check('redeem ok (case-insensitive)', r.status === 201 && r.data.subject.name === '免疫学' && r.data.subject.chapters.length === 20 && r.data.questions === 42 && r.data.key_points === 98, { ch: r.data.subject && r.data.subject.chapters.length, q: r.data.questions });
    const sharedId = r.data.subject.id;
    check('shared copy has new id', sharedId !== 'immunology' && sharedId.startsWith('shared-immunology-'), sharedId);
    r = await req('GET', '/api/me/settings', undefined, HB);
    check('redeemed subject in B settings', r.status === 200 && (r.data.settings.customSubjects || []).some((s) => s.id === sharedId), (r.data.settings.customSubjects || []).length);
    r = await req('POST', '/api/share/redeem', { code: code1 }, HB);
    check('redeem twice idempotent', r.status === 200 && r.data.already === true, r.data.already);
    r = await req('GET', '/api/me/settings', undefined, HB);
    check('no duplicate copy after re-redeem', (r.data.settings.customSubjects || []).filter((s) => s.shared_from === 'immunology').length === 1, (r.data.settings.customSubjects || []).length);
    r = await req('GET', '/api/library/shares', undefined, HA);
    check('redeemed_count is 1', r.data.shares[0].redeemed_count === 1, r.data.shares[0].redeemed_count);
    r = await req('POST', '/api/library/shares/' + code1 + '/revoke', {}, HB);
    check('revoke by non-owner -> 403', r.status === 403 && r.data.error === 'not_owner', r.data.error);
    r = await req('POST', '/api/library/shares/' + code1 + '/revoke', {}, HA);
    check('revoke by owner ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('POST', '/api/auth/register', { nickname: '同学D', phone: '13800000014', password: 'pass1234' });
    const HD = { 'X-User-Key': r.data.user_key };
    r = await req('POST', '/api/share/redeem', { code: code1 }, HD);
    check('redeem revoked code -> 410', r.status === 410 && r.data.error === 'code_revoked', r.data.error);
    r = await req('POST', '/api/library/immunology/share', { force_new: true }, HA);
    check('force_new reissue', r.status === 201 && r.data.code !== code1, r.data.code);
    const code2 = r.data.code;
    r = await req('POST', '/api/share/redeem', { code: code2 }, HD);
    check('redeem new code ok', r.status === 201 && r.data.subject.name === '免疫学', r.data.subject && r.data.subject.name);
    r = await req('GET', '/api/library', undefined, HA);
    check('library unchanged after share/redeem', r.data.subjects.length === 8 && r.data.subjects.reduce((n, s) => n + s.question_count, 0) === 401, r.data.subjects.length);
    r = await req('POST', '/api/share/redeem', {}, HB);
    check('redeem empty code -> 400', r.status === 400 && r.data.error === 'bad_code', r.data.error);

    // ---- 账号找回（恢复码）----
    const RC_RE = /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;
    r = await req('POST', '/api/auth/register', { nickname: '找回同学', phone: '13800000021', password: 'pass1234' });
    check('register returns recovery code', r.status === 201 && RC_RE.test(r.data.recovery_code || ''), r.data.recovery_code);
    const recCode1 = r.data.recovery_code;
    const keyR = r.data.user_key;
    const HR = { 'X-User-Key': keyR };
    r = await req('POST', '/api/auth/login', { phone: '13800000021', password: 'pass1234' });
    check('login before recover ok', r.status === 200 && r.data.user_key === keyR, r.status);
    r = await req('POST', '/api/auth/recover', { phone: '13800000021', recovery_code: 'AAAA-AAAA-AAAA-AAAA', new_password: 'newpass99' });
    check('recover wrong code -> 401', r.status === 401 && r.data.error === 'invalid_recovery', r.data.error);
    r = await req('POST', '/api/auth/recover', { phone: '13800000021', recovery_code: recCode1, new_password: 'newpass99' });
    check('recover ok returns key + new code', r.status === 200 && r.data.user_key === keyR && RC_RE.test(r.data.recovery_code || '') && r.data.recovery_code !== recCode1, r.data.recovery_code);
    const recCode2 = r.data.recovery_code;
    r = await req('POST', '/api/auth/login', { phone: '13800000021', password: 'pass1234' });
    check('old password dead after recover', r.status === 401, r.status);
    r = await req('POST', '/api/auth/login', { phone: '13800000021', password: 'newpass99' });
    check('new password works after recover', r.status === 200 && r.data.user_key === keyR, r.status);
    r = await req('POST', '/api/auth/recover', { phone: '13800000021', recovery_code: recCode1, new_password: 'otherpass99' });
    check('used recovery code dead -> 401', r.status === 401 && r.data.error === 'invalid_recovery', r.data.error);
    r = await req('POST', '/api/auth/recovery-code', {}, HR);
    check('regenerate recovery code', r.status === 200 && RC_RE.test(r.data.recovery_code || '') && r.data.recovery_code !== recCode2, r.data.recovery_code);
    const recCode3 = r.data.recovery_code;
    r = await req('POST', '/api/auth/recover', { phone: '13800000021', recovery_code: recCode2, new_password: 'otherpass99' });
    check('pre-regenerate code dead -> 401', r.status === 401, r.status);
    r = await req('POST', '/api/auth/change-password', { current_password: 'wrongpass', new_password: 'changed99' }, HR);
    check('change password wrong current -> 401', r.status === 401 && r.data.error === 'invalid_credentials', r.data.error);
    r = await req('POST', '/api/auth/change-password', { current_password: 'newpass99', new_password: 'changed99' }, HR);
    check('change password ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('POST', '/api/auth/login', { phone: '13800000021', password: 'changed99' });
    check('login with changed password ok', r.status === 200 && r.data.user_key === keyR, r.status);
    // 找回限流：专用号连续错 5 次后锁 15 分钟
    await req('POST', '/api/auth/register', { nickname: '找回限流号', phone: '13800000022', password: 'pass1234' });
    for (let i = 0; i < 5; i++) {
      r = await req('POST', '/api/auth/recover', { phone: '13800000022', recovery_code: 'AAAA-AAAA-AAAA-AAAA', new_password: 'newpass99' });
      check('recover lockout attempt ' + (i + 1) + (i < 4 ? ' -> 401' : ' -> 429'), i < 4 ? r.status === 401 : r.status === 429, r.status);
    }
    r = await req('POST', '/api/auth/recover', { phone: '13800000022', recovery_code: 'AAAA-AAAA-AAAA-AAAA', new_password: 'newpass99' });
    check('recover lockout 6th -> 429', r.status === 429 && r.data.error === 'too_many_attempts', r.data.error);

    // ---- 管理员 ----
    const ADMIN_CODE = 'TESTADMNSETUPCDE23456789';
    r = await req('GET', '/api/admin/status');
    check('admin status not setup', r.status === 200 && r.data.setup === false, r.data);
    r = await req('POST', '/api/admin/setup', { code: 'AAAAAAAAAAAAAAAAAAAAAAAA', password: 'adminpass99' });
    check('admin setup wrong code -> 401', r.status === 401 && r.data.error === 'invalid_setup_code', r.data.error);
    r = await req('POST', '/api/admin/setup', { code: ADMIN_CODE, password: 'short' });
    check('admin setup short password -> 400', r.status === 400 && r.data.error === 'bad_password', r.data.error);
    r = await req('POST', '/api/admin/setup', { code: ADMIN_CODE, password: 'adminpass99' });
    check('admin setup ok', r.status === 201 && r.data.admin_token, r.data.ok);
    const adminToken = r.data.admin_token;
    const HADM = { 'X-Admin-Key': adminToken };
    r = await req('POST', '/api/admin/setup', { code: ADMIN_CODE, password: 'adminpass99' });
    check('admin setup twice -> 403', r.status === 403 && r.data.error === 'admin_exists', r.data.error);
    r = await req('GET', '/api/admin/status');
    check('admin status setup true', r.status === 200 && r.data.setup === true, r.data);
    r = await req('GET', '/api/admin/users');
    check('admin users no token -> 401', r.status === 401, r.status);
    r = await req('GET', '/api/admin/users', undefined, { 'X-Admin-Key': 'bad-token' });
    check('admin users bad token -> 401', r.status === 401, r.status);
    r = await req('GET', '/api/admin/users', undefined, HADM);
    check('admin users list', r.status === 200 && Array.isArray(r.data.users) && r.data.total === r.data.users.length, r.data.total);
    const leak = JSON.stringify(r.data);
    check('admin users list leaks nothing', !leak.includes('password_hash') && !leak.includes('recovery_code_hash') && !leak.includes('user_key'), 'leak?');
    const rowA = r.data.users.find((u) => u.login_name === '13800000001');
    check('admin user row shape', !!rowA && typeof rowA.id === 'number' && rowA.nickname === '账号同学' && rowA.has_recovery_code === true && rowA.counts && typeof rowA.counts.materials === 'number', rowA);
    r = await req('GET', '/api/admin/stats', undefined, HADM);
    check('admin stats', r.status === 200 && typeof r.data.users === 'number' && typeof r.data.locked_users === 'number' && typeof r.data.materials === 'number', r.data);
    // 解锁：先把一个号锁了，再由管理员解开
    await req('POST', '/api/auth/register', { nickname: '待解锁', phone: '13800000023', password: 'pass1234' });
    for (let i = 0; i < 5; i++) await req('POST', '/api/auth/login', { phone: '13800000023', password: 'wrongpass' });
    r = await req('POST', '/api/auth/login', { phone: '13800000023', password: 'pass1234' });
    check('user locked before unlock', r.status === 429, r.status);
    r = await req('GET', '/api/admin/users', undefined, HADM);
    const rowLocked = r.data.users.find((u) => u.login_name === '13800000023');
    check('locked row shows locked_until', !!rowLocked && !!rowLocked.locked_until && rowLocked.failed_attempts === 5, rowLocked);
    r = await req('POST', '/api/admin/users/' + rowLocked.id + '/unlock', {}, HADM);
    check('admin unlock ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('POST', '/api/auth/login', { phone: '13800000023', password: 'pass1234' });
    check('login works after unlock', r.status === 200, r.status);
    // 管理员重设密码（同学 C）
    r = await req('GET', '/api/admin/users', undefined, HADM);
    const rowC = r.data.users.find((u) => u.login_name === '13800000013');
    r = await req('POST', '/api/admin/users/' + rowC.id + '/reset-password', { new_password: 'newpass99' }, HADM);
    check('admin reset password ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('POST', '/api/auth/login', { phone: '13800000013', password: 'pass1234' });
    check('old password dead after admin reset', r.status === 401, r.status);
    r = await req('POST', '/api/auth/login', { phone: '13800000013', password: 'newpass99' });
    check('new password works after admin reset', r.status === 200, r.status);
    // 管理员发恢复码（同学 B）并用它找回
    r = await req('GET', '/api/admin/users', undefined, HADM);
    const rowB = r.data.users.find((u) => u.login_name === '13800000012');
    r = await req('POST', '/api/admin/users/' + rowB.id + '/recovery-code', {}, HADM);
    check('admin issue recovery code', r.status === 200 && RC_RE.test(r.data.recovery_code || ''), r.data.recovery_code);
    r = await req('POST', '/api/auth/recover', { phone: '13800000012', recovery_code: r.data.recovery_code, new_password: 'bpass9999' });
    check('recover with admin-issued code ok', r.status === 200 && r.data.user_key === keyB, r.status);
    r = await req('POST', '/api/auth/login', { phone: '13800000012', password: 'bpass9999' });
    check('login with admin-recovered password ok', r.status === 200, r.status);
    // 删账号：数据一起清掉
    r = await req('POST', '/api/auth/register', { nickname: '待删除', phone: '13800000024', password: 'pass1234' });
    const keyDel = r.data.user_key;
    const HDel = { 'X-User-Key': keyDel };
    await req('PUT', '/api/me/progress', { items: [{ subject_id: 'immunology', chapter_id: 'imm-01', done: true }] }, HDel);
    await req('POST', '/api/me/materials', { title: '删前笔记', kind: 'note', content: 'x' }, HDel);
    r = await req('GET', '/api/admin/users', undefined, HADM);
    const totalBefore = r.data.total;
    const rowDel = r.data.users.find((u) => u.login_name === '13800000024');
    check('to-delete row has data', !!rowDel && rowDel.counts.progress === 1 && rowDel.counts.materials === 1, rowDel);
    r = await req('DELETE', '/api/admin/users/' + rowDel.id, undefined, HADM);
    check('admin delete ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/me', undefined, HDel);
    check('deleted user key dead -> 401', r.status === 401, r.status);
    r = await req('GET', '/api/admin/users', undefined, HADM);
    check('total decreased after delete', r.data.total === totalBefore - 1 && !r.data.users.some((u) => u.login_name === '13800000024'), r.data.total);
    // 管理员登录 / 退出
    r = await req('POST', '/api/admin/login', { password: 'wrongpass' });
    check('admin login wrong -> 401', r.status === 401 && r.data.error === 'invalid_credentials', r.data.error);
    r = await req('POST', '/api/admin/login', { password: 'adminpass99' });
    check('admin login ok', r.status === 200 && r.data.admin_token, r.data.ok);
    const adminToken2 = r.data.admin_token;
    r = await req('POST', '/api/admin/logout', {}, { 'X-Admin-Key': adminToken2 });
    check('admin logout ok', r.status === 200 && r.data.ok === true, r.data);
    r = await req('GET', '/api/admin/users', undefined, { 'X-Admin-Key': adminToken2 });
    check('logged-out token dead -> 401', r.status === 401, r.status);
    // 管理员登录限流放最后（全局锁，锁了之后同进程没法再登录）
    for (let i = 0; i < 5; i++) {
      r = await req('POST', '/api/admin/login', { password: 'wrongpass' });
      check('admin login lockout attempt ' + (i + 1) + (i < 4 ? ' -> 401' : ' -> 429'), i < 4 ? r.status === 401 : r.status === 429, r.status);
    }
    r = await req('POST', '/api/admin/login', { password: 'adminpass99' });
    check('admin locked even with right password -> 429', r.status === 429, r.status);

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
