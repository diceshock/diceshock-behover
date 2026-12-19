# 小程序安卓真机验收环境（2026-12-19）

本文件是验收环境交付说明，不包含任何密钥。测试后端、数据迁移、微信后台域名和真机登录均尚未由 DSH 执行。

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
- **空库完整初始化**：按 `drizzle/` 顺序执行全部 0000–0077 迁移（包含 0063–0077）；不要只执行 0063–0077。
- **已有 0062 基线升级**：先核对迁移历史确认已到 0062，再按顺序应用 0063–0077；不可跳过中间迁移或直接假定同名旧迁移结构一致。

## 2. 微信侧前置配置（需要伙伴/管理员）

1. 微信公众平台 → 开发管理 → 开发设置 → 服务器域名：把验收 API Origin 加入 request 合法域名；若使用自定义域名，确保 HTTPS 证书和 DNS 已生效。
2. 验收 Worker secret 配置 `AUTH_SECRET`、`DS_WECHAT_MINI_APP_SECRET`（与小程序 AppID 对应）；不要把密钥写入仓库或 `config.acceptance.local.json`。
3. 验收 API 的 `AUTH_URL` 必须是验收 Origin，不能指回 `https://diceshock.com`。
4. 微信后台确认隐私保护指引已声明手机号用途；真机微信需允许手机号授权。
5. 这些配置未完成前，安卓只要请求不在合法域名内就会直接失败；DSH 不代替伙伴修改微信后台或部署 Worker。

## 3. 独立测试数据模板

在验收 D1 中按实际测试手机号执行（不要在生产 D1 执行；手机号仅为本机验收占位）：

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
- **已有会员**：用测试手机 A 授权，应进入 `accept-member`，不清空历史报名/积分/余额。
- **停用账号**：用测试手机 B 授权，应拒绝登录且不产生登录态；验收后不要在生产复现。
- 测试数据只存在于验收 D1/KV/R2；不要拷贝生产记录或真实客户手机号。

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

## 5. 当前状态

- DSH 已完成：客户端认证失效处理、手机号授权错误分类、登录防重复提交、验收构建目标与回归测试。
- 待伙伴完成：创建隔离 Cloudflare 资源、部署验收 Worker、执行验收库迁移、设置验收 secrets、配置微信合法域名与管理员。
- 待安卓真机完成：真实微信手机号授权、新/老/停用账号流程、历史报名展示、退出重登与网络异常验收。
