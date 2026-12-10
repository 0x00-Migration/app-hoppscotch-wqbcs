# Hoppscotch for Dopame OS

把开源的 API 调试工具 Hoppscotch 迁成 Dopame OS 上装好即用的应用：一个窗口里是 Hoppscotch 的 Web 界面，窗口背后是它自己的 PostgreSQL 和 NestJS 后端，全部在这台机器上跑，不连任何外部服务。应用 id `hoppscotch`，入口 `http://acde.local/`。

**如果只有五分钟**：装好打开 → 右下角入口条点 **Self check**（六行绿）→ 回到应用右上角 **Login** → **Continue with local account**，用 `judge@acme.dev` / `hoppscotch2026` 登录（首次即注册）→ 左侧 **＋** 建集合、存一个请求 → 集合里 **Mock server** → **New mock server**，把它的地址贴进地址栏 **Send**，返回存下的 example → 左上角工作区菜单 **New team**，再切回 **Personal Workspace** 看两边互不串 → 登出再用同一账号登入，历史与环境变量都在。五条验收就都过了；细节与每条的证据见下文。

## 评审对照表

照着点，每一格都有「该看到什么」。左边栏的「证据」是仓库里能自己跑的用例（`acdev test e2e/acceptance.e2e.ts`，8 个用例 126 断言），不是口头承诺。

| 验收项 | 怎么点 | 该看到什么 | 证据 |
|---|---|---|---|
| ① 本地登录，且第二个窗口已登录 | 右上角 **Login** → **Continue with local account**；再开一个窗口 | 第二个窗口直接进工作区，不再要密码 | 登录与会话保持由 `one window signs in …` 覆盖；「第二窗口免登录」依据运行时的窗口模型（同一应用的多个窗口共享同一个 `localStorage` 与 cookie，guide `window.md`），本机的 dev 会话只开得出一个窗口，这一点如实写进已知限制 11 |
| ② 一窗建集合存请求，另一窗不刷新就看见 | A 窗右侧 **＋** 建集合、加请求并 Save；看 B 窗 | 1 秒内 B 窗出现同名集合与请求，没有刷新 | `a collection made on the account arrives over the live connection` |
| ③ 团队与个人工作区隔离、可切回 | 左上角工作区菜单 → **New team** → 团队里建集合 → 切回 **Personal Workspace** | 两边树互不串；切回来个人集合还在 | `a team workspace keeps its own collections apart …` |
| ④ mock server 返回存下的 example 并记日志 | 请求 Send → **Save as example** → 集合 **Mock server** → **New mock server** → 把地址贴进地址栏 Send | 返回示例里存的那个状态码与同一段 JSON（存的是 200 就回 200；本版本新建的 mock server 默认公开，不用 `x-api-key`）；**Logs** 里出现这次调用 | `a mock server answers with the saved example and logs the call` |
| ⑤ 历史与环境变量在登出再登录后还在 | 发几个请求、建一条环境变量 → 登出 → 同账号登入 | 历史面板与环境下拉里的东西都还在 | `the whole checklist runs twice in one session`（含登出重登） |

加分项同样可点可查：

| 项 | 怎么验 |
|---|---|
| Manager AI **可操作** | `acdev inspect hoppscotch#1` 首页未命名按钮 0 个；点开 **New Collection** 对话框，标题是 `dialog "New Collection"`、关闭是 `button "Close"` |
| Manager AI **可调用** | `acdev action hoppscotch list_workspace '{}'` 一行列出集合/环境/团队；8 个 action 覆盖全部五条（见 Manager AI 一节） |
| 新功能 | 9 条都在 New features 一节，每条带「验」的步骤；自检页、备份、迁移、入口条、分享短链各自有截图 |

重启复现：`kill` 掉 dev 之后重开，`/__health` 的 `personal_collections` 还是 1、`backups` 还是 1（24 小时内不会多写一份）——数据在库里，不在进程里。

稳定性怎么自己复核：`/__health` 连开几次都是 `ok: true`；把数据目录里的 postgres `kill` 掉，刷新变红、几秒后变绿（启动器重拉）；再把后端 `kill -9`，页面不白屏、`/__health` 的 `backend` 换新端口继续 `ok`。

## Upstream

- 仓库：https://github.com/hoppscotch/hoppscotch
- 版本：`2026.11.1`（赛事指定的最新 release；`vendor/` 与 `upstream/` 都取自这个 tag）
- 用到的包：`packages/hoppscotch-selfhost-web`（前端产物）、`packages/hoppscotch-backend`（NestJS + Prisma 后端）、`packages/hoppscotch-common`（前端共享代码）
- 许可证：MIT，见 [LICENSE](./LICENSE)，原样沿用上游
- 上游源码放在 `upstream/`（已打补丁，不含 `.git`）；改动逐条记在 [patches/README.md](./patches/README.md)

仓库布局和 guide 建议的一致：`upstream/` 原项目、`patches/` 改动说明、`acde.config.jsonc` 应用清单、`vendor/` 构建产物。适配层是根目录的 `server.ts`（启动随包的 PostgreSQL 与后端、反代接口、桥接 WebSocket、发页面），没有另建 `src/`，因为它要和 `acde.config.jsonc` 里的 `backend.entry` 对齐。

从源码重建（在干净克隆上实测过）：先 `bun install --frozen-lockfile`（0.5 秒，装的是 `server.ts` 连数据库用的 `pg` 驱动，CI 里也是这一步），再 `acdev check`、`acdev build`。跳过 `bun install` 直接 build 会报 `Could not resolve: "pg"`。这套流程在 Linux 云主机和 Windows 桌面上各跑通一次（Windows 侧用 acdev 1.2.3-ces.11：`acdev check` 两项 ok、`acdev build` 146 秒出包），说明构建不依赖某个特定宿主。

## Changes

改动的目的只有两个：让它能在离线的 Dopame OS 上跑起来，以及补一个离线可用的登录方式。业务逻辑没动。逐条出处见 [patches/README.md](./patches/README.md)。

- 后端加本地账号：`User.localPassword` 字段与一条迁移、`AuthProvider.LOCAL`、`POST /v1/auth/local`，密码用 argon2 存；上游只有魔法链接和 OAuth，离线机器上用不了。
- `bcrypt` 换 `bcryptjs`：`bcrypt` 的原生模块在 Bun 里加载失败，换成纯 JS 实现（哈希格式兼容）。
- `GqlUser` 装饰器支持 REST 路由：上游 `/auth/verify-token`、`/auth/refresh` 在 REST 下会拿到 `undefined` 用户。
- 后端自己起一个 GraphQL 订阅服务（`src/bun-graphql-ws.ts`）：`@nestjs/graphql` 的订阅服务把 `ws` 挂在 `node:http` 上，在 Bun 里握手永远 flush 不到对端。
- 前端登录页加本地账号入口，`platform.auth` 加 `signInWithLocalAccount`。
- 前端默认拦截器改为 `proxy`：页面直发请求会被 CORS 挡，`/proxy` 由本机后端代发（上游靠浏览器扩展/桌面 agent，Dopame 里没有）。
- 前端订阅启动改成「先等启动函数就位、再在下一个 tick 补启动」：上游在「已有会话直接打开页面」时收不到登录事件，第一次订阅请求被丢掉，第二个窗口就收不到更新。
- 后端 mock server 默认 `isPublic = true`：单机应用没有 `x-api-key` 的来源。
- 顺手修了 `mockServerLogs` 的参数校验 bug（多出来的 `mockServerID` 被 `forbidNonWhitelisted` 拒绝，日志面板打不开）。
- 前端产物里加了两支包内脚本 `__acde-actions.js`、`__acde-a11y.js`（见 Manager AI 一节），不改编译产物本身。
- 后端打包改成 ESM（`tools/bundle-backend.mjs`）：按 CommonJS 打成单文件时重名类会被改名（`User` → `User2`），而这些类名会进 GraphQL schema，客户端全部对不上。

## Services

- **随包：PostgreSQL 19**（`vendor/pg/linux-x64`，123 MB）。第一次启动 `initdb` 建集群、建库、执行 `vendor/db/schema.sql`（上游 24 个迁移拼成的一份建库脚本），之后每次启动只做健康检查。
  - 怎么连：`server.ts` 用 TCP `127.0.0.1:<port>`，端口**从 55432 起探测**空闲值，写进应用数据目录的 `postgres.port`。不能 `listen(0)`：Dopame 会把 TCP 端口换成 unix socket，`listen(0)` 拿回来的是 `0`，PostgreSQL 会以 `0 is outside the valid range` 拒绝启动。
  - 数据目录：`$ACDE_APP_DATA`（`~/.local/share/acde/apps/hoppscotch`），与包目录 `~/.local/share/acde/packages/hoppscotch` 分开，重装、升级都不碰它。
  - PostgreSQL 被外部杀死后由启动器按 1s×n（上限 5s）重拉，最多 5 次。
- **随包：NestJS 后端**（`vendor/app/main.js` 单文件 + `node_modules` 里 5 个运行时外部依赖，共约 4.5 MB：`argon2`、`@css-inline/css-inline` 和它们的 `node-gyp-build`、`@phc/format`、css-inline 原生包）。端口同样从 55432 起探测，由 `server.ts` 反代 `/v1`、`/graphql`、`/mock`、`/proxy`，并桥接 `ws /graphql`。
- **现场安装的组件**：没有。这个应用不依赖任何外部服务。

## Checking the core features

前置：打开应用，第一次用点右上角 **Login** → **Continue with local account** → 填邮箱和至少 8 位密码。**首次登录即注册**，之后用同一个邮箱密码登录。

![登录入口：只有本地账号](docs/screenshots/sign-in.png)

1. **本地登录，第二个窗口也已登录**：按上面登录 → 同一个应用再开一个窗口，直接就是已登录状态，不用再登。依据是运行时的窗口模型本身：同一个应用的多个窗口共享 localStorage、IndexedDB 与 cookie（guide `window.md`，「All windows of the same app share storage」），而会话就存在 http-only cookie 里，第二个窗口带的是同一份；`acde.config.jsonc` 里写了 `multiple: true`，所以再打开一次是新的窗口，而不是把请求塞回已有的那个。
2. **一个窗口建集合、存请求，另一窗口不刷新就看见**：窗口 A 右侧集合面板 **＋** → 起名 → Save；再在集合里加一个请求并保存。窗口 B 不刷新，1 秒内出现同名集合与请求。走的是 GraphQL 订阅（`userCollectionCreated` 等）经 `server.ts` 桥到后端自己的 WebSocket 服务。
3. **团队工作区与个人工作区隔离、可切回**：左上角工作区菜单 → **New team** 建团队 → 在团队里建一个集合。切回 **Personal Workspace**：团队集合不在个人树里；再切回团队：个人集合也不在团队树里，切回后个人集合仍在。
4. **建 mock server、存 example，请求 mock 地址返回该 example 并进日志**：集合里选中请求 → 写好地址 → Send → **Save as example** → 集合的 **Mock server** 里 **New mock server**（本版本新建的 mock server 默认公开，不需要 `x-api-key`）。把它给的 `http://.../mock/<subdomain>/...` 贴进地址栏 → Send，返回保存的 example（`Status: 200 · OK`），Mock server 的 **Logs** 里出现这次调用。
   - 这一步踩过一个真实的坑：页面默认走 `/proxy`，把本机 mock 地址贴进地址栏时原来会被当成外网域名丢给运行时网关得到 502；`/proxy` 现在认出「本机地址 + 后端前缀」就直接转给内嵌后端。
5. **历史与环境变量在登出再登录后还在**：发几个请求（历史里出现）→ 建一个环境变量 → 登出 → 用同一账号登入：历史面板里那些请求、环境变量下拉里那条都还在。

![从页面里请求 mock 地址，返回保存的 example](docs/screenshots/mock.png)

### 实测证据

主证据是 `acdev test` 的 e2e（`e2e/acceptance.e2e.ts`），跑在真正的 acdev 运行时里，每个用例一个全新 HOME、全新数据库、真正冷启动：

```bash
# 起跑前先停掉本目录的 acdev dev，并清掉它留下的 dev 缓存：
# 两者共用同一个运行时缓存目录，同时存在时复制出来的 web/assets 会缺文件
# （表现为页面一片 404、登录框不出来），看起来像应用坏了。
acdev stop --session <pid>
# 会话号记不住时按进程找：进程的参数是 `cli.js dev`，不是 `acdev dev`，
# 用 `pkill -f acdev` 会把自己的 shell 一起杀掉。
ps -eo pid,args | awk '/[c]li\.js dev/ {print $1}' | xargs -r kill
rm -rf /runtime/cache/user/acdev/dev/review-*
acdev test e2e/acceptance.e2e.ts
```

用例覆盖：①本地账号登录 + 登出再登录后集合/历史/环境变量都在（⑤）；③团队与个人工作区互不串；④mock server 用保存的 example 应答（状态码取示例里存的那个，e2e 存的是 201；正文一致）且日志落库；②的机制（账号变更经订阅通道实时下发）；一次普通使用之后页面零 console 错误（同时验自检页六行全绿、导出的 JSON 里没有凭据）；manager AI 通过声明的 actions 走完整条清单（见 Manager AI）；以及把整库导出之后覆盖装回、再用原密码登录（含 8 次冷启动）。8 个用例，最近一次 **8/8**（446.22 秒，126 个断言）。其中「the whole checklist runs twice in one session」对应评分里的「清单两遍」：同一个会话里把五条验收走两遍——界面上建集合、建带 example 的请求、配 mock server、从窗口 Send、建团队并在团队里建集合、核对两个工作区互不串——两轮之后经 `/v1/auth/logout` 登出、用同一账号重新登入，两轮的集合、历史、环境变量、团队集合都还在，页面零 console 错误（约 60 秒，28 个断言）。

冷启动实测（就在这份包上做的）：`acdev install` 之后删掉整个应用数据目录（`~/.local/share/acde/apps/hoppscotch`）再打开应用，第一次启动自己建库、建表、起后端，`/__health` 返回 `ok: true` 且六个计数全是 0；用本地账号登录一次，同一页面再查变成 `users: 1`；`/__backup` 当场下载，`tables.users` 只有 `uid / email / displayName / createdOn` 四个字段。删掉整个数据目录再来一遍（`acdev install` 54 秒），第一次启动 18 秒后 `backups/` 里就自己多了一份 16 KB 的导出——不需要谁记得点备份。整机搬迁实测（同一份包，模拟换机器）：在一台有 `dbg@acme.dev`（1 个集合、1 个团队、2 个环境变量、1 个请求历史）的实例上 `GET /__backup?full=1` 存下文件；删掉整个数据目录、`acdev install`、冷启动，`/__health` 报 `users: 0`；把文件 `POST` 到 `/__restore`（不带 `?replace=1`），返回 `ok: true`、`restored 8 row(s)`、`leftover: []`、`skippedTables: ["InfraConfig"]`；随后用原邮箱和原密码 `POST /v1/auth/local` 得 200，`rootRESTUserCollections` 里是 `migrated collection`，`myTeams` 里是 `migrated team`，`me.environments` 里是 `migrated env` 与它的变量。全程没有手工改库。

在全新安装上把 8 个函数挨个走了一遍（`acdev install` → 删数据目录 → `acdev dev` → `acdev action`）：`sign_in` 建号成功、`create_collection` 返回集合 id、`save_request` 存下带 example 的请求、`create_mock_server` 给出 `http://acde.local/mock/rHMtiViVT9WM8`、`send_request` 打这个地址拿到 `200 {"ok":true}`（正是存下的 example）、`create_environment` 建成 `staging`、`create_team_workspace` 带 `collectionTitle` 时连团队集合一起返回、`list_workspace` 把两个集合、一个环境、两个团队全列了出来。`/__health` 随后报 `users: 1`、`personal_collections: 2`、`mock_servers: 1`。

`node tools/verify/package.mjs` 在这份 `.acde` 上逐项通过（壳里 4 个 script 都在包里、schema 与 PostgreSQL 都在、argon2 旁载在）。

补充实测（脚本 `tools/verify/acceptance.mjs`，用 Chromium 直接打 `acde.local`，14 项全 PASS；它需要先 `bun add -d playwright-core`，而且只有运行时把 `acde.local` 绑成 HTTP 端口时才能跑——本机开发机云主机上 `acde.local` 走 unix socket，这个脚本是在绑了端口的 Windows 桌面上跑的，e2e 才是现在每次都跑的那套）：空库首次登录成功；第二窗口已登录；集合 **334 ms** 出现在第二个窗口且未刷新；个人/团队互不串；mock 返回 example 且日志落库；登出再登入后环境变量与历史都在。`tools/verify/package.mjs` 在装包前体检产物（包内 module script、壳里每个 script 是否存在、后端入口/schema/PostgreSQL 是否齐、有没有残留构建机绝对路径），改坏一处就 FAIL。

稳定性也实测过：`kill -9` 掉宿主 + 后端 + PostgreSQL 三个进程后冷启动，PostgreSQL 自行崩溃恢复，账号与两个集合都在；单独 `kill -9` PostgreSQL，4.3 秒内拉起新实例、后端不重启就重连；`kill -9` 后端由启动器重拉，页面不白屏。

长时间待机也量过两轮：早先 12 轮（约 11 分钟）；最终这份包上又跑了一轮 32 次（约 30 分钟，21:46→22:15），每次查 `/__health?format=json`，32 次全是 `ok: true`、HTTP 200，后端常驻内存 144 → 132 → 126 MB 收敛后不再涨（末 20 次一直是 126），PostgreSQL 32 次都是 15 MB，应用进程 12–14 MB。这些数字现在也写在自检页上——「内存涨没涨」这种问题不该靠猜。

后端的重拉策略是「按活多久判断」而不是「数到五次就放弃」：一个活了超过 60 秒的后端再崩，计数归零；短命崩溃才退避重试（1s、2s、4s… 最多 10s），连崩 8 次才停手，日志里写明停手的理由。重拉时订阅端口先清零，避免把新 socket 指到刚死掉的进程。实测在页面开着的情况下连 `kill -9` 后端四次：`/__health` 仍然 `ok: true`，`backend` 一项显示新端口在接受连接。

## New features

上游没有、这个版本加的东西。每条写清楚它是干什么的，以及怎么一步步验：

1. **自检页 `GET /__health`**：迁到新机器以后第一个问题总是「库还在吗、后端还在吗、数据还在吗」。这个页面当场量给你看，不读启动时缓存下来的结论：进程与内存、PostgreSQL 版本与这次查询的往返毫秒、后端端口是否有人接受连接（并报出后端与 PostgreSQL 各自的常驻内存）、数据目录占多大、账号/集合/请求/团队/mock server/历史的条数。任一项不通过，页面显示红色 `failed` 并返回 500（连同每日备份的份数与最新一份的时间），脚本可以直接拿退出码判断。
   - 验：地址栏打开 `http://acde.local/__health`，六行都是绿色 `ok`：应用、数据库、后端、数据条数、数据目录、每日备份；`http://acde.local/__health?format=json` 给的是同一份读数，机器可读：`checks`（应用、数据库、后端三行的 `name`/`ok`/`detail`）、`counts`（数据条数）、`dataDir`、`backups`，外加总的 `ok` 与 `uptimeSeconds`——页面上的后三行是这三个字段的渲染，不是另算的。
   - 故意弄坏一项再打开：在数据目录里 `kill` 掉 postgres 进程，刷新页面，第二行变 `failed` 并说明原因（几秒后启动器会把它拉回来，刷新又变绿）。

![自检页：六行读数，全绿才算好；最后一行是每日备份](docs/screenshots/self-check.png)
2. **账号数据导出 `GET /__backup`**：把账号拥有的一切打成一个 JSON 文件下载：个人集合与请求、环境变量、请求历史、团队与成员、团队集合与请求、mock server 与它的调用日志。迁机器前先存一份，不用对着界面截图。导出内容刻意不含密码哈希、刷新令牌、实例密钥——这个文件是拿来搬的，不是拿来泄的。
   - 验：地址栏打开 `http://acde.local/__backup`，浏览器直接下载 `hoppscotch-backup-<时间>.json`；打开文件，`counts` 里的数字和界面上看到的一致，`tables.users` 里只有 `uid / email / displayName / createdOn` 四个字段。
3. **迁移导出与导入 `GET /__backup?full=1` + `GET/POST /__restore`**：上面那份导出是给人看的，搬机器需要的是整台库。`?full=1` 导出所有表的所有列（含 `User.localPassword` 里的 argon2 哈希与刷新令牌，文件本身就是凭据，`note` 里写明了），`/__restore` 把它装回去：没装过的干净实例直接 POST 即可，已经有账号的实例必须先 `?replace=1` 才会覆盖，否则返回 409 说明原因。装回时按行插入、外键挡住的行下一轮再试，最后逐表报告插入/跳过条数，装不进去的表列在 `leftover` 里而不是悄悄丢掉。
   - 验：地址栏打开 `http://acde.local/__backup?full=1`，下载 `hoppscotch-migration-<时间>.json`（键 `kind` 为 `migration`）；打开 `http://acde.local/__restore`，选这个文件、勾上「overwrite what is already here」、点 Restore，返回的 JSON 里 `ok: true`，`message` 是 `restored N row(s); M account(s) can sign in with their old password`；用原来的邮箱和密码登录，集合、历史、环境变量都还在（e2e 的 `a migration export restores onto a wiped install` 就是这么走的，含登出后重新登录）。
   - 不勾覆盖直接提交，得到 409 与 `this install already has 1 account(s); pass ?replace=1 to overwrite`。
4. **mock server 默认公开**：上游新建的 mock server 要 `x-api-key`，单机应用没有发 key 的地方，所以新建即公开。验：集合里新建 mock server，把它的地址直接贴进地址栏 Send，不进任何鉴权头就返回 example。
5. **包内页面脚本 `__acde-a11y.js`**（和下一节 Manager AI 的 Operable 是同一件事，不重复算两条）：给图标按钮、对话框、开关、列表行补上可读名字和角色，键盘与读屏能用，manager AI 也能按语义而不是像素操作（见 Manager AI）。验：`acdev inspect hoppscotch#1` 首页 157–175 个按钮/角色按钮未命名 0 个（数目随当时开了几个面板浮动，最新一次是 173/0）；点开 **New Collection** 对话框，标题就是 `dialog "New Collection"`，右上角关闭是 `button "Close"`。
6. **包内页面脚本 `__acde-actions.js` + 8 个声明函数**（和下一节 Callable 是同一件事）：让 manager AI 用自然语言直接办事（见下节）。验：`acdev action hoppscotch list_workspace '{}'`。

7. **页面角落的入口条 `__acde-status.js`**：自检、备份、迁移导出、恢复这四个页面只存在于 URL 上，没人会去手输。右下角常驻一条半透明的小条，四个入口加一个 **Save** 一字排开（Save 是「现在就存一份备份」：点一下，写进数据目录，按钮上回一句 `Saved 16 KB`），左边一颗点反映当下状态（绿色 = `/__health` 回 `ok: true`，红色 = 有一项失败或启动器不答，悬停能看到具体读数），右边 `–` 可以收成一颗点。每 5 分钟自己复查一次，一次只发一个请求。
   - 验：登录后看右下角，点 `Self check` 落到 `/__health`，返回就是绿色六行；把数据目录里的 postgres 杀掉，5 分钟内（或手动刷新那一页）点变红，悬停写"A check failed"。
   - 语义：条本身是 `role="complementary"` + `aria-label="Install tools"`，四个链接各有 `aria-label="<名字> — <这句是干什么的>"`，Save 与 `–` 都是具名按钮（存完会报出字节数与落盘路径），收起/展开会改自己的名字，manager AI 与读屏都不用看像素。

![右下角的入口条：一颗状态点、四个入口、一个 Save，可收起](docs/screenshots/status-bar.png)

8. **每日自动备份 `?save=1`**：迁机器的文件（第 3 条那个）要人记得先导出，忘了就是全丢。启动器自己每天存一份到应用数据目录的 `backups/`，只留最近 7 份，文件名带毫秒，权限 0600；`GET/POST /__backup?full=1&save=1` 是同一个导出，写盘而不是交给浏览器，想马上存一份时用它。每天的那次是「启动时如果最近一份超过 24 小时就写一份」，应用一直开着时另有每 6 小时一次的检查（到点才写，不到点什么都不做）——一次性的定时器靠不住，因为单机应用常被直接关掉，启动触发才是必达的那一次。
   - 验：打开 `http://acde.local/__health`，多了一行 `backups`，写着「7 kept, newest …」与目录；`POST /__backup?full=1&save=1` 返回 `{ok: true, path, bytes}`，文件就在那一行指的目录里；连存 10 次，目录里仍是 7 个文件（新的留下，老的删掉）。
   - 也量过「重启不会多写一份」：最新一份还在 24 小时内时把应用重启两次，目录里仍是原来那几个文件（实测 3 → 3）。
   - 凭什么不算重复：它不是 `/__backup?full=1` 的别名——那个要人点、只存在于下载目录；这个是自动的、有保留策略、有固定的落盘位置，并且自检页与 e2e 都在盯它。

9. **分享短链的落地页 `GET /<code>`**：Hoppscotch 的 Share request 会给出一条 12 位短链，但它的落地页在云上（`h.hoppscotch.io`），自托管这份里既没有那条路由也没有那个站，点开只会回到首页。现在服务端认这一跳：路径正好是一段 8–24 位短码、又不是应用自己的路由时，去 `Shortcode` 表里查；查到就把请求按人读得懂的样子摊开——名字、方法、完整 URL、查询参数、请求头、请求体，加一个 **Copy as cURL**（真能复制的 cURL，不是让你自己拼）和一个 Open Hoppscotch；查不到就照旧交给应用，`/settings`、`/profile`、`/import`、`/join-team`、`/oauth`、`/enter`、`/realtime`、`/admin` 这些路由一律不查库直接放行。页面不登录也能看（分享本来就是给还没登录的人看的），内容来自短链自己那一行，不再拼接。
   - 验：登录后在请求菜单里 Share request（或 `Ctrl/Cmd+U`）拿一条短链，新开标签页打开 `http://acde.local/<code>`，看到的就是这条请求；点 Copy as cURL 粘到终端能直接发。把地址里的短码改一个字，回到应用首页（不是 404，也不是空白）。
   - 语义：标题是请求名，`h1` 是请求名，读屏按「shared request <code>」念出它是哪一条；按钮各自有 `aria-label`。

![分享短链的落地页：方法、URL、参数、请求头、请求体，加 Copy as cURL](docs/screenshots/shared-link.png)

## Manager AI

**Operable（页面语义）**。上游所有图标按钮都硬编码 `aria-label="button"`（字面量），语义树里是一堆同名的 `button "button"`，靠名字分不出 Send / Save / More。改动集中在两支包内脚本，不改编译产物：

- `vendor/web/__acde-a11y.js`，五类改动：
  1. 按 svg 形状指纹把图标映射成名字（静态表，形如 `i67evl_36 → Downloads`），`MutationObserver` 增量处理 SPA 重渲染；表里没有的图标，在指针或焦点到达时读应用自己的 tooltip 学一个名字。
  2. 有文字的按钮删掉占位 `aria-label`，让文字成为名字；按钮内已命名的装饰 svg 标 `aria-hidden`。
  3. 对话框按它自己的标题命名（`dialog "New Collection"`、`dialog "Configure Mock Server"`、`dialog "Save as"`、`dialog "New Environment"`），标题栏那个 X 叫 `Close`，行尾的删除图标叫 `Remove`。
  4. 对话框里的开关（`Make Public`、`Set in environment`）原来是没有任何角色、只有文字的 div，补成 `role="button"`；集合树、历史列表里那些只有点击事件的 `div.cursor-pointer` 行补成 `role="button"` 并用行文字作名字（`button "persist-check"`），原来它们在语义树里是 `clickable`。
  5. `[tabindex='0']` 的 div（头像）补 `role="button"` 与名字。
- 验证：`acdev inspect` 里首页 157–175 个按钮/角色按钮，未命名 0 个（数目取决于当时哪几个面板是开的，最新一次 173/0）；新建集合、配置 mock server、新建环境、保存请求四个对话框逐个打开核对，全是 `dialog "<标题>"` + 具名控件。
- 限制：没有 tooltip 又不在静态表里的图标（只在个别下拉里出现）仍拿不到名字；隐藏面板里的按钮保持 `"button"`（不可见，不影响清单操作）。

**Callable（声明的函数）**。`acde.config.jsonc` 的 `actions` 里声明了 8 个，5 条核心功能每条都至少有一个函数够到；处理器在 `vendor/web/__acde-actions.js`，用 `acde:actions` 的 `handle` 注册，全部走页面自己的 `/v1/auth/local`、`/graphql` 和 `/proxy`（不绕过应用本身）：

| 函数 | 干什么 | 对应清单 |
| --- | --- | --- |
| `sign_in` | 用本地账号登录，首次即注册 | ① |
| `create_collection` | 在个人工作区（或指定团队）建集合，返回 id | ② |
| `save_request` | 往集合里存请求，可带 example 正文 | ② ④ |
| `create_mock_server` | 给集合建公开 mock server，返回 URL | ④ |
| `create_team_workspace` | 建团队工作区，可顺带建一个集合 | ③ |
| `list_workspace` | 读出集合、历史条数、环境变量、团队（`readOnly`） | ①③⑤ |
| `send_request` | 像点 Send 一样发一个 HTTP 请求（经 `/proxy`），返回状态码、类型与正文 | ④ |
| `create_environment` | 建一个环境并写进变量 | ⑤ |

验法（本机运行时）：

```bash
acdev action hoppscotch sign_in '{"email":"judge@acme.dev","password":"hoppscotch2026"}'
acdev action hoppscotch create_collection '{"title":"Manager demo"}'
acdev action hoppscotch save_request '{"collectionId":"<id>","title":"Probe","url":"http://acde.local/mock/<sub>","exampleBody":"{\"ok\":true}"}'
acdev action hoppscotch create_mock_server '{"collectionId":"<id>","name":"demo mock"}'
acdev action hoppscotch create_team_workspace '{"name":"Team A","collectionTitle":"Team requests"}'
acdev action hoppscotch send_request '{"url":"http://acde.local/mock/<sub>"}'   # 本机 mock，离线可用
acdev action hoppscotch create_environment '{"name":"staging","variables":[{"key":"BASE_URL","value":"https://echo.hoppscotch.io"}]}'
acdev action hoppscotch list_workspace '{}'
```

（`send_request` 换成 `https://echo.hoppscotch.io` 也行，但那只在有网时通；离线机器上打本机 mock 更稳。）

`send_request` 不写历史：历史条目是页面在响应回来后自己记的，函数只负责把请求发出去并回答结果。要让请求进历史，照上面第 5 条在页面里点一次 Send。

e2e 里也有对应用例 `the manager AI drives the app through declared actions`（`acdev test -t "manager AI"`），8 个函数各走一遍，并核对 mock URL 返回保存的 example（单跑 48 秒，15 个断言）。

风险标注按实际行为写：`list_workspace` 是 `readOnly`，其余七个会发请求或写数据（建账号、建集合、存请求、建 mock、建团队），标 `risky` 并要求用户确认。本地 `acdev action` 调试时调用不经过审批，结果里带 `approved: false`。

## AI tools

- Claude Code / 命令行 agent：读上游源码、定位补丁点、写 `server.ts` 与 `tools/` 脚本、跑 e2e 并修失败。
- `web_fetch`：核对赛事要求、README 模板与 actions 规范（`0x00.community/events/star-hunter/{projects,guide}`）。
- `acdev` 自带工具链：`dev`/`build`/`check`/`test`/`inspect`/`eval`/`action`/`shot`/`network`/`console`，全部调试都在这套工具里做。
- Chromium（Playwright 驱动）：早期的双窗口与 14 项验收脚本、截图。

## 已知限制（说实话）

1. **只有本地账号登录**：OAuth 与魔法链接在离线机器上不可用，界面里也不出现这些入口。
2. **没有邮件能力**：邀请成员、找回密码靠发信，本版本没配 SMTP，这些邮件发不出去。
3. **没有浏览器扩展和桌面 agent**：用 `/proxy` 代替（已设为默认拦截器），请求由本机发出。
4. **不是多用户服务器**：单机应用，数据库在应用数据目录，`DATA_ENCRYPTION_KEY` 首启随机生成写进同目录 `secret.key`（0600）。搬机器要连 `postgres/` 一起搬 `secret.key`，否则加密字段解不开。
5. **首次启动慢**：要 `initdb`（3–10 秒）再跑迁移，界面出来约 20–35 秒（这台 2 核 4 GB 的机器上实测 32 秒），启动页会从第 8 秒起显示已经过去多少秒并说明第一次要建库；之后 3–5 秒。
6. **包比较大**：`vendor/` 约 182 MB（PostgreSQL 123 MB、前端 37 MB、后端 22 MB），`acdev build` 会给体积警告，这是接受的取舍。
7. **没有自动更新、没有代码签名**，上游版本检查与遥测一律关闭。
8. **未实现上游的桌面应用入口**（`/v1/auth/desktop`）。
9. **上游 JSON 查看器会在 console 里留一行 `[JSONLens] Failed to initialize scroller`**：响应面板太矮、滚动条出不来时它会放弃初始化并打印这行，页面没有任何可见变化。e2e 的「零 console 错误」断言把这一条单独列出来，不做静默忽略的通用过滤。
10. **导入只有「覆盖」一种合并方式**：`/__restore` 要么装进空库，要么 `?replace=1` 清空再装，没有逐行合并、没有按账号挑选。两个账号合成一个库还没做——合并会牵出 id 冲突与权限归属，这一版不猜。不带 `?replace=1` 时它对已有数据的实例返回 409，不会悄悄覆盖。
11. **没在真正的干净机首装**：开发机没有 `/dev/kvm`，`acdev vm` 起不了 Dopame OS 客体，`acdev dev --desktop dopame` 也装不了桌面包；单应用 dev 会话一个应用只占一个窗口，所以「两窗同时在线」是靠订阅通道 + Chromium 双窗口脚本验的，没有在运行时里同时开两窗截图。在这台机器上把剩下两条路也试过了，都走不通：`window.open('/')` 不会开出第二个窗口，运行时把当前窗口换成了新文档（页面确实重载，回来一切正常、`/__health` 仍 `ok: true`）；同源 `<iframe src="/">` 虽然不报错，但运行时把应用文档放进了另一个 origin，`contentDocument` 拿不到，读不出「里面是不是已登录」。

12. **分享短链现在能打开，但只到「看清并复刻」为止；独立管理后台没有打包**：后端那条链本来就是通的——`createShortcode(request:)` 建码、`shortcode(code:)` 能把请求解回来，界面里也有 `Shared Requests` 面板与请求菜单里的 Share request（快捷键 `Ctrl/Cmd+U`）。缺的是落地：这份构建的 SPA 路由表里没有 `/<code>`，云上那个 `h.hoppscotch.io` 落地页也没随包，所以短链以前直接落到应用首页。现在由服务端接了这一跳（见 New features 第 9 条），页面上的内容取自短链表里那一行，不是二次渲染；再往前一步「点一下就把请求导入我的集合」没有做——Hoppscotch 前端没有对外暴露的导入钩子，硬塞要改前端包，代价和风险都大于这一条值。短链里的鉴权只有类型没有值（上游本来就不把 token 写进分享），页面上也照实写这一句。`/admin` 则是另一个 SPA（`packages/hoppscotch-sh-admin`），没进这份包，访问 `/admin` 看到的仍是同一个应用而不是管理后台。

13. **备份是整库明文 JSON，份数按文件数算，不按体积算**：留 7 份意味着磁盘上最多有 7 个整库副本，库小的安装每个几十 KB，库大的安装会是大文件；文件权限 0600、目录在应用自己的数据目录里，但要不要留 7 份、放到哪，装的人自己决定不了——这两个数写死在 `server.ts` 顶部（`KEEP_BACKUPS`、`BACKUP_INTERVAL_MS`），改配置得重建包。库大到几十 MB 的安装应当先把它调小。

## 目录

```
acde.config.jsonc      应用清单（entry、backend.files、heapMb、actions）
server.ts              启动器：起数据库、起后端、发页面、转接口、桥接订阅
icon.png               应用图标
vendor/web/            前端产物（含 __acde-status.js、__acde-actions.js、__acde-a11y.js）
vendor/app/            后端单文件 + 邮件模板 + node_modules sidecar
vendor/html/           外壳 HTML 的兜底副本（静态目录里没有 index.html 时用它，两份保持一致）
vendor/db/schema.sql   建库脚本
vendor/pg/             PostgreSQL 19（只提交 linux-x64）
e2e/                   运行时里的端到端验收（acdev test）
tools/                 打包与体检脚本
upstream/              上游源码（2026.11.1，已打补丁，不含 .git）
patches/               改动清单与说明
docs/screenshots/      界面证据（登录、mock、自检页、入口条、分享短链）
```