# 期末复习网站 · 云端后端（Render 免费版）

轻量 REST API：Node.js + Express + PostgreSQL。公共库只读共享，个人数据按 `user_key` 隔离。
公开版网站（静态站）调它存取数据；后端休眠或断网时网站先用浏览器 localStorage 记着，恢复后同步。

## 目录
- `server.js`：全部接口（见 `API.md`）
- `data/ziliao-ku.json`、`data/gong-gong-ku.json`：公共库内容副本（只读；原件在 `~/workspace/fu-xi-ziliao-ku/`，不要改）
- `render.yaml`：Render Blueprint（一键建免费 Web Service + 免费 PostgreSQL）
- `API.md`：接口文档（给公开版网站用）
- `test.js`：本地测试（内存数据库，不连真实 Postgres）
- `test-chaoxing.js`：学习通章节解析测试（按用户实测的真实返回结构做夹具：根 data、班级对象字段、嵌套章节数组）
- `test-page.js`：公开版静态页冒烟测试（最小 DOM 垫片 + mock 后端，跑起整页逻辑断言关键渲染）

## 部署步骤（需在浏览器里登录 Render 面板操作，账号 f1077800672@gmail.com，免费版）
1. 把本目录推到一个 GitHub 仓库（公开或私有都行；Render 免费版可连私有库）。
   `cd ~/workspace/fu-xi-backend && git init && git add . && git commit -m "fu-xi backend v1" && git remote add origin <仓库地址> && git push -u origin main`
2. 打开 Render 面板 → New → Blueprint → 选这个仓库 → Apply。Render 会按 `render.yaml` 建好：
   - Web Service `fu-xi-backend`（Free 计划）
   - PostgreSQL `fu-xi-db`（Free 计划）
   - 自动把 `DATABASE_URL` 配给 Web Service。
   也可以手动建：New → Web Service（连仓库，Build `npm install`，Start `node server.js`，Free 计划，
   加环境变量 `DATABASE_URL` 指向新建的免费 PostgreSQL），效果一样。
3. 等部署完成，记下 Web Service 的地址（形如 `https://fu-xi-backend.onrender.com`）。
   打开它应看到状态页；打开 `<地址>/health` 应返回 `{"ok":true,"db":"connected",...}`；
   打开 `<地址>/api/library` 应返回 8 科列表。
4. 把这个地址填进公开版网站的设置（后端地址栏），网站就从本机模式切到云端模式。
   也可以告诉助手，由助手重建公开版时把地址写死进去。

## 免费版限制（Render 官方文档，2026-11-28 核实）
- **Web Service 免费版**：15 分钟没人访问会休眠，下次访问冷启动约 1 分钟（网站会先显示“后端唤醒中”再重试）；
  每月 750 免费实例小时，用完当月暂停。
- **PostgreSQL 免费版**：256MB、1GB 存储上限；**创建后 30 天过期，过期后 14 天宽限期可升级，之后删除数据库和数据，无备份。**
- **备份（必须做）**：每个用户在网站里点“一键导出备份”下载 JSON（调 `GET /api/me/export`），
  建议每周导一次、库过期前一定导出。导出的 JSON 可通过 `POST /api/me/import` 恢复到新库。
- 升级价格（仅作参考，现在不要买）：Web 服务常驻约 $7/月，数据库约 $6/月，合计约 $13/月。

## 本地测试
```
cd ~/workspace/fu-xi-backend
npm install
npm test        # 用内存数据库跑全接口（不连真实 Postgres）
USE_PG_MEM=1 node server.js   # 本机起服务（http://localhost:3000，个人接口可用）
```
