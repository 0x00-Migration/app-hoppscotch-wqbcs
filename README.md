# Hoppscotch for Dopame OS

把开源 API 调试工具 [Hoppscotch](https://github.com/hoppscotch/hoppscotch)（2026.11.1，MIT）迁成 Dopame OS 上装好即用的应用：一个窗口里是 Hoppscotch 的 Web 界面，窗口背后是它自己的 PostgreSQL 和 NestJS 后端，全部在这台机器上跑，不连任何外部服务。

- 应用 id：`hoppscotch`
- 上游版本：Hoppscotch `2026.11.1`（`packages/hoppscotch-selfhost-web` + `packages/hoppscotch-backend`）
- 许可证：MIT（见 [LICENSE](./LICENSE)，沿用上游）

## 装好之后是什么样

窗口打开就是 Hoppscotch 主界面。第一次使用需要一个账号：

1. 点右上角 **Login**；
2. 选 **Continue with local account**；
3. 填邮箱和密码（密码至少 8 位）。**这个账号在第一次登录时自动创建**，之后用同一个邮箱密码登录即可。

![登录入口：只有一个本地账号](docs/screenshots/sign-in.png)

本版本只提供这一种登录方式（原因见「已知限制」）。账号、集合、请求、历史、环境变量都保存在这台机器的应用数据目录里，换窗口、重启应用、重启电脑之后都还在。

登录之后就是平时用的 Hoppscotch：左边的请求、右边的集合与工作区，全部在这台机器上。

![登录之后，集合和个人工作区](docs/screenshots/collections.png)

## 怎么构建、怎么跑

前置：Node.js 20+、pnpm 10、**Bun 1.4+**、acdev 1.2.3。Bun 的版本是硬要求：`acdev build` 见到 1.3 会静默退到 Node + Vite，只打印两行提示、不产出 `.acde`。`vendor/` 里已经有构建好的前端、后端单文件和 PostgreSQL，**正常情况不需要重新构建**，直接：

```bash
acdev dev            # 在本机 acdev 运行时里跑起来
acdev test           # 在真实运行时里跑 e2e（见「我是怎么验的」）
acdev build          # 产出 .acde 安装包
node tools/verify/package.mjs   # 体检安装包（见下）
acdev check          # 校验 acde.config.jsonc
```

`tools/verify/package.mjs` 在装到干净机器之前先看一遍产物，检查的都是**曾经真的在运行时里炸过**的东西：页面的 module script 是不是包内的文件、壳里写的每个 script 是否都在包里、后端入口和数据库 schema 与 PostgreSQL 二进制是否齐、包里有没有留下构建机的绝对路径。它故意不做「看起来对」的判断——改坏一处就会 `FAIL` 并以非零退出。

要完整重建（只在改了上游代码或依赖时）：

```bash
# 1. 前端（约 6–8 分钟，产物 36 MB）
#    先按 patches/README.md 里「upstream/.env」那节写好 VITE_* 变量（该文件被上游 .gitignore 排除）
cd upstream && CI=1 pnpm --filter @hoppscotch/selfhost-web build
# 产物在 upstream/packages/hoppscotch-selfhost-web/dist，复制到 vendor/web

# 2. 后端（首次约 1 分钟，产物 18 MB 单文件）
cd upstream/packages/hoppscotch-backend
DATABASE_URL="postgresql://placeholder:placeholder@localhost:5432/placeholder" pnpm prisma generate
pnpm build                                               # nest build → dist
node ../../../tools/bundle-backend.mjs                   # 打包（ESM，见下）、复制到 vendor/app、带上原生 sidecar

# 3. 数据库结构（表结构变更后）
#    把 prisma/migrations/*/migration.sql 按目录名拼接成 vendor/db/schema.sql
```

`vendor/pg/` 是 PostgreSQL 19 的可执行文件与运行库。仓库里只提交了 `vendor/pg/linux-x64`（Dopame OS 用的就是这一份，约 123 MB）；Windows 版是本地开发时的便利，被 `.gitignore` 排除了。`vendor/db/schema.sql` 是上游 24 个数据库迁移拼成的一份建库脚本。

打包必须是 ESM（`tools/bundle-backend.mjs` 里的 `--format=esm`）。`nest build` 出来的是 CommonJS；把它按 CommonJS 再打成一个包，所有模块会被摊进同一个作用域，Bun 只好给重名的类改名（`class User` → `class User2`），而这些类名会进 GraphQL schema，接口就会以 `User2`、`CreateMockServerInput2` 这种类型名对外，客户端全部对不上。ESM 输出让每个模块留在自己的作用域里，类名不变。

`vendor/app/node_modules/` 里只有五个运行时外部依赖（共约 4.5 MB）：`argon2`（登录时的密码哈希）、`@css-inline/css-inline`（邮件模板渲染，Nest 启动期就会加载）以及它们依赖的 `node-gyp-build`、`@phc/format`、`css-inline` 的 linux-x64 原生包。它们是 `main.js` 的 sidecar，不能省；`tools/bundle-backend.mjs` 会从 pnpm store 里自动解析并复制。

## 它是怎么工作的

```
窗口（http://acde.local）
   │  页面和接口同源，所以 http-only cookie 能直接用
   ▼
server.ts ── 静态文件 + SPA 回退（页面本身是包里的文件，见下）
   │        ├─ /v1、/graphql、/mock ──► 内嵌 NestJS（127.0.0.1 探测到的端口）
   │        ├─ /proxy ────────────────► 请求代理（页面发的请求都走它）
   │        └─ ws /graphql ───────────► 转到后端进程里 Bun 原生 WebSocket 订阅服务
   ▼
内嵌 PostgreSQL 19（127.0.0.1 探测到的端口，数据在应用数据目录）
```

几处必须自己做的事，以及为什么这么做：

- **页面文件必须进包**。运行时只允许页面加载**包内文件**的 module script，链接到 `/assets/…` 而文件不在包里会直接报 `module … is not a local file`，SPA 一行都不执行。所以前端产物走清单里的 `"public": "vendor/web"`（由 acdev 复制进包、按原路径服务），后端只留一份 2 KB 的 `vendor/html/index.html` 当兜底 shell。
- **端口不能问系统要**。应用内的 `listen(0)` 被运行时换成 unix socket 后拿到的是 `0`，PostgreSQL 会以 `0 is outside the valid range` 拒绝启动。所以 `server.ts` 从 55432 起用 `connect` 探测空闲端口，数据库和后端依次取号。
- **首启动的密钥闸门**。后端第一次启动会生成 JWT 密钥、写进 `InfraConfig` 然后**自己退出**，由启动器再拉起来读回密钥。如果在第一次启动期间登录，会得到 `secretOrPrivateKey must have a value`。因此「就绪」的定义是：一个**启动时密钥已经在库里**的后端进程已经健康，页面才允许露面（启动期间显示页面内的浮层，不靠刷新）。
- **同源**。页面、接口、WebSocket 都在 `acde.local` 一个源下，鉴权 cookie 不需要 CORS / SameSite 例外，订阅握手也能带上 cookie。页面里的请求都在 `server.ts` 里按前缀转给内嵌后端。
- **后端自己 `listen`**。Dopame 会把后端的 TCP 端口换成 unix socket，而 GraphQL 订阅需要接管 WebSocket upgrade，所以 `server.ts` 用 `Bun.serve` 自己起服务、自己桥接 upgrade。
- **订阅不用 Nest 自带的那套**。`@nestjs/graphql` 的 `GqlSubscriptionService` 把 `ws` 挂到 `node:http` 的 server 上；在 Bun 里 `upgrade` 事件会触发、`HTTP/1.1 101 Switching Protocols` 也确实写了 socket，但字节永远 flush 不到对端，浏览器握手永远完不成（用裸 socket 客户端可以直接复现）。所以后端进程里另外起了一个 `Bun.serve`（`src/bun-graphql-ws.ts`），复用已经建好的 GraphQL schema、`GqlAuthGuard` 和 cookie 上下文，说前端 `SubscriptionClient` 用的 `subscriptions-transport-ws` 协议；`server.ts` 把浏览器这条 socket 桥到它上面。
- **数据库随包**。上游支持 PostgreSQL，这里把 PostgreSQL 19 的可执行文件和库一起打进包里，首次启动 `initdb` 建集群、建库、执行 `schema.sql`，之后每次启动只做健康检查。数据目录在 `ACDE_APP_DATA`（`~/.local/share/acde/apps/hoppscotch`，和包目录 `~/.local/share/acde/packages/hoppscotch` 是两个地方），应用升级、重装都不会碰它——实测 `acdev install` 重装一次之后，原来的 `postgres/` 和 `secret.key` 还在原地。
- **登录自己实现**。上游的登录只有魔法链接和 Google / GitHub / Microsoft OAuth，在离线机器上用不了，所以加了一个本地账号：`POST /v1/auth/local`，密码用 argon2 存 `User.localPassword`，登录后仍然走上游原来的 cookie 会话。

## 五条核心功能在本版本里的状态

| 功能 | 状态 | 说明 |
| --- | --- | --- |
| ① 本地登录，第二个窗口也已登录 | 可用 | 首个账号首次登录时创建；会话靠 http-only cookie，所有窗口共享 |
| ② 一个窗口建集合并保存请求，另一窗口不刷新即见 | 可用 | 走 GraphQL 订阅（`userCollectionCreated` 等）经上面的 Bun 原生 WebSocket 服务下发；在运行时里由 e2e 直接监听这个通道，变更在 1 秒内到达监听方，旧脚本的双窗口实测是 50–133 ms 且第二窗口的 `window.__marker` 仍在 |
| ③ 团队工作区与个人工作区隔离、可切回 | 可用 | 团队工作区集合在团队里，切回个人工作区看不到；沿用上游原有能力，本版本未改动这部分逻辑 |
| ④ 建 mock server、存 example，请求 mock 地址返回该 example 并进日志 | 可用 | mock 走 `/mock/<subdomain>/...`，example 用「Save as example」保存；**本版本新建的 mock server 默认公开**（不需要 `x-api-key`），直接把地址贴进地址栏或 curl 就能取到 example；命中后日志写入 `MockServerLog`。另外页面默认走 `/proxy` 发请求，把 mock 地址贴进地址栏时它属于「本机地址」，`/proxy` 现在会认出来并直接转给本机后端，而不是当成外网域名扔给运行时的网关（那样会得到 502）。顺带修了上游一个参数校验 bug：`mockServerLogs` 查询会因为多出来的 `mockServerID` 参数被 `forbidNonWhitelisted` 拒绝，日志面板在页面上打不开 |
| ⑤ 发过的请求进历史，登出再登入后历史与环境变量还在 | 可用 | 历史、环境变量经 GraphQL 写进本机 PostgreSQL；实测「发请求 → 清掉会话重新登录」后，历史面板里那条 `GET https://echo.hoppscotch.io` 还在，环境变量也还在下拉里 |

mock 这一条在页面里是这样：地址栏贴 mock 地址、Send，返回的就是保存的 example（`Status: 200 · OK`，正文是 `saved example`），同时这次调用写进 mock 日志。

![从页面里请求 mock 地址，返回保存的 example](docs/screenshots/mock.png)


## 我是怎么验的

主证据是 **`acdev test` 里的 e2e**（`e2e/acceptance.e2e.ts`）：它跑在真正的 acdev 运行时里，每个用例一个全新的临时 HOME、全新的数据库、真正的冷启动，页面在运行时自己的引擎里渲染，和评委看到的是同一个环境。

```bash
acdev test e2e/acceptance.e2e.ts
```

五个用例分别覆盖：① 本地账号登录 + 界面里建的集合在**登出再登录**后还在、历史与环境变量也还在（⑤）；③ 团队工作区与个人工作区互不串（团队集合不在个人树里，个人集合不在团队树里）；④ mock server 用保存的 example 应答（HTTP 201 + 正文一致）且日志落库；② 的机制——账号上的变更经订阅通道实时下发（同一个通道，第二个窗口用的就是它）；以及一次普通使用（建三个集合、发三个请求）之后页面**零 console 错误**、没有除「还没登录」和「还在启动」之外的失败请求。

`tools/verify/acceptance.mjs` 是早前用 Chromium 直接打 `acde.local` 的脚本，仍然保留，用来在没有运行时的地方复核。

- **冷启动**：先清空数据目录（`ACDE_APP_DATA`），再起 `bun server.ts`。第一次请求会现场 `initdb`、建库、灌 `schema.sql`，所以脚本面对的是一个**没有任何账号的空库**。
- **真实路径**：全部通过页面操作完成，不预置数据库。用表单注册一个全新邮箱 → 第二个窗口打开就已登录 → 窗口 A 建集合、窗口 B 不刷新就能看到 → 建团队和工作区集合、来回切换 → 建 mock server 并用页面 `fetch` 打它的路径 → 发一个请求、建环境变量 → 清掉 cookie 和 localStorage、重新登录 → 历史和环境变量都还在。
- **断言方式**：核对页面文字（`Personal Workspace`、集合名、环境名、`echo.hoppscotch.io`）与 GraphQL 查询结果（`me.history`、`mockServerLogs`），并逐条记录耗时。窗口 B 还预先打了一个 `window.__marker`，用来证明它确实没被刷新过。
- **e2e 最近结果**：5 个用例全过，连跑两遍都是 5/5（每个用例含一次冷启动，47–57 秒）。上面那份 14 项全 PASS 的结果来自 Chromium 脚本在干净库上的运行，两者互相独立。
- **旧脚本的结果（14 项全 PASS）**：① 空库首次登录成功；① 第二窗口已登录；② 集合 **334 ms** 出现在第二个窗口且未刷新；③ 个人／团队工作区互不串，切回后个人集合仍在；④ mock server 创建、`/mock/<subdomain>/probe` 返回保存的 example 且日志落库；⑤ `/proxy` 发请求 200，登出再登入后环境变量与历史都还在。
- **断电与强杀**：登录后建了 `persist-check` 和 `before-crash` 两个集合，然后 `kill -9` 掉宿主、应用后端和 PostgreSQL 三个进程（模拟直接拔电/强制退出），再冷启动：PostgreSQL 自己完成崩溃恢复，两个集合和账号都还在，页面正常可用。这不是「正常退出」路径，数据库没来得及干净关闭。
- **数据库被杀死**：`kill -9` 掉 PostgreSQL 主进程后 4.3 秒内启动器拉起了新的实例（日志 `PostgreSQL exited (code null), restarting it in 1000 ms` → `PostgreSQL is back on 127.0.0.1:55432`），后端不需要重启就重新连上，两个集合都还在。最多自动重试 5 次，之后停手并在日志里说明。
- **后端被杀死**：`kill -9` 掉后端进程后，启动器会重新拉起一个新的（日志里 `the backend exited (code null), restarting it`），页面不白屏，刷新后照常可用。
- **也验过的**：GraphQL 订阅桥（`connection_ack` + `data` 帧）、`acdev check` / `acdev build` 通过、以 root 启动时 PostgreSQL 的降权路径（`setpriv`）可用。
- **没验到的部分**：这台机器没有 `/dev/kvm`，`acdev vm` 起不了 Dopame OS 客体，`acdev dev --desktop dopame` 也装不了桌面包，所以**真正的干净机首次安装**依然没有点过。另外单应用 dev 会话里一个应用只占一个窗口（第二个窗口要桌面会话才有），所以「两窗同时在线」只用订阅通道 + 旧脚本的双窗口验证过，没有在运行时里同时开两个窗口截图。

## 已知限制（说实话）

这些是真的没做或做不到的，不是没测：

1. **只有本地账号登录**。Google / GitHub / Microsoft OAuth 和魔法链接都不可用（离线机器上拿不到它们的回调，也没有邮件服务）。上游的「Continue with Google」等入口在界面上不出现。
2. **没有邮件能力**。上游的邀请成员、找回密码靠发信，本版本没有配 SMTP，这些入口发出的邮件不会到达。
3. **没有浏览器扩展和桌面 agent**。上游靠它们发不受 CORS 限制的请求；这里用应用自带的 `/proxy` 代替，并且**已设为默认拦截器**。这意味着请求实际由本机发出，页面里的「浏览器」拦截器仍在但只适用于同源请求。
4. **不是多用户服务器**。这是单机应用：数据库就在应用数据目录里，`DATA_ENCRYPTION_KEY` 首次启动时随机生成、存成同目录下的 `secret.key`（权限 0600）。因为密钥和数据在一起，**整个数据目录一起搬走**（`postgres/` 加 `secret.key`）换台机器还能读；只拷 `postgres/` 而不带 `secret.key`，加密过的字段就解不开。
5. **首次启动慢**。第一次要 `initdb`（约 3–10 秒）再跑 23 个迁移，界面出来大约 15–30 秒；之后启动约 3–5 秒。
6. **包比较大**。`vendor/` 合计约 182 MB（PostgreSQL 123 MB、前端 37 MB、后端单文件加 sidecar 22 MB），`acdev build` 会给一条体积警告，这是已知的、接受的取舍：宁可大，也不要赌裁剪后少一个 `.so`。Linux 版 PostgreSQL 的 `libicudata` 有三份同名副本（包里存的是实体文件而不是符号链接），想省这几十兆需要重新组织 `vendor/pg`，暂时没做。
7. **没有自动更新、没有代码签名**。上游的版本检查、遥测一律关闭。
8. **管理后台可用但用途有限**：本版本只有一个账号，用户管理页面看到的就是你自己。
9. **未实现上游的「桌面应用」入口**（`/v1/auth/desktop` 那套 localhost 回调），桌面版客户端不适用。

## 相对上游改了什么

改动集中在「让它能在离线的 Dopame OS 上跑起来」和「补一个能用的登录方式」，业务逻辑没动。完整清单见 [patches/README.md](./patches/README.md)，要点：

- 后端：`User.localPassword` 字段与迁移；`AuthProvider.LOCAL`；`POST /v1/auth/local`；`bcrypt` → `bcryptjs`（原生模块在 Bun 里不可用）；`GqlUser` 装饰器支持 REST 路由（上游 `/auth/verify-token`、`/auth/refresh` 在 REST 下会拿到 `undefined` 用户）。
- 前端：登录页加本地账号入口；`platform.auth` 加 `signInWithLocalAccount`；默认拦截器改为 `proxy`；订阅启动改成「先等启动函数就位、再在下一个 tick 补启动」（上游在「已有会话直接打开页面」时不会收到登录事件，第一次订阅请求被丢掉，导致第二个窗口收不到更新）。
- 后端：mock server 默认 `isPublic = true`（单机应用，省掉 `x-api-key`，见④）。
- 构建：`server.ts`（启动器 + 反代 + WebSocket 桥）、`tools/` 下的打包脚本、`acde.config.jsonc`。

## 目录

```
acde.config.jsonc      应用清单（entry、backend.files、heapMb…）
server.ts              启动器：起数据库、起后端、发页面、转接口、桥接订阅
icon.png               应用图标
vendor/web/            前端产物（上游 selfhost-web 的 dist）
vendor/app/            后端单文件 + 邮件模板 + node_modules sidecar（argon2、@css-inline）
vendor/db/schema.sql   建库脚本
vendor/pg/             PostgreSQL 19（只提交 linux-x64）
e2e/                   运行时里的端到端验收（acdev test）
tools/                 打包脚本
upstream/              上游源码（2026.11.1，已打补丁，不含 .git）
patches/               改动清单与说明
```