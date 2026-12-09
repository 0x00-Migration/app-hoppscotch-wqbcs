# 相对上游改了什么

上游：Hoppscotch `2026.11.1`（`hoppscotch/hoppscotch`）。本仓库的 `upstream/` 是它的源码树，去掉了 `.git`，打了下面这些补丁。除此之外业务代码没有改动，界面、集合、请求、mock、历史、环境变量等全部是上游原样。

每一条都写了「为什么」，因为它们不是随手改的：要么是离线机器上没法用，要么是 Dopame 的运行时和浏览器的差异。

## 后端（`upstream/packages/hoppscotch-backend`）

### `prisma/schema.prisma` + `prisma/migrations/20261209113910_local_password_auth/`

`User` 表加一列：`localPassword String?`。存 argon2 的哈希，不是明文。迁移只做 `ALTER TABLE "User" ADD COLUMN "localPassword" TEXT;`，空值表示这个账号还没有本地密码（比如以后从别的登录方式接管过来的账号）。

为什么：上游的 `User` 只有 provider + providerAccountId，没有任何可以放密码的地方。

### `src/auth/dto/local-signin.dto.ts`（新增）

邮箱 `@IsEmail()`，密码 `@IsString()` + `@MinLength(8)` + `@MaxLength(128)`。

### `src/auth/auth.service.ts`

新增 `signInLocalAccount(email, password)`：

- 账号不存在 → 建号（`createLocalUser`，argon2 哈希）并返回 token 对；
- 账号存在且有 `localPassword` → `argon2.verify`，失败返回 `AUTH_INVALID_CREDENTIALS`（401）；
- 账号存在但没有 `localPassword` → 这次登录即为它设置密码（第一次接管）。

另外 `bcrypt` 的 import 改成 `bcryptjs`。为什么：`bcrypt` 是原生模块，在 Bun 里加载会失败；`bcryptjs` 是纯 JS 实现，接口一致（`hash` / `compare`）。

### `src/auth/auth.controller.ts`

新增 `POST /v1/auth/local`：`authProviderCheck(LOCAL)` 后调 `signInLocalAccount`，再用上游原有的 `authCookieHandler` 种 `access_token` / `refresh_token` 两个 http-only cookie。

为什么：这样登录成功后前端走的还是上游那套 cookie 会话，不用改任何鉴权逻辑，第二个窗口天然也是登录状态。

### `src/auth/helper.ts`、`src/errors.ts`、`src/infra-config/helper.ts`

- `AuthProvider` 枚举加 `LOCAL`；
- 错误码加 `AUTH_INVALID_CREDENTIALS = 'auth/invalid_credentials'`；
- `getAuthProviderRequiredKeys` 加 `[AuthProvider.LOCAL]: []`（本地登录不依赖任何外部 key，否则启动时会被判定为「配置不全」而把 provider 列表清空）。

### `src/user/user.service.ts`

`createLocalUser(email, passwordHash)` 与 `setLocalPassword(uid, hash)`：建 `User` 行 + 一条 provider 为 `local` 的 `Account` 行，displayName 取邮箱前缀。

### `src/decorators/gql-user.decorator.ts`

`@GqlUser()` 现在同时支持 GraphQL 和 REST：

```ts
export const GqlUser = createParamDecorator(
  (data: unknown, context: ExecutionContext) => {
    if (context.getType<string>() !== 'graphql') {
      return context.switchToHttp().getRequest().user
    }
    const ctx = GqlExecutionContext.create(context)
    const { req, headers } = ctx.getContext()
    return headers ? headers.user : req.user
  }
)
```

为什么：上游 `/auth/verify-token`、`/auth/refresh`、`/auth/verify/admin` 和 `/auth/desktop` 都是 REST 路由，却用了这个装饰器。REST 请求没有 GraphQL context，`req` 是 `undefined`，于是拿到 `undefined` 用户——`verify-token` 直接 500，`refresh` 404。应用启动时会调 `verify-token`，不修的话每次启动都在控制台留一个 500。

### `package.json`

`"bcrypt": "6.0.0"` → `"bcryptjs": "3.0.2"`。

## 前端（`upstream/packages/hoppscotch-common`、`hoppscotch-selfhost-web`）

### `src/platform/auth.ts`

`AuthPlatformDef` 加可选的 `signInWithLocalAccount?(email, password)`。

### `src/components/firebase/Login.vue`

- provider 列表里加 `LOCAL`（「Continue with local account」）；
- `mode === 'local'` 时渲染邮箱 + 密码表单；
- 处理 `auth/invalid_credentials`（密码错）、`invalid_email`、400 密码过短，各自给 toast。

### `locales/en.json`、`locales/cn.json`

新增 `continue_with_local`、`local_account_description`、`local_account_unavailable`、`invalid_credentials`、`password_too_short`、`password`、`sign_in`。

### `hoppscotch-selfhost-web/src/platform/auth/web/index.ts`

实现 `signInWithLocalAccount`：`POST ${VITE_BACKEND_API_URL}/auth/local`（`withCredentials`），成功后调上游的 `setInitialUser()` 走正常登录流程。

一处坑记在这：这个函数不能和对象方法同名（会自己调自己，无限递归），所以实现叫 `performLocalSignIn`。

### `hoppscotch-selfhost-web/src/main.ts`

默认拦截器 `browser` → `proxy`，并移除 Extension / Desktop Agent 两个拦截器。

为什么：浏览器里直接发请求会被 CORS 挡（官方提示的第三个坑）。`proxy` 把请求交给应用自己的 `/proxy` 端点，由本机发出，不受 CORS 限制。移掉的两个拦截器在 Dopame 里找不到对应的宿主。

### `hoppscotch-selfhost-web/vite.config.ts`

`sourcemap: false`。产物从 122 MB 降到 36 MB，且不把源码映射一起发出去。

### `src/lib/sync/index.ts`（**这条最关键**）

`startListeningToSubscriptions()` 以前在 `startSubscriptions` 还没装上时只打一条警告就丢掉请求；而「该订阅了」的信号（登录事件、同步开关）比各 syncer 的 `setupSubscriptions()` 早到，于是**整个应用从来没真正订阅过**——表现就是一个窗口改了集合，另一个窗口不动。

改成：先记下「有人要订阅」，等 `setupSubscriptions()` 装好启动函数后在**下一个 tick** 补上；重复启动前先停旧的，避免叠加多条订阅。

```ts
// lib/sync/index.ts（节选）
let waitingToStart = false            // 声明必须在上面的 subscribe 之前，否则同步回调里读到它会是 TDZ

function setupSubscriptions(func: () => () => void) {
  startSubscriptions = func
  if (waitingToStart) {
    waitingToStart = false
    setTimeout(() => startListeningToSubscriptions(), 0)   // 让模块图先评估完
  }
}
```

两处细节都是踩出来的：

- `waitingToStart` 如果声明在 `shouldSyncObservable.subscribe(...)` 之后，那个订阅会同步回调、回调里读 `waitingToStart`，压缩后就是 `ReferenceError: Cannot access 'a' before initialization`，每个 syncer 一次，5 条，订阅全部没起来。
- 补启动必须延到下一个 tick：`setupSubscriptions()` 是在模块求值阶段被调用的，此时同层模块的 `const` 可能还没初始化，立刻订阅会撞上别的 TDZ。

验证：两个窗口同时开着，窗口 1 新建集合，窗口 2 不刷新即出现在列表里；后端日志能看到两条 `subscription channel opened`，以及 `start` 到 21 号订阅。

### `upstream/.env`

```
VITE_BASE_URL=http://acde.local
VITE_BACKEND_API_URL=/v1
VITE_BACKEND_GQL_URL=/graphql
VITE_BACKEND_WS_URL=ws://acde.local/graphql
VITE_ALLOWED_AUTH_PROVIDERS=LOCAL
```

全部同源相对路径，构建产物里不写死端口。

## 应用外壳（本仓库新增，不属于上游）

| 文件 | 作用 |
| --- | --- |
| `acde.config.jsonc` | 应用清单：`entry: "/"`（所有导航都走后端）、`multiple: true`（允许第二个窗口）、`backend.files` 带上前端/后端/建库脚本/PostgreSQL |
| `server.ts` | 启动器：`initdb` → 起 PostgreSQL → 建库并执行 `schema.sql` → 起 NestJS（退出即重启，最多 4 次）→ `Bun.serve` 发静态文件、转 `/v1` `/graphql` `/mock` `/proxy`、桥接 `ws /graphql` |
| `tools/bundle-backend.ps1` | 把 NestJS 的 2932 个模块打成 18 MB 单文件；原生模块（argon2）与 Nest 的可选集成保持 external |
| `tools/rewrite-absolute-requires.mjs` | 编译产物里 `require("src/utils")` 这种绝对导入改写成相对路径，否则打包器会顺着 `baseUrl` 摸回 TypeScript 源码 |
| `tools/pg/` | 下载并取出 PostgreSQL 19 的二进制，供 `vendor/pg/` 使用 |
| `vendor/db/schema.sql` | 23 个 prisma 迁移按目录名拼成的一份建库脚本 |