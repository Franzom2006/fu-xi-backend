# 期末复习网站 · 云端后端 API（v1）

基础地址：部署后形如 `https://fu-xi-backend.onrender.com`（以 Render 面板显示的为准）。
公开版网站调这个地址；没配地址时网站只用浏览器 localStorage（本机模式）。

## 身份
v1 不做密码系统。首次使用调 `POST /api/users` 取昵称，服务端返回 `user_key`（UUID），
浏览器存进 localStorage；之后所有个人接口都带请求头 `X-User-Key: <user_key>`。
丢了 key = 丢了账号（可凭导出的备份 JSON 找回来，见导出接口）。

v2 加账号系统（一人一账号）：注册用昵称 + 手机号 + 密码，密码只存 bcrypt 哈希
（绝不存明文、不记日志）；登录成功返回该账号的 `user_key`，之后照旧带 `X-User-Key`。
老用户（只有昵称 + `user_key` 的）无需迁移，照旧用 key 访问，也可调
`POST /api/auth/bind` 给现有账号绑定手机号 + 密码。

## 公共库（只读）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ok, db, time}` |
| GET | `/` | 状态页 |
| GET | `/api/library` | 8 科列表（id、名字、考试日期、章节数、题数） |
| GET | `/api/library/:subjectId` | 某一科完整内容（章节、知识点、题）；每条知识点是 `{text, detail, summary}`（detail 3–6 句详细讲解，summary 一句话总结） |
| 其它方法 | `/api/library/*`、`/api/public/*` | 一律 403 `read_only`（个人数据写不进公共库，防污染） |

## 注册
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/users` | body `{nickname}`（必填，最多 50 字）→ `201 {user_key, nickname}`（v1 老方式，仍可用） |
| POST | `/api/auth/register` | 注册账号：body `{nickname, phone, password}` → `201 {user_key, nickname, login_name, recovery_code}`。手机号为 11 位大陆手机号，密码 6–64 位；手机号已注册过返回 `409 phone_taken`。`recovery_code` 是 16 位恢复码（分 4 组显示），只在注册这一次返回，页面要当场展示、让用户保存好；服务端只存它的 SHA-256 哈希 |
| POST | `/api/auth/login` | 登录：body `{phone, password}` → `200 {user_key, nickname, login_name}`。手机号或密码不对返回 `401 invalid_credentials`（不透露手机号是否注册过）；同一手机号连续输错 5 次锁 15 分钟，返回 `429 too_many_attempts` |
| POST | `/api/auth/recover` | 找回密码：body `{phone, recovery_code, new_password}` → `200 {ok, user_key, nickname, recovery_code}`（直接登录，并换发新恢复码，旧码作废）。恢复码错返回 `401 invalid_recovery`（不透露手机号是否注册过）；同一手机号连续错 5 次锁 15 分钟。没有短信找回，恢复码是唯一自助找回路；丢了恢复码又登不上去的账号没有自助找回办法，只能找管理员 |
| POST | `/api/auth/recovery-code` | 登录态下重新生成恢复码（需 `X-User-Key`）→ `200 {ok, recovery_code}`（明文只给这一次，旧码立即作废）。上线前已注册、没领过恢复码的用户，在账号页调这个领一个 |
| POST | `/api/auth/change-password` | 登录态下改密码（需 `X-User-Key`）：body `{current_password, new_password}` → `200 {ok}`。当前密码不对返回 `401 invalid_credentials`；新密码 6–64 位 |
| POST | `/api/auth/bind` | 给现有账号绑定手机号 + 密码（需 `X-User-Key`）：body `{phone, password}` → `200 {ok, login_name}`。已绑定过返回 `400 already_bound`；手机号被别的账号占了返回 `409 phone_taken`。绑定时如果该账号还没有恢复码，会补发一个并随返回给一次（`recovery_code` 字段） |

## 管理员（认领制）
管理员管账号，不看学习内容：列表只给昵称、手机号、注册时间、锁定状态和各类数据条数，不返回任何人的资料正文、错题详情、密码哈希、恢复码哈希和完整 `user_key`。认领码是 24 位（去掉易混字符），服务端只存它的 SHA-256 哈希，明文只在首次交付时人工转交；认领时设管理员密码（bcrypt，8–64 位）。管理员 token 是随机 UUID，只存哈希，有效期 7 天，之后所有管理接口带请求头 `X-Admin-Key: <token>`。认领连续错 5 次、管理员登录连续错 5 次都锁 15 分钟。
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/admin/status` | `{setup: boolean}`：管理员是否已认领 |
| POST | `/api/admin/setup` | 认领：body `{code, password}` → `201 {ok, admin_token}`。已认领过返回 `403 admin_exists`；认领码错返回 `401 invalid_setup_code` |
| POST | `/api/admin/login` | 管理员登录：body `{password}` → `200 {ok, admin_token}`。密码错返回 `401 invalid_credentials`；还没认领返回 `403 admin_not_setup` |
| POST | `/api/admin/logout` | 吊销当前 token → `200 {ok}` |
| GET | `/api/admin/stats` | `{users, locked_users, materials}` |
| GET | `/api/admin/users?limit&offset` | 用户列表（默认 50 条）：每行 `{id, nickname, login_name, created_at, locked_until, failed_attempts, has_recovery_code, counts: {materials, progress, wrong, shares}}`；`id` 是整数管理号，不是 `user_key` |
| POST | `/api/admin/users/:id/unlock` | 解锁（清锁定 + 失败次数）→ `200 {ok}` |
| POST | `/api/admin/users/:id/reset-password` | 管理员帮人重设密码：body `{new_password}`（6–64 位）→ `200 {ok}`，并清锁定。没绑定手机号的账号返回 `400 no_phone` |
| POST | `/api/admin/users/:id/recovery-code` | 给该用户发一个新恢复码 → `200 {ok, recovery_code}`（明文只给这一次） |
| DELETE | `/api/admin/users/:id` | 删账号及全部个人数据（进度、刷题、错题、资料、设置、分享码、学习通会话，事务内完成）→ `200 {ok}` |

## 学科分享码
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/library/:subjectId/share` | 生成分享码（需 `X-User-Key`）：把资料库里某一科（8 科，`subjectId` 如 `immunology`）生成一个 8 位分享码（随机、难猜，去掉易混字符）。每科每人默认一个有效的码，重复调用返回同一个；body `{force_new: true}` 时作废旧码、发新码（= 作废重发）。→ `201 {code, subject_id, subject_name}`；学科不存在 `404 subject_not_found` |
| GET | `/api/library/shares` | 我发过的分享码（需 `X-User-Key`）：`[{code, subject_id, subject_name, created_at, revoked_at, status: "active"/"revoked", redeemed_count}]` |
| POST | `/api/library/shares/:code/revoke` | 作废分享码（需 `X-User-Key`，只能作废自己发的）：→ `200 {ok}`；不是自己的码 `403 not_owner`；码不存在 `404 code_not_found` |
| POST | `/api/share/redeem` | 领取分享码（需 `X-User-Key`）：body `{code}` → 把整科（章节、知识点、题）复制一份进领取者的个人资料库（`settings.customSubjects`，与联网搜集入库同一位置），`201 {ok, subject, key_points, questions}`。领走的是副本：分享者原内容不受影响，领取者的副本归领取者所有（可正常刷题、做计划、导出备份）；副本写不进公共库。重复领取幂等返回 `{already: true}`，不重复复制。码不存在 `404 invalid_code`；已被作废 `410 code_revoked`；学科不在库里 `404 subject_not_found` |

分享码说明：码本身不含任何信息，只在服务端映射到学科 + 分享者；领取不校验领取者与分享者的关系，任何人拿到码都能领（码就是凭证，请只发给想分享的人）。

## AI 出题（千问，Key 由用户在页面上填）
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/ai/questions` | body `{subject_id, chapter_id?, count?, focus?, api_key}` → `{questions:[{id, type:"choice", stem, options, answer, explanation, source:"AI出题"}]}` |

Key 不走环境变量：用户在公开版设置页/AI 出题页填千问 API Key，Key 只存在用户自己浏览器里（localStorage），每次出题请求随请求发来；后端只当次使用、不存 Key。没有 Key 时返回 `400 qwen_key_missing`，并提示去页面填 Key（附教程链接 https://developer.aliyun.com/article/1760197）。调用千问失败返回 `502` 并写明原因，绝不假装成功。出题按人卫教材口径，以本章知识点为范围；`count` 1–10，默认 5。

## 输科目自动搜集 + 粘贴资料整理 + AI 旁问（千问，Key 由用户在页面上填）
| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/search/subject` | body `{subject, api_key?, force_web?}` → 按个人库 → 公共库 → 联网搜集的顺序返回。`origin` 为 `personal` / `library` / `web` / `none`；`match` 为 `exact`（同名）或 `related`（相关科，如搜“病理生理学”命中公共库《生理学》）；`subject` 为该科完整对象（章节、知识点、题）；`organized_by` 为 `qwen`（填了 Key 时 AI 整理）或 `heuristic`（没 Key 时规则整理：填空题挖空独立成词的术语）；`key_points` / `questions` 为搜集到的条数。`force_web: true` 时跳过公共库、直接联网搜集（用于 related 命中时用户仍要点名搜集原科目）。**后端不写个人设置**：搜集到的新科由页面写进 `customSubjects` 再走正常 settings 同步，避免和页面整存整取撞车。联网搜不到返回 `origin: 'none'` 并提示粘贴资料。 |
| POST | `/api/search/organize` | body `{subject, text, api_key?}` → 把粘贴的资料（100–50000 字）整理成一科：章节、知识点（每条含 `text`/`detail`/`summary`）、选择题；返回 `{subject, organized_by, key_points, questions}`。填了 Key 走千问整理，没 Key 走规则整理。 |
| POST | `/api/ai/ask` | body `{question, subject?, api_key}` → 千问答疑（辅导老师口径：先给结论、再讲为什么、最后留一道自测小题）。Key 必填（没 Key 返回 `400 qwen_key_missing`）；`subject` 可选，传了会附上该科最多 8 条知识点当上下文。返回 `{answer, summary, model: "qwen-turbo"}`。 |

联网搜集用维基百科中文版（`zh.wikipedia.org`，免 Key）：先 `list=search` 找最相关词条，再取正文；章节按 `第X章 / 一、 / 1. / ##` 等标题切分，参考文献/参见/外部链接段丢弃；无标题时整篇作一章。Key 由用户在页面上填（localStorage），随请求发来、后端只当次使用不存；没 Key 时搜集和整理走规则版（填空题 + 知识点摘要），页面会提示“填 Key 后可让 AI 整理出更好的题目”。

## 学习通直连（只取资料，不刷课、不答题、不碰考试）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/chaoxing/status` | `{logged_in, has_session}` |
| POST | `/api/chaoxing/login` | body `{username, password}`；密码 AES 加密后调 passport2 登录，只用一次不存，只留会话 Cookie |
| GET | `/api/chaoxing/qr` | 取登录二维码图 `{qr_image: "data:image/...;base64,...", expires_in: 180}` |
| GET | `/api/chaoxing/qr/status` | 轮询扫码状态 `{status: "waiting" / "scanned" / "confirmed" / "expired"}` |
| POST | `/api/chaoxing/cookie` | body `{cookie}`；先校验有效才存 |
| POST | `/api/chaoxing/sync` | 拉课程列表 + 每门课章节目录，课件/大纲存进个人库（`kind='chaoxing-course'`），返回 `{courses, chapters, saved}` |
| POST | `/api/chaoxing/logout` | 删除会话 |

## 个人数据（都要 `X-User-Key`）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/me` | 本人信息 + 各类数据条数（`login_name` 为绑定的手机号，未绑定为 `null`） |
| GET | `/api/me/progress` | 复习计划打钩记录 `[{subject_id, chapter_id, done}]` |
| PUT | `/api/me/progress` | body `{items:[{subject_id, chapter_id, done}]}`（一次最多 200 条） |
| POST | `/api/me/attempts` | body `{question_id, subject_id, selected, correct}`；答错自动进错题本 |
| GET | `/api/me/attempts?limit=100` | 最近刷题记录 |
| GET | `/api/me/wrong` | 错题本 `[{question_id, subject_id}]` |
| POST | `/api/me/wrong` | 手动加错题 |
| DELETE | `/api/me/wrong/:questionId` | 从错题本移除 |
| GET | `/api/me/materials` | 上传的资料列表（默认只给前 200 字预览；`?full=1` 给全文） |
| GET | `/api/me/materials/:id` | 某篇资料全文 |
| POST | `/api/me/materials` | body `{title, kind, content}`（kind 如 note / outline / paper；单篇最多 50 万字） |
| DELETE | `/api/me/materials/:id` | 删资料 |
| GET | `/api/me/settings` | 个人设置（复习计划配置等；含 examDates 考试日期覆盖、customSubjects 自加学科、planAnchor/planExam 排计划标记、dueDates 每条知识点到期日，随账号同步） |
| PUT | `/api/me/settings` | body 为任意 JSON 对象，整存整取 |

## 备份（一键导出 / 导入恢复）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/me/export` | 下载全部个人数据（JSON 文件，浏览器直接保存）。**免费库 30 天过期前必须导出。** |
| POST | `/api/me/import` | body 为导出文件的 JSON；先清空本账号现有个人数据再恢复（事务保证）。 |

## 错误
- `401 missing_user_key / unknown_user_key`：没带或错的 key。
- `401 invalid_credentials`：手机号或密码不对（登录）。
- `403 read_only`：想往公共库写。
- `403 not_owner`：想作废别人发的分享码。
- `404 invalid_code / code_not_found / subject_not_found`：分享码或学科不存在。
- `409 phone_taken`：手机号已被注册/绑定。
- `410 code_revoked`：分享码已被分享者作废。
- `429 too_many_attempts`：登录密码连续错太多次，锁 15 分钟。
- `503 database_not_configured`：后端没配数据库，网站应退回本机模式（localStorage）。
- `400`：参数不对（message 里写明原因）；`404`：不存在；`500`：服务器错。

## 免费版限制（Render 官方文档，2026-11-28 核实）
- Web Service 免费版：15 分钟没人访问会休眠，下次访问冷启动约 1 分钟；每月 750 免费实例小时。
- PostgreSQL 免费版：256MB、1GB 存储上限；**创建后 30 天过期，过期后 14 天宽限期可升级，之后删除数据库和数据，无备份。**
- 升级价格（仅作参考，不用现在买）：Web 服务常驻约 $7/月，数据库约 $6/月，合计约 $13/月。
