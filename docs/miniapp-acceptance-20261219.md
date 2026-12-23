# 小程序安卓真机验收环境（2026-12-19）

本文件是验收环境交付说明，不包含任何密钥。测试后端、数据迁移、微信后台域名和真机登录均尚未由 DSH 执行；此前仅为局域网只读副本生成过一次微信只读预览码，用于手机真机只读查询公开门店、场次和活动（登录、手机号授权、上传和扫码确认已禁用），不代表已登录流程验收。未上传正式版、未提审发布、未部署。

## 1. 隔离目标

- 建议独立 Worker：`diceshock-behover-acceptance`
- 测试 API Origin 候选：`https://diceshock-behover-acceptance.hndppt.workers.dev`
- 小程序 AppID 沿用 `wx2dea4e74c1ecc1c5`，但验收包单独构建：
  - 输出：`dist/miniapp-acceptance`
  - 项目名：`骰子奇兵-安卓真机验收`
  - 配置：`apps/miniapp/config.acceptance.local.json`（本地忽略，不放仓库）
  - 命令：`node node_modules/weapp-vite/bin/weapp-vite.js build --mode staging`
  - 模板：`apps/miniapp/config.acceptance.example.json`

**现有 `env.preview` 不满足数据隔离要求**：它虽然使用独立 D1/KV，但 R2、Queues、AI、Durable Objects 仍引用生产资源。正式启用验收环境前，需要伙伴在 Cloudflare 创建并绑定独立资源（D1、KV、至少用于头像/品牌图像的 R2 桶、队列；不要复用生产 R2/生产队列），再部署 acceptance Worker、执行迁移并设置验收环境 secrets。

迁移范围需按验收库基线区分：
- **空库验收初始化**：先通过 Wrangler 本地/验收 D1 执行 `deploy/acceptance-baseline.sql`（纯结构基线，截至 0077，包含当前 Drizzle schema、TRPG 表/触发器及认证/清理基础设施，不含历史管理员种子或真实业务数据；该文件位于 `drizzle/` 之外，不会被生产/预览迁移扫描收录），再应用 `drizzle-post-baseline/` 中的 0078+ 迁移（当前 `0078_trpg_mail_report_kind.sql` 使来信支持 `report` 举报类型），然后执行本文件第 3 节验收数据模板；**不要从 0000 直接顺序执行全部历史迁移**（历史迁移链在 0027/0043 前存在缺表/缺列缺口，且 0048 会插入历史管理员种子）。
- **已有 0062 基线升级**：先核对迁移历史确认已到 0062，再按顺序应用 0063–0077 以及 0078+；不可跳过中间迁移或直接假定同名旧迁移结构一致。
- **空库基线后续迁移**：空库导入基线后不登记历史 0000–0077 的 `d1_migrations` 记录；验收 Worker 的 `migrations_dir` 必须使用独立目录 `drizzle-post-baseline/`，只放 0078 起的新迁移，不得再用主 `drizzle/` 对空库快照执行 migration apply（否则会重放历史迁移）。现有 0062 库仍使用主 `drizzle/` 应用 0063–0077。详见 `drizzle-post-baseline/README.md`。

## 2. 微信侧前置配置（需要伙伴/管理员）

1. 微信公众平台 → 开发管理 → 开发设置 → 服务器域名：把验收 API Origin 加入 **request 合法域名** 和 **uploadFile 合法域名**（头像上传使用 `wx.uploadFile`，仅配置 request 不够）；若使用自定义域名，确保 HTTPS 证书和 DNS 已生效。如头像/媒体使用独立域名，再将其加入 downloadFile 合法域名。
2. 验收 Worker secret 配置 `AUTH_SECRET`、`DS_WECHAT_MINI_APP_SECRET`（与小程序 AppID 对应）；不要把密钥写入仓库或 `config.acceptance.local.json`。
3. 验收 API 的 `AUTH_URL` 必须是验收 Origin，不能指回 `https://diceshock.com`。
4. 微信后台确认隐私保护指引已声明手机号用途；真机微信需允许手机号授权。
5. 这些配置未完成前，安卓只要请求不在合法域名内就会直接失败；DSH 不代替伙伴修改微信后台或部署 Worker。

## 3. 独立测试数据模板

在验收 D1 中按实际测试手机号执行（不要在生产 D1 执行；手机号仅为本机验收占位）。占位符对应关系：`__PHONE_A__` = 已有会员手机 A，`__PHONE_B__` = 停用账号手机 B，`__PHONE_D__` = 扫码验收 host 手机 D（测试前替换为真实测试号，手机 C 为新用户，不插入种子数据；D 对应 host）。

```sql
-- 已有会员（使用测试手机 A，登录前已有储值余额、积分、报名记录）
INSERT INTO "user"(id,name,role,disabled) VALUES ('accept-member','验收会员','customer',0);
INSERT INTO user_info(id,uid,nickname,phone,points)
VALUES ('accept-member','accept-member','验收会员','__PHONE_A__',188);
-- 余额来自 user_membership_plans 中 stored_value 的 amount 合计（单位：分），
-- user_info 表没有 balance_cents 列。
INSERT INTO user_membership_plans(
  id,user_id,plan_type,amount,points,note,start_date,create_at,update_at
) VALUES (
  'accept-stored-member','accept-member','stored_value',12300,NULL,'验收储值',
  strftime('%s','now')*1000, strftime('%s','now')*1000, strftime('%s','now')*1000
);
INSERT INTO account(userId,type,provider,providerAccountId)
VALUES ('accept-member','credentials','SMS','__PHONE_A__');

-- 停用账号（使用测试手机 B）
INSERT INTO "user"(id,name,role,disabled) VALUES ('accept-disabled','验收停用','customer',1);
INSERT INTO user_info(id,uid,nickname,phone,points)
VALUES ('accept-disabled','accept-disabled','验收停用','__PHONE_B__',66);
INSERT INTO user_membership_plans(
  id,user_id,plan_type,amount,points,note,start_date,create_at,update_at
) VALUES (
  'accept-stored-disabled','accept-disabled','stored_value',500,NULL,'验收储值',
  strftime('%s','now')*1000, strftime('%s','now')*1000, strftime('%s','now')*1000
);
INSERT INTO account(userId,type,provider,providerAccountId)
VALUES ('accept-disabled','credentials','SMS','__PHONE_B__');

-- 验收专用 host 身份（测试扫码登录成功/取消/非登录二维码、管理入口；需独立微信测试身份）
INSERT INTO stores(id,code,name,is_active) VALUES ('accept-store','accept','验收门店',1);
INSERT INTO "user"(id,name,role,disabled) VALUES ('accept-host','验收主持','host',0);
INSERT INTO user_info(id,uid,nickname,phone,points)
VALUES ('accept-host','accept-host','验收主持','__PHONE_D__',0);
INSERT INTO trpg_access(user_id,store_id,staff,host)
VALUES ('accept-host','accept-store',0,1);
INSERT INTO account(userId,type,provider,providerAccountId)
VALUES ('accept-host','credentials','SMS','__PHONE_D__');

-- 历史报名记录：先确保验收门店/桌台存在，再插入测试场次与报名
-- 场次 id 与门店 id 可按迁移后验收库现有数据调整。
INSERT INTO trpg_sessions(
  id,store_id,host_id,table_id,title,description,module_name,game_system,
  status,starts_at,deadline,duration_minutes,fee_cents,capacity,minimum,
  created_at,updated_at
) VALUES (
  'accept-session-1', NULL, 'accept-member', NULL, '验收历史场次','验收用历史记录','验收模组','DND5E',
  'completed', NULL, NULL, 240, 0, 6, 1, strftime('%s','now')*1000, strftime('%s','now')*1000
);
INSERT INTO trpg_registrations(id,session_id,user_id,status,created_at)
VALUES ('accept-reg-1','accept-session-1','accept-member','confirmed',strftime('%s','now')*1000);
```

- **新用户**：使用没有匹配 `user_info.phone`、没有 SMS account 的测试手机 C，授权后自动生成游客昵称/默认头像并创建新会员。
- **三类手机号必须使用三个不同的微信测试身份**：新用户（手机 C）、已有会员（手机 A）、停用账号（手机 B）分别用独立微信号测试。复用已绑定另一手机号的微信身份会先触发 409 换绑冲突，无法验证目标分支。
- **扫码验收专用 host（手机 D）**：使用独立微信测试身份 D 登录 `accept-host`，用于验证扫码登录成功、取消扫码、非登录二维码及管理入口；验收结束后按伙伴流程删除/停用 `accept-host`、回收 `accept-store` 与测试授权，不恢复历史管理员种子。
- **扫码入口与后台角色核对**：`accept-host` 的 `role=host` 且 `trpg_access.host=1`，`trpgProfile.canHost=true`，账户页 `canManage || canHost` 时才显示“扫码登录电脑后台”；`/api/qr-login/confirm` 的 `DASH_ROLES` 包含 admin/staff/host，因此该测试 host 可验证成功/取消/非登录二维码；普通新用户和停用账号不应显示该入口或应被拒绝（403）。
- **已有会员**：用测试手机 A 授权，应进入 `accept-member`，不清空历史报名/积分/余额。后续真机只读验收预期：`Profile` GraphQL 返回 `trpgProfile.points=188`、`trpgProfile.balanceCents=12300`（储值余额 12300 分，即 123.00 元）；账户页余额显示 `¥123.00`、积分显示 `188`（页面按 `(balanceCents / 100).toFixed(2)` 格式化）。其中 `balanceCents=12300` 是修复后的 GraphQL 自动化验证结果，历史报名与积分（含 `points=188`）是模拟器验证结果，`¥123.00` 仅为页面预期，修复后未重新真机验证；真实微信登录与手机号授权仍待独立验收环境部署后在真机复核。
- **手机真机只读验证范围**：手机真机仅验证了局域网只读副本的公开门店、场次和活动查询；登录、手机号授权、上传和扫码确认在该只读副本中已禁用，未在真机验证已登录会员页面、余额/积分或历史报名。
- **停用账号**：用测试手机 B 授权，应拒绝登录且不产生登录态；验收后不要在生产复现。
- 测试数据只存在于验收 D1/KV/R2；不要拷贝生产记录或真实客户手机号。空库结构基线不含历史管理员种子，开放验收前需核对管理账号，不保留固定历史管理员手机号绑定。

## 4. 安卓真机连接步骤

1. 确认验收 Worker 已部署且 `curl https://<验收 Origin>/graphql` 可达（业务接口返回非 5xx）。
2. 本机创建 `apps/miniapp/config.acceptance.local.json`（内容按 `config.acceptance.example.json`，把 apiOrigin 改成实际验收 Origin）。
3. 构建验收包：
   `cd apps/miniapp && node node_modules/weapp-vite/bin/weapp-vite.js build --mode staging`
   输出 `dist/miniapp-acceptance`，确认 `project.config.json` 的 projectname 为“骰子奇兵-安卓真机验收”、urlCheck 为 true。
4. 微信开发者工具导入 `dist/miniapp-acceptance`，不是 `dist/miniapp-release`；确认调试基础库 3.x、AppID 正确。
5. 用 USB 连接安卓手机，在开发者工具选择真机调试/预览二维码，手机微信扫码进入；如用预览码，需确认微信后台已配置验收 request 域名。
6. 在真机按新用户、已有会员、停用账号、取消手机号授权、隐私拒绝、重复点击登录分别验收；每项记录测试手机号类别、时间、截图/日志和结果。
7. 不在正式包 `dist/miniapp-release` 中加入测试 Origin、测试 token、绕过登录入口或本地配置。

## 5. 隔离验收环境资源配置清单（待部署，尚未创建）

以下为建议命名，**DSH 本轮未创建任何云资源、未部署 Worker、未执行迁移**；执行人需先确认 Cloudflare 账号/计费/权限，再逐项落表。

| 资源 | 建议名称 | 配置/绑定 | 隔离要求 |
|---|---|---|---|
| Worker | `diceshock-behover-acceptance` | 独立脚本、`workers_dev=true` | 不部署生产 worker，不复用生产路由 |
| D1 | `diceshock-acceptance` | `binding = "DB"`；**空库快照验收** `migrations_dir = "../../drizzle-post-baseline"`（仅 0078+；已有 0062 基线库才用主 `../../drizzle` 升级 0063–0077，不能与快照混用） | 禁止绑定 `diceshock` 生产库 |
| KV | `diceshock-acceptance-kv` | `binding = "KV"` | 禁止绑定生产 KV id |
| R2 | `diceshock-acceptance-media` | `binding = "R2"` | 头像/媒体写入只到验收桶，禁止 `diceshock` 桶 |
| R2 | `ds-acceptance-raw-feed` | `binding = "RAW_FEED"` | 独立桶；若验收不涉及该功能可只读空桶 |
| R2 | `ds-acceptance-library` | `binding = "LIBRARY"` | 独立桶；禁止生产 library |
| Queue | `diceshock-acceptance-image-processing` | `binding = "IMAGE_QUEUE"` | 独立队列；不接受生产消费者 |
| Queue | `diceshock-acceptance-notifications` | `binding = "NOTIFICATION_QUEUE"` | 独立队列；验收不启用生产 cron |
| Durable Objects | 同 worker 类名 | `DS_SUBSCRIPTION/PUBSUB/WECHAT_AGENT` 绑定到验收 worker | 由 acceptance 部署生成独立命名空间，禁止指向生产 worker |
| 可选 AI | 不启用或单独验收绑定 | `AI_SEARCH`/`AI` | 不依赖生产 AI 实例；如启用需单独计费确认 |
| 变量 `AUTH_URL` | `https://diceshock-behover-acceptance.hndppt.workers.dev` | 验收 Origin | 禁止 `https://diceshock.com` |
| Secret `AUTH_SECRET` | 验收专用 | `wrangler secret put AUTH_SECRET --env acceptance` | 不进仓库；与生产不同 |
| Secret `DS_WECHAT_MINI_APP_SECRET` | 与 AppID 对应 | `wrangler secret put ... --env acceptance` | 由伙伴通过 secret 管理注入，不写入配置/仓库 |
| 变量 `DS_WECHAT_MINI_APP_ID` | `wx2dea4e74c1ecc1c5` | 验收 env vars | 保持与验收小程序包 AppID 一致 |
| 微信 request 合法域名 | 验收 Origin | 微信公众平台开发设置 | 必须 HTTPS；与验收 `AUTH_URL` 完全一致 |
| 微信 uploadFile 合法域名 | 验收 Origin | 微信公众平台开发设置 → 服务器域名 → uploadFile 合法域名 | 头像上传使用 `wx.uploadFile`，必须单独配置；仅配置 request 域名不够 |
| 微信 downloadFile 合法域名 | 验收媒体 Origin（如使用独立媒体域名） | 微信公众平台开发设置 → 服务器域名 → downloadFile 合法域名 | 若头像/图片从独立媒体域名加载，需一并配置 HTTPS 域名 |

执行前先确认：只使用测试微信、测试手机号和验收测试数据；不得复制生产 D1/KV/R2 数据；验收结束可按资源清单整体回收，不影响生产。

## 6. 部署方案（待伙伴执行，本轮不实际部署）

1. 冻结生产变更与生产数据操作；记录生产 Worker 当前版本与 D1 bookmark（只做记录，不改生产）。
2. 在 Cloudflare 创建上表独立资源；确认 D1/KV/R2/Queue id 后，在 `apps/diceshock/wrangler.toml` 增加独立 `env.acceptance`（或拆分独立配置），不修改生产 env 绑定。
3. 对验收库初始化结构：空库执行 `deploy/acceptance-baseline.sql`（纯结构基线，已代表 0077 状态；D1 管理事务，不包含显式 BEGIN/COMMIT 或 foreign_keys PRAGMA），随后将 `migrations_dir` 指向独立的 `drizzle-post-baseline/` 并应用 0078+ 迁移（当前 `0078_trpg_mail_report_kind.sql` 扩展来信举报类型），不要再对快照库 apply 主 `drizzle/` 中的历史迁移；已有 0062 基线才使用主 `drizzle/` 升级 0063–0077 及 0078+。禁止从 0000 直接顺序执行全部历史迁移；验收库不得包含 `0048_seed_admin_phone.sql` 写入的固定管理员身份，开放验收前核对管理账号和手机号绑定，只保留验收专用身份。记录执行输出与库 id。
4. 设置验收 secrets（`AUTH_SECRET`、`DS_WECHAT_MINI_APP_SECRET`）与 vars；不要打印 secret 值。
5. 构建验收 Worker（使用正式 `vite.config.ts`，不要用本地预览配置），部署到 `diceshock-behover-acceptance`；确认生产 Worker 未被修改。
6. 执行文档第 3 节独立测试数据 SQL（替换占位手机号），核对用户、会员储值、积分、停用状态与历史报名记录；记录验收 D1 id 与测试账号类别。
7. 配置微信 request 合法域名、uploadFile 合法域名（头像上传必须）及 downloadFile 合法域名（如使用独立媒体域名）、隐私保护指引；使用验收配置构建 `dist/miniapp-acceptance`，在微信开发者工具导入正确项目并用安卓真机调试/预览。
8. 按新用户、已有会员、停用账号、隐私拒绝、手机号拒绝、取消授权、重复点击、扫码失败、历史报名逐项验收，记录截图/日志/结果；不要上传正式版、提交审核或发布。
9. 验收结束：保留或按伙伴流程回收验收资源；确认生产 Worker/D1/KV/R2 未被触碰，提交验收报告。

**回滚**：验收环境为独立资源，直接停止/删除验收 Worker 与独立资源即可，不需要生产回滚；任何情况下不要把验收 `AUTH_URL` 或验收数据库指向生产。

## 7. 当前状态

- DSH 已完成：客户端认证失效处理、手机号授权错误分类、登录防重复提交、验收构建目标与回归测试、运行时响应类型校验、异步回调回归；修复 `trpgProfile` 储值余额子查询并新增 GraphQL 自动化测试（修复后 `balanceCents=12300` 由自动化测试验证）；补充验收/正式 API Origin 双向白名单、环境隔离登录缓存键、手机号登录并发竞态处理、迟到退出/401 清理及页面级会话失效清理，并新增 `0078_trpg_mail_report_kind.sql` 支持举报来信类型；第三轮复审补充约局编辑跨账号草稿隔离、匿名 401 不广播全局会话失效、登录验证请求代次防迟到覆盖；本轮复审在 `phoneLogin` 入口分配登录代次，编辑模式仅在详情成功加载后可编辑/提交并提供重试，同时补充同账号请求乱序保护、未归属草稿隔离、桌游选择的来源与会话校验及身份切换错误处理。
- 已验证范围：手机真机仅验证局域网只读副本的公开门店、场次和活动查询（登录、手机号授权、上传和扫码确认已禁用）；历史报名/积分为模拟器验证；账户页 `¥123.00` 为页面预期，修复后未重新真机验证。此前生成过一次微信只读预览码，仅对应上述局域网只读副本；未上传正式版、未提审发布、未部署 Worker/验收环境，未创建云资源或执行云端数据迁移。
- **0078 本地 D1 实际迁移验证**：Wrangler `--local --persist-to` 临时目录成功执行 `0078_trpg_mail_report_kind.sql`；原有 suggestion（已回复）与 wish（未回复）记录及回复字段保留。report 写入成功；非法 kind 被 CHECK 拒绝、重复 `(user_id, request_id)` 被 UNIQUE 拒绝、缺失 user_id 被 FOREIGN KEY 拒绝；外键与索引核对通过，`PRAGMA foreign_key_check` 返回空。Wrangler 执行 `PRAGMA integrity_check` 返回 `SQLITE_AUTH`；对 Wrangler 退出后实际持久化的本地 SQLite 文件只读执行完整性检查返回 `ok`。再次执行 `migrations apply` 显示无待执行迁移，因 Wrangler 已在 `d1_migrations` 登记 0078（迁移记录保障）；未执行云端迁移。
- 待伙伴完成：按第 5、6 节创建隔离资源、部署验收 Worker、执行验收库迁移、设置验收 secrets、配置微信合法域名。
- 待安卓真机完成：真实微信手机号授权、新/老/停用账号流程、历史报名展示、修复后已有会员余额/积分页面复核、退出重登与网络异常验收。
