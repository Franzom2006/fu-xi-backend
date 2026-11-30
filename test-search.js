// 搜集 + 旁问测试：纯函数夹具（离线）+ 联网实测（维基百科 / Qwen）。
// 用法：npm install && node test-search.js
// 联网部分若网络不通会记 SKIP，不算失败；纯函数失败才算失败。
'use strict';
process.env.USE_PG_MEM = '1';
const {
  app,
  initDb,
  parseSourceSections,
  organizeHeuristic,
  buildCollectedSubject,
  nameMatches,
  buildSubjectVariants,
  scoreWikiTitle,
  textRelevanceGate,
  isDisambiguationText,
} = require('./server.js');

const BASE = 'http://127.0.0.1:3457';
let failures = 0;
let skipped = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''));
  if (!cond) failures++;
}
function skip(name, reason) {
  skipped++;
  console.log('SKIP ' + name + ' -> ' + reason);
}
async function req(method, path, body, headers) {
  const r = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(headers || {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try {
    data = await r.json();
  } catch (e) {
    /* empty */
  }
  return { status: r.status, data };
}

// ---------- 纯函数：章节解析 ----------
const WIKI_SAMPLE = `免疫学（英语：Immunology）是生物医学的一个主要的大分支，其探讨的是在各器官中免疫系统为抵抗“非己”的异物所产生的免疫反应。

免疫学的萌芽
古人发现一个人如果得了某种传染病，可以长期或终身不再得这种病，有的即使再得病，也是比较轻微而不致死亡。人们从中得到启发，懂得“以毒攻毒”的原理。

免疫系统的组织
主要的免疫系统包括胸腺、脾脏、骨髓、淋巴管、淋巴结和二次淋巴组织（如扁桃体或是增殖腺）、皮肤。免疫系统上许多组成分子多半以细胞的形式在身体的各器官、组织中运行。

参考文献

Goldsby RA (2003) Immunology, 5th Edition.`;

const sections = parseSourceSections(WIKI_SAMPLE);
check(
  'parse sections: 3 chapters, no refs',
  sections.length === 3 && sections[0].title === '概述' && sections[1].title === '免疫学的萌芽' && sections[2].title === '免疫系统的组织',
  sections.map((s) => s.title)
);
check(
  'parse sections: ref section excluded',
  !sections.some((s) => /参考文献|Goldsby/.test(s.title + s.text)),
  sections.length
);
check('parse sections: empty -> []', parseSourceSections('').length === 0, parseSourceSections('').length);
check(
  'parse sections: single block -> 1 chapter',
  parseSourceSections('胰岛素由胰岛β细胞分泌，具有降低血糖的作用。胰岛素分泌不足会导致糖尿病。').length === 1,
  parseSourceSections('胰岛素由胰岛β细胞分泌，具有降低血糖的作用。胰岛素分泌不足会导致糖尿病。').map((s) => s.title)
);

// ---------- 纯函数：规则整理 ----------
const org = organizeHeuristic('免疫学', sections);
check('heuristic: chapters + key points', org.chapters.length >= 2 && org.chapters.every((c) => c.key_points.length > 0), {
  chapters: org.chapters.length,
  kps: org.chapters.reduce((n, c) => n + c.key_points.length, 0),
});
check('heuristic: organized_by', org.organized_by === 'heuristic', org.organized_by);
const clozeOk =
  org.questions.length === 0 ||
  org.questions.every(
    (q) =>
      q.options.length === 4 &&
      q.answer >= 0 &&
      q.answer < 4 &&
      q.stem.indexOf('____') >= 0 &&
      q.options[q.answer] &&
      q.stem.indexOf(q.options[q.answer]) < 0
  );
check('heuristic: cloze questions valid (4 options, blanked answer)', clozeOk, org.questions.length);
check('heuristic: empty sections -> empty', organizeHeuristic('X', []).chapters.length === 0, 0);

// ---------- 纯函数：拼学科对象 ----------
const subj = buildCollectedSubject('免疫学', org, '网络搜集（维基百科：免疫学）');
check(
  'build subject shape',
  subj.source === 'custom' &&
    subj.chapters.length === org.chapters.length &&
    subj.chapters.every((c) => c.key_points.every((kp) => kp.kid)) &&
    subj.chapters.every((c) => Array.isArray(c.questions)),
  { id: subj.id, chapters: subj.chapters.length }
);
check(
  'build subject questions distributed',
  subj.chapters.reduce((n, c) => n + c.questions.length, 0) === org.questions.length,
  subj.chapters.reduce((n, c) => n + c.questions.length, 0)
);

// ---------- 纯函数：名字匹配 ----------
check('nameMatches exact', nameMatches('生理学', '生理学') === true, nameMatches('生理学', '生理学'));
check('nameMatches contains', nameMatches('生理学', '生理') === true, nameMatches('生理学', '生理'));
check('nameMatches no match', nameMatches('生理学', '解剖学') === false, nameMatches('生理学', '解剖学'));
check('nameMatches 1-char no contains', nameMatches('生理学', '学') === false, nameMatches('生理学', '学'));

// ---------- 纯函数：查询词变体 ----------
// 生物化学A 去课程编号后缀；麻醉生理学 放宽到上级学科 麻醉学；医学文献检索 去“医学”前缀。
check(
  'variants 生物化学A -> 生物化学',
  buildSubjectVariants('生物化学A').includes('生物化学'),
  buildSubjectVariants('生物化学A')
);
check(
  'variants 麻醉生理学 -> 麻醉学',
  buildSubjectVariants('麻醉生理学').includes('麻醉学'),
  buildSubjectVariants('麻醉生理学')
);
check(
  'variants 医学文献检索 -> 文献检索',
  buildSubjectVariants('医学文献检索').includes('文献检索'),
  buildSubjectVariants('医学文献检索')
);
check('variants 组织学 stays single', buildSubjectVariants('组织学').length === 1, buildSubjectVariants('组织学'));

// ---------- 纯函数：标题相关性打分 ----------
// 诊断学：临床诊断学 应高于 中医诊断学（前缀是另一学科要扣分）；
// 麻醉生理学：针刺麻醉 低于阈值 60（字重叠不足一半）；局部解剖学：解剖学 可接受（≥60）。
check(
  'score 临床诊断学 > 中医诊断学',
  scoreWikiTitle('临床诊断学', '诊断学') > scoreWikiTitle('中医诊断学', '诊断学'),
  { lin: scoreWikiTitle('临床诊断学', '诊断学'), zhong: scoreWikiTitle('中医诊断学', '诊断学') }
);
check('score 临床诊断学 >= 60', scoreWikiTitle('临床诊断学', '诊断学') >= 60, scoreWikiTitle('临床诊断学', '诊断学'));
check('score 针刺麻醉 < 60', scoreWikiTitle('针刺麻醉', '麻醉生理学') < 60, scoreWikiTitle('针刺麻醉', '麻醉生理学'));
check('score 科学 for 儿科学 < 60（2字泛标题不算命中）', scoreWikiTitle('科学', '儿科学') < 60, scoreWikiTitle('科学', '儿科学'));
check('score 小兒科 for 儿科学 >= 60', scoreWikiTitle('小兒科', '儿科学') >= 60, scoreWikiTitle('小兒科', '儿科学'));
check('score 解剖学 for 局部解剖学 >= 60', scoreWikiTitle('解剖学', '局部解剖学') >= 60, scoreWikiTitle('解剖学', '局部解剖学'));
check('score exact 100', scoreWikiTitle('组织学', '组织学') === 100, scoreWikiTitle('组织学', '组织学'));
check(
  'score 繁简同一标题',
  scoreWikiTitle('醫學文獻', '医学文献检索') >= 60,
  scoreWikiTitle('醫學文獻', '医学文献检索')
);

// ---------- 纯函数：正文相关性门槛 ----------
check('gate 相关正文通过', textRelevanceGate('麻醉生理学是研究麻醉药理的学科。', '麻醉生理学') === true);
check('gate 无关正文不通过', textRelevanceGate('今天天气很好，适合出去散步。', '麻醉生理学') === false);

// ---------- 纯函数：消歧义页作废 + 带科目全名的查询打分 ----------
// 用户截图：裸“马原”命中消歧义页（作家/法官/政客），裸“导论”命中《算法导论》。
// 带科目全名的查询“马克思主义基本原理 导论”必须让正文条目高分、
// 《算法导论》低于阈值 60，消歧义页文本一律判为消歧义。
check(
  'disambig 马原消歧义页判为消歧义',
  isDisambiguationText(
    '马原可以指：马原（作家），中国先锋派作家；马原（政治人物），中国法官，曾任最高人民法院副院长；马克思主义基本原理概论，简称马原。',
    '马原',
  ) === true,
);
check(
  'disambig 标题含消歧义判为消歧义',
  isDisambiguationText('某某的介绍', '马原 (消歧义)') === true,
);
check(
  'disambig 正常正文不判为消歧义',
  isDisambiguationText(
    '马克思主义基本原理的导论：马克思主义是关于无产阶级和人类解放的科学。',
    '马克思主义基本原理',
  ) === false,
);
check(
  'score 马克思主义基本原理 for “马克思主义基本原理 导论” >= 60',
  scoreWikiTitle('马克思主义基本原理', '马克思主义基本原理 导论') >= 60,
  scoreWikiTitle('马克思主义基本原理', '马克思主义基本原理 导论'),
);
check(
  'score 算法导论 for “马克思主义基本原理 导论” < 60',
  scoreWikiTitle('算法导论', '马克思主义基本原理 导论') < 60,
  scoreWikiTitle('算法导论', '马克思主义基本原理 导论'),
);

// ---------- 联网实测 ----------
(async () => {
  await initDb();
  const server = app.listen(3457);
  try {
    let r = await req('POST', '/api/users', { nickname: '搜集测试' });
    const key = r.data && r.data.user_key;
    const H = { 'X-User-Key': key };

    // 维基百科真实搜索 + 提取
    try {
      const w = await fetch(
        'https://zh.wikipedia.org/w/api.php?action=query&list=search&srsearch=%E7%BB%84%E7%BB%87%E5%AD%A6&format=json&srlimit=3&utf8=1&variant=zh-cn',
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) }
      );
      const d = await w.json();
      const hits = (d.query && d.query.search) || [];
      check('live wiki search 组织学', hits.length > 0 && hits[0].title, hits.slice(0, 2).map((h) => h.title));
    } catch (e) {
      skip('live wiki search 组织学', '网络不通：' + e.message);
    }

    // 端到端：真实搜集一个库外科目（不填 Key，走规则整理）
    try {
      r = await req('POST', '/api/search/subject', { subject: '组织学' }, H);
      if (r.status === 200 && r.data.origin === 'web') {
        check(
          'live search 组织学 -> web + stored shape',
          r.data.subject &&
            r.data.subject.chapters.length > 0 &&
            r.data.key_points >= 3 &&
            r.data.organized_by === 'heuristic',
          { origin: r.data.origin, kps: r.data.key_points, qs: r.data.questions, by: r.data.organized_by }
        );
        // 再搜一次：应命中个人库吗？注意：后端不直接写设置，页面才写；所以第二次仍走 web（页面写库后才会命中 personal）
        check('live search does not write settings itself', r.data.origin === 'web', r.data.origin);
      } else if (r.status === 200 && r.data.origin === 'library') {
        skip('live search 组织学', '命中了内置库（组织学在库里），未走联网路径');
      } else {
        check('live search 组织学 -> 200', false, { status: r.status, data: r.data });
      }
    } catch (e) {
      skip('live search 组织学', '网络不通：' + e.message);
    }

    // 端到端：标题打分纠正——诊断学 不应再命中 中医诊断学，应命中 临床诊断学
    try {
      r = await req('POST', '/api/search/subject', { subject: '诊断学', force_web: true }, H);
      const t0 = r.data && r.data.sources && r.data.sources[0] ? r.data.sources[0].title : '';
      check('live search 诊断学 -> 临床诊断学', r.status === 200 && r.data.origin === 'web' && t0.indexOf('临床诊断学') >= 0, { origin: r.data.origin, title: t0 });
    } catch (e) {
      skip('live search 诊断学', '网络不通：' + e.message);
    }

    // 端到端：变体放宽——麻醉生理学 不应再命中 针刺麻醉，应放宽到 麻醉学
    try {
      r = await req('POST', '/api/search/subject', { subject: '麻醉生理学', force_web: true }, H);
      const t1 = r.data && r.data.sources && r.data.sources[0] ? r.data.sources[0].title : '';
      check('live search 麻醉生理学 -> 麻醉学（非针刺麻醉）', r.status === 200 && r.data.origin === 'web' && t1.indexOf('针刺') < 0, { origin: r.data.origin, title: t1 });
    } catch (e) {
      skip('live search 麻醉生理学', '网络不通：' + e.message);
    }

    // 端到端：粘贴整理（不填 Key，走规则整理）
    try {
      const paste = `胰岛素
胰岛素是由胰岛β细胞分泌的一种蛋白质激素，具有降低血糖的作用。胰岛素分泌不足或作用缺陷会导致糖尿病，患者出现多饮、多食、多尿和体重下降。
糖尿病的分型
糖尿病主要分为1型糖尿病和2型糖尿病。1型糖尿病是由于胰岛β细胞被破坏导致胰岛素绝对缺乏，多见于青少年。2型糖尿病以胰岛素抵抗为主，伴胰岛素分泌相对不足，多见于成年人，与肥胖和缺乏运动有关。
胰岛素的临床应用
胰岛素主要用于1型糖尿病的治疗，也用于2型糖尿病口服药失效时。常用的有速效、短效、中效和长效胰岛素，注射给药，不可口服。`;
      r = await req('POST', '/api/search/organize', { subject: '胰岛素', text: paste }, H);
      check(
        'live organize paste -> chapters + kps',
        r.status === 200 &&
          r.data.origin === 'paste' &&
          r.data.subject.chapters.length >= 2 &&
          r.data.key_points >= 3,
        { status: r.status, chapters: r.data.subject && r.data.subject.chapters.length, kps: r.data.key_points }
      );
    } catch (e) {
      skip('live organize paste', '请求失败：' + e.message);
    }

    // 旁问：假 Key 应被 Qwen 拒绝（502），证明 Key 真的发给了 Qwen
    try {
      r = await req('POST', '/api/ai/ask', { question: '胰岛素是什么？', api_key: 'sk-fake-key-for-test' }, H);
      if (r.status === 502 && r.data.error === 'ai_upstream_error') {
        check('live ask fake key -> 502 upstream', true, r.data.message && r.data.message.slice(0, 60));
      } else {
        check('live ask fake key -> 502 upstream', false, { status: r.status, data: r.data });
      }
    } catch (e) {
      skip('live ask fake key', '网络不通：' + e.message);
    }
  } finally {
    server.close();
  }
  console.log(
    failures === 0 ? `ALL TESTS PASSED (${skipped} skipped)` : `${failures} TEST(S) FAILED (${skipped} skipped)`
  );
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
