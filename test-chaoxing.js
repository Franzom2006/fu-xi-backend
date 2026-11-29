// 学习通章节解析测试：按用户实测的真实返回结构做夹具。
// 真实结构：章节接口 200，根 data；班级对象字段 allowdownload、chatid、name、information、
// id、state、bbsid、classscore、isstart、discuss，cpi 有。章节嵌在班级对象里的章节数组中。
// 用法：node test-chaoxing.js
'use strict';
const { cxExtractChapters } = require('./server.js');

let failures = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (ok ? '' : ' -> got ' + JSON.stringify(got) + ' want ' + JSON.stringify(want)));
  if (!ok) failures++;
}

// F1：根 data 是班级对象（用户给的字段全有），章节在 knowledges 里，带嵌套子章节。
// 班级自身的 name 是课程名，不能当成章节。
const f1 = JSON.stringify({
  result: 1,
  data: {
    id: 123456, name: '免疫学', chatid: 'abc123', bbsid: 'bbs1', cpi: '999',
    state: 1, isstart: true, allowdownload: 1, information: '2025级', classscore: 0, discuss: 1,
    knowledges: [
      { id: 1, name: '第一章 绪论', knowledges: [
        { id: 11, name: '第一节 免疫学概述' },
        { id: 12, name: '第二节 免疫系统组成' },
      ] },
      { id: 2, name: '第二章 抗原' },
      { id: 3, name: '第三章 免疫球蛋白' },
    ],
  },
});
check('F1 班级对象+knowledges 嵌套（课程名不进章节）',
  cxExtractChapters(f1),
  ['第一章 绪论', '第一节 免疫学概述', '第二节 免疫系统组成', '第二章 抗原', '第三章 免疫球蛋白']);

// F2：根 data 是班级数组，每门带 chapterList，条目用 chapterName。
const f2 = JSON.stringify({
  data: [
    { id: 1, name: '生物化学', chatid: 'c1', bbsid: 'b1', cpi: '111', state: 1, isstart: true, allowdownload: 1, information: '', classscore: 0, discuss: 0,
      chapterList: [{ chapterName: '第一章 绪论' }, { chapterName: '第二章 蛋白质' }] },
    { id: 2, name: '解剖学', chatid: 'c2', bbsid: 'b2', cpi: '222', state: 1, isstart: true, allowdownload: 1, information: '', classscore: 0, discuss: 0,
      chapterList: [{ chapterName: '第一章 运动系统' }] },
  ],
});
check('F2 data 数组+chapterList', cxExtractChapters(f2), ['第一章 绪论', '第二章 蛋白质', '第一章 运动系统']);

// F3：HTML 课程页（老路径，正则兜底）。
const f3 = '<html><script>var data={"chapterName":"第一章 绪论","knowledgeName":"第一节 概念"};</script></html>';
check('F3 HTML 正则兜底', cxExtractChapters(f3), ['第一章 绪论', '第一节 概念']);

// F4：班级对象里没有章节数组 → 空（同步应提示未能解析到章节，而不是乱抓课程名）。
const f4 = JSON.stringify({
  data: { id: 1, name: '免疫学', chatid: 'c', bbsid: 'b', cpi: '1', state: 1, isstart: true, allowdownload: 1, information: '', classscore: 0, discuss: 0 },
});
check('F4 无章节数组返回空', cxExtractChapters(f4), []);

// F5：information 是 JSON 字符串，章节在里面。
const f5 = JSON.stringify({
  data: { id: 1, name: '生理学', chatid: 'c', bbsid: 'b', cpi: '1', state: 1, isstart: true, allowdownload: 1, classscore: 0, discuss: 0,
    information: JSON.stringify({ knowledges: [{ name: '第一章 绪论' }, { name: '第二章 细胞' }] }) },
});
check('F5 information JSON 字符串', cxExtractChapters(f5), ['第一章 绪论', '第二章 细胞']);

// F6：章节在 content.knowledges 下，条目用 label，子节点在 children 里。
const f6 = JSON.stringify({
  data: { id: 1, name: '药理学', chatid: 'c', bbsid: 'b', cpi: '1', state: 1, isstart: true, allowdownload: 1, information: '', classscore: 0, discuss: 0,
    content: { knowledges: [
      { id: 1, label: '第一章 总论', children: [{ id: 11, label: '第一节 药物作用' }] },
      { id: 2, label: '第二章 传出神经系统药' },
    ] } },
});
check('F6 content.knowledges + label/children', cxExtractChapters(f6), ['第一章 总论', '第一节 药物作用', '第二章 传出神经系统药']);

// F7：空输入 → 空。
check('F7 空输入', cxExtractChapters(''), []);
// F8：knowledgeName 条目。
const f8 = JSON.stringify({ data: { knowledges: [{ knowledgeName: '第一章 绪论' }, { knowledgeName: '第二章 抗原' }] } });
check('F8 knowledgeName', cxExtractChapters(f8), ['第一章 绪论', '第二章 抗原']);
// F9：重复章节名去重。
const f9 = JSON.stringify({ data: { knowledges: [{ name: '第一章' }, { name: '第一章' }, { name: '第二章' }] } });
check('F9 去重', cxExtractChapters(f9), ['第一章', '第二章']);

console.log(failures === 0 ? 'ALL CHAOXING TESTS PASSED' : failures + ' TEST(S) FAILED');
process.exit(failures === 0 ? 0 : 1);
