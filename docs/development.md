# 开发约定

写代码时的具体约定，按需阅读。总的规矩见 [AGENTS.md](../AGENTS.md)；表结构的约定见[数据表 · 约定](data-model.md#约定)，接口的约定见[接口 · 约定](api.md#1-约定)。

## 1. 结构与分层

### 1.1 目录

按领域分模块：同一件事的接口、业务逻辑、查询和测试放在一起，改一个功能通常只动一个目录。

```text
app/                    页面（React Router）
  api.server.ts         页面在进程内调用 /api/v1 用的客户端
  routes/               路由模块；只有这个页面用的组件放在路由文件旁边
  components/           两个以上页面共用的组件；ui/ 是 shadcn/ui 的组件
server/
  main.ts               进程入口：用 react-router-hono-server 把 Hono 应用和 React Router 接在一起
  app.ts                组装 Hono 应用：挂上中间件和各模块的路由；接口测试直接对它发请求
  modules/              业务模块，一个领域一个目录
    members/            例：群、成员同步、冻结与恢复
      routes.ts         接口定义：createRoute 和处理函数
      service.ts        业务逻辑；模块对外只暴露服务文件导出的函数
      service.test.ts
    auth/  users/  boards/  threads/  posts/  uploads/
    search/  notifications/  events/  moderation/  admin/  levels/
  agent/                成员的 Agent 用的 /mcp 和 /llms.txt：每个工具在进程内调一个 /api/v1 的接口，挂在 main.ts 里（app.ts 不能反过来引用它）
  platform/             和业务无关的基础设施：数据库连接、错误类型、日志、设置、邮件、图片处理
db/migrations/          SQL 迁移
db/types.ts             kysely-codegen 从数据库生成的类型
scripts/                bootstrap、mock-bot 等命令
test/                   Vitest 的全局准备：测试用的数据库；整个仓库都要守的规矩的测试
```

- 模块里的文件按需拆。小模块有 `routes.ts` 和 `service.ts` 就够了；业务多了按子领域拆出服务文件，接口跟着拆成 `<子领域>-routes.ts`，`service.ts` 留下模块的核心。比如 `threads/` 的 `service.ts` 是一个帖子和它的楼层，`posting.ts` 是发帖和回复，`review.ts` 是审核，`polls.ts` 和 `poll-routes.ts` 是投票。schema 多了再拆出 `schemas.ts`。出现新的领域才新建模块。
- 按领域分，不按调用方分。bot 用的接口放在它操作的领域里，比如成员同步在 `members`，口令确认在 `auth`。
- 文件名用小写加短横线。测试和被测的文件放在一起，命名为 `*.test.ts`。
- `scripts/` 里的命令不经过打包，由 Node 直接运行 TypeScript。所以相对 import 一律写上 `.ts`、`.tsx` 后缀，也不用 enum 这类需要编译的语法；这两条由 oxlint 和 tsconfig 检查。

### 1.2 依赖方向

依赖只能单向：页面 → `/api/v1` → 接口（`routes.ts` 等接口文件）→ 服务（`service.ts` 等服务文件）→ 数据库。不能反过来，也不能跳层。

- **页面**（React Router 的路由模块）：loader 和 action 在进程内、浏览器里的点击和输入从外面，都调用 `/api/v1`，不直接调用服务，也不查数据库。这样网页能做的事，bot 一定也能做。loader 和 action 里的调用方式是 `context.get(apiContext)` 拿到的 Hono `hc` 客户端：它带着访客自己的 Cookie 等请求头，经 `app.request()` 在进程内完成，类型来自接口定义。登录、退出这类会写 Cookie 的接口，action 要用 `cookiesFrom()` 把 Set-Cookie 转给浏览器。
- **MCP 的工具**（`server/agent/`）和页面一样：带着令牌的持有人在进程内调 `/api/v1`，不直接调用服务，权限、限额和操作日志都和接口一致。
- 关页面时也要送达的请求（阅读记录）由浏览器直接用 `fetch` 加 `keepalive: true` 调 `/api/v1`，页面卸载后请求照样发出。同源请求带着 Cookie 和 Origin，认证和 CSRF 检查照常。
- **接口**（Hono + `@hono/zod-openapi`）：校验参数、认证和鉴权，然后调用服务、返回结果，不写业务逻辑。
- **服务**：业务逻辑都在这里。一个业务动作一个函数，事务也在这里开。服务不碰 HTTP：不读请求头，不返回响应对象，参数是普通的值，出错就抛业务错误。
- **谁能做什么**：帖子和楼层的规则都在 `threads/rights.ts`，一条规则一个函数，返回不行的原因或 `null`。服务用它拒绝，接口用同一条算出 `can`（自己能做的操作），页面只按 `can` 显示，不自己按角色和等级算；版块同理，看 `can_read` 和 `can_post`。
- **数据库**：用 Kysely 访问，类型由 kysely-codegen 生成（`scripts/codegen.ts`）。取值固定的列，类型就是 CHECK 列出的那几个值；代码里的取值列表和它对不上时类型检查通不过。接口的响应也用 `z.enum` 列出取值，不写 `z.string()`，页面才能按值写全。
- `platform` 不依赖任何业务模块，业务模块可以用 `platform`。
- 页面只能引用业务模块里不查库的规则和类型（如 `coins/rules.ts`、`users/customization.ts`、`notifications/types.ts`）和 `platform/site.ts`，以及只在服务端的文件里要用的 `auth/routes.ts`、`platform/env.ts`、`platform/log.ts`；`platform` 不能引用业务模块。这两条由 oxlint 检查（`.oxlintrc.json` 的 `overrides`），页面要用新的纯规则文件时把它加进那里。这些文件会打进网页的脚本，所以它们自己也不能引用任何包，由 `server/conventions.test.ts` 检查。

### 1.3 模块之间

- 一个模块只通过另一个模块的服务文件（`service.ts` 和拆出的子领域文件）导出的函数和它协作，也可以用它的 `schemas.ts` 和纯规则文件，不引用它的接口文件。模块的服务之间不能循环依赖；接口文件和 `schemas.ts` 在所有服务上面，不查库的规则和类型文件谁都能用，都不算在内。`server/conventions.test.ts` 会检查。
- 每张表只由一个模块写入。比如通知只由 `notifications` 写，回复模块要发通知就调用它的函数。读不受限制，查询里可以直接 join。
- 需要在同一个事务里完成的协作，由调用方开事务，被调用的服务函数把事务（Kysely 的 `Transaction`）作为第一个参数接收。
- 不必和主操作同时成败的后续动作，不在服务里直接做：要发的邮件写进待发的队列（`platform/mail.ts` 的 `queueMail`），交给插件的写成事件，都在事务提交后才发出去。

### 1.4 函数和文件

- 规则复杂、又不用读写数据库的逻辑，比如权限判定、OneBot 内容转换、中文分词、Markdown 过滤，写成纯函数：服务负责读数据、调用它、写回结果。这样测它不需要数据库。
- 用函数和模块组织代码。不写类的继承层级（错误类型除外），不用依赖注入容器和装饰器。
- 可变的全局状态只放在少数明确的地方，比如访客页面缓存和浏览数累计，不散落在各处。
- 一个文件超过约 400 行、一个函数超过约 60 行，通常说明它做了不止一件事。按职责拆，不按行数机械地拆。

## 2. 接口

- 每个接口用 `platform/route.ts` 的 `createRoute(谁能调, 定义)` 声明，`summary` 是一句话的名字，`description` 写请求的要点、规则和错误码。OpenAPI 文档和[接口清单](endpoints.md)都从这里生成，不另外手写；改完运行 `pnpm docs:api`。JSON 请求体写 `jsonBody(schema)`，JSON 响应写 `jsonResponse(说明, schema)`，游标分页的列表写 `pageOf(条目)`，都在 `platform/http.ts`。路由用 `platform/http.ts` 的 `createRouter()` 创建，参数校验失败统一返回 `400 invalid_request`，`message` 是一句给群友看的话，例如「标题至少 4 个字」，由 `platform/validation.ts` 按字段的中文名生成。新加的、群友会填的字段，在那里补上中文名。
- 字段的说明和示例写在 Zod 的 `.meta({ description })` 里：OpenAPI 文档和 MCP 工具的参数（Zod 自己生成的 JSON Schema）都从这里取。`.openapi()` 只用在 OpenAPI 独有的地方：给 schema 起名（`.openapi("Session")`；它的说明写在同一个调用里，起名后再接 `.meta()`，经过 `.optional()` 这类包装时名字会丢，比如发帖的 `poll`）和标出上传文件的类型。
- 进查询的数字用 `platform/http.ts` 里的 schema：ID、楼层这类整数用 `Int`（路径和查询参数用 `IntParam`，单个 `id` 的路径用 `IdParam`），Unix 秒用 `UnixSeconds`（`UnixSecondsParam`）。它们把数字限制在 PostgreSQL 的 `integer` 和日期能存的范围里，超出时返回 `400`，不会让查询报错变成 `500`。
- 认证、代操作（`X-Act-As`）、操作人（`X-Operator`）、幂等、限流和审计日志都是公共的中间件或步骤，不在每个接口里各写一遍。规则见[接口 §2](api.md#2-bot-认证与代操作)。
  - 谁能调这个接口是 `createRoute` 的第一个参数，从 `platform/route.ts` 的 `may` 里选：`may.guest`、`may.read`、`may.act`、`may.post`（没被禁言）、`may.moderate`、`may.owner`、`may.onWeb.act`（不收 token）、`may.bot.sync` 等，不写通不过类型检查。它在读请求体之前就检查 token 范围、冻结、代发开关、角色和操作人，规则是 `platform/access.ts` 里的纯函数；除了 `may.guest`，处理函数里的 `c.var.viewer` 一定有人。服务另外要求是楼主、作者这类的，用 `only("楼主、版主", may.act)` 写进清单。处理函数里只有看了请求才知道要更高权限时才再调 `authorize(c, 范围)`，比如 `PATCH /threads/{id}` 带了 `status`。
  - 限流调用 `platform/rate-limit.ts` 的 `rateLimit(键, 次数, 窗口)`，键用原值拼成，例如 `email:qq:123456:minute`；超出时抛 `429`，带 `Retry-After`。
  - 写操作的服务函数接收 `actorOf(c, viewer)` 得到的 `Actor`（以谁的身份、操作人、token、IP），需要审计时在同一个事务里调用 `recordAudit`。
- `server/app.ts` 里的中间件也作用于页面请求。中间件要给响应加头（比如 Set-Cookie）时，写在 `await next()` 之后：页面由 React Router 返回它自己的 `Response`，`next()` 之前写的头会丢掉。
- 错误码用英文 snake_case，发布后不再改；`message` 用中文，写给人看。新的错误码同时写进接口的 `description` 或 api.md。
- QQ 号只返回给成员、bot 和管理员，访客和冻结的账号看不到。头像一律用 `/avatars/{id}.webp`，不直接用带 QQ 号的头像地址。
- 只返回调用方用得上的字段，正文默认只给 `html`（见[接口 · 约定](api.md#1-约定)）。
- 已发布的接口：加字段可以直接加；删字段、改含义、改错误码属于破坏性修改，先问用户。

## 3. 数据库

- 改表只通过新增 SQL 迁移（`db/migrations/`，按编号执行）。改完运行 `pnpm db:migrate` 和 `pnpm db:codegen`，并更新 data-model.md。上线前可以直接改已有的迁移（改完用 `docker compose down -v` 清掉本地数据库再迁移），上线后已经执行过的迁移不再修改。
- 查询用 Kysely 的查询构建器；它写不出来的用 `sql` 模板，值一律走参数绑定，不拼接字符串。
- 只查需要的列。列表用游标分页，帖子内按楼层号定位，不用 OFFSET。列表要的关联数据一次查出来，不在循环里查库。
- 新查询要有索引支撑，拿不准就看 `EXPLAIN`。新索引和用到它的查询在同一个改动里，并补进 data-model.md 的热点查询表。
- 并发交给数据库处理：唯一约束、`ON CONFLICT`、带条件的 `UPDATE`、行锁。不要先查再写。
- 锁一行再改用 `forNoKeyUpdate()`；`forUpdate()` 只在接着要删这一行时用。写入引用它的行（外键）时会给它加共享锁，`forUpdate()` 和这种锁冲突，两个事务容易互相等。一个事务不改好几个人的 `users` 行再锁自己的：两个人同时对着来就是死锁。
- 改帖子或里面的东西，凡是看帖子现在的状态的，事务里第一步是 `threads/lock.ts` 的 `lockThread`，权限和计数按它返回的那一行判断，不用事务前读到的。
- 公开、被采纳和北京时间各只有一处写法：帖子和楼层是否公开、算不算作者的、算不算回答，用 `threads/visibility.ts` 的 `isPublic`、`isShown`、`isCredited`、`isAnswer`；日期用 `platform/beijing.ts`。查询里不自己写条件，`server/conventions.test.ts` 会检查。
- 计数和事件跟业务数据在同一个事务里写。事务里不做网络请求（发邮件、拉头像、下载图片），等事务提交以后再做。
- 向外部网站取东西用 `platform/outside.ts` 的 `fetchOutside`，不直接用 `fetch`：服务器的出口线路不稳（[总体设计 §12](design.md#12-部署与运维)），它在几秒没有回音时换一条连接再试；都没有回音才抛 `Unreached`，和对方答了但不给区分开。

## 4. 前端

- 页面打开时要显示的数据走 loader；自成一页的表单（设置、后台、合并帖子）走 action，提交用 `<Form>` 或 `useFetcher`。没连上服务器的由根路由的 `keepPage`（`app/unreached.ts`）统一处理：提交表单或刷新当前页的，页面原样留着，用 `toast` 说明；打不开的页面显示原因和「重新加载」。页面上自己加载的一部分（列表的下一页）用 `usePart`，不直接用 `useFetcher` 的 `load`：没取到时不影响整页，由那一处自己说明、可以重试。
- 页面上点一下、输入时发生的事（登录、回应、关注、投票、发帖、往后的楼层、资料卡、预览、上传图片）在事件处理里用 `app/browser-api.ts` 的 `browserApi` 直接调 `/api/v1`，不为它们另写转一手的路由。等待、失败和先显示后保存由 `app/requests.ts` 的 `useSending`、`useLoaded`、`useSavedValue` 统一处理，出错时显示接口给的 `message`。
- 不用 `useEffect` 拉数据或同步派生状态（编辑器随输入取预览和提及的名单是例外），不引入全局状态库和请求库（Redux、Zustand、TanStack Query 等）。GET 的 `<Form>` 写明 `action`：不写时用当前地址，服务端会把查询串重新编码，地址里有空格、冒号这类字符时和浏览器里的对不上，页面激活时报不一致；查询串本来就会被表单字段换掉。
- React Compiler 已开启，不手写 `useMemo`、`useCallback`、`memo`。
- 组件先用 shadcn/ui（用 `pnpm dlx shadcn add` 加进仓库再改）；样式写 Tailwind 工具类，除了主题变量不写单独的 CSS。
- 界面控件统一用 `components/ui/` 里的组件：按钮、输入框、下拉框、复选框、单选、开关、对话框、确认框和轻提示。页面里不直接写原生的 `<select>`、复选框和单选框，也不用浏览器的 `confirm`、`alert`、`prompt`：它们的样子跟着系统走，和站点对不上。缺的组件先补进 `components/ui/`，再在页面里用。下拉框（`Select`）和菜单一样，弹出的是站点自己的面板，不是系统的选择列表；确认和填理由用 `confirmDialog`、`promptDialog`，失败提示用 `toast`，都可以在事件处理里直接调用，lint 的 `no-alert` 会拦下浏览器自带的那几个。
- 设置类的表单（个人设置、后台的站点和邮件通知）用 `SettingsForm`（`components/settings-form.tsx`）：表单和保存时一样就不显示按钮，有改动时底部浮出一栏"有未保存的修改"，可以保存或撤销；保存成功用 `toast` 提示，失败的原因留在这一栏里。有未保存的修改时，在站内跳到别的页面先用 `chooseDialog` 问一下；关闭或刷新标签页时，由浏览器用它自己的提示询问，这个提示网页改不了样子。`Select` 改值时触发表单的 input 事件，表单重置时也跟着回到原值，所以它和原生控件一样能用在这类表单里。
- 越滚越长的列表用 `Pages`（`components/pages.tsx`）：下一页在接近屏幕时加载，没有 JavaScript 时是“加载更多”链接；每条浏览记录记下加载过的页，返回时照原样显示，回到原来的位置。
- 这些组件要轻。每个页面都会加载的部分不用 Base UI，它的菜单和对话框连同定位库要多出约 40KB gzip：菜单和下拉框基于 `components/disclosure.tsx` 手写；对话框、确认框和手机上的导航抽屉基于原生 `<dialog>`（`showModal()` 自带遮罩、Esc 关闭和焦点管理，`app.css` 在它打开时锁住后面页面的滚动）；非模态的浮层（菜单、下拉框、表情选择器、发帖框）里能滚动的部分加 `overscroll-contain`，滚到头不带动页面；复选框、单选和开关是加了样式的原生 `<input>`。Base UI 只用在这些做不了的复杂控件上（标签页等），它们随路由拆分，只在用到的页面加载。
- 图标用 Lucide，从 `~/components/icons` 导入：那里把每个图标的 SVG 整段写进页面，一个帖子页有上百个图标，交给 React 逐条渲染属性（lucide-react 的做法）要占服务端渲染时间的六分之一。要用新的图标就在那里加一行；大小用 `size-*`，线宽用 `stroke-*`。
- 类名冲突要靠 `cn()` 合并才能覆盖（`cva` 只拼接不合并），比如 `buttonVariants({ className: "hidden" })` 已经合并过，可以直接用。`cn` 从 `~/cn` 导入：它认得主题里的字号 `text-2xs`、`text-meta`、`text-body`，不会把它们当成文字颜色，和颜色写在一起时挤掉。
- 字号和尺寸用 rem，不写 px：桌面端（`lg` 以上）的根字号放大到 106.25%，整个界面一起变大。常用的小字号是主题变量 `text-2xs`（11px）、`text-meta`（13px，元信息）、`text-body`（15px，正文和标题）。
- 文案直接写在组件里，不引入 i18n 框架。怎么写见 [AGENTS.md 的「文案」](../AGENTS.md#文案)，`test/wording.test.ts` 拿那里的表检查页面、邮件和错误提示；只写用户用得上的信息，叫法见第 6 节。输入框和开关下的提示用一两句话说清楚有什么用、显示在哪，不解释实现（排序规则、多久生效、默认值怎么继承），不用分号把几件事串成一句；输入框已经限制了长度的，不再写"最多 N 个字"；提到群里的 bot 时用它的名字 `BOT_NAME`，不写"机器人"。能用图标表达的不写字，图标按钮带 `aria-label`。时间统一按北京时间（`Asia/Shanghai`）显示，这样服务端和浏览器渲染出来的结果一致。
- 先保证手机上好用：大部分人是在 QQ 里点链接打开的，要能在 QQ 内置浏览器里正常使用。按 360px 宽来排：
  - 一行里的控件在手机上会换到任何位置，弹出的面板只用 `Dropdown`、`Select`，它们会换到放得下的一边，不自己写定位。
  - 一排筛选框在手机上排成两列的网格（`grid grid-cols-2 sm:flex`），搜索框占满一行；页面级的操作（如表格的列设置）放在标题那一行的右端。
  - 宽表格在手机上横向滚动（`overflow-x-auto overscroll-x-contain`）。固定在左侧的列要有背景和 `z-10`：单元格里的下拉框是定位元素，会盖在没有层级的固定列上面；固定列在手机上收窄，长名字截断。
  - 表单里有两个以上文本框又没有提交按钮时，浏览器不会因回车提交，这时加一个 `sr-only` 的提交按钮。`Select` 只在 `required` 时用文本框存值，不占这个数。
  - 改了界面，开着 `pnpm dev` 运行 `pnpm phone-check [路径…]`（`scripts/phone-check.ts`）：它以站长身份按 360px 宽打开页面，逐个展开菜单和下拉框，报告超出屏幕的元素，截图存在 `test-results/phone/`。报告为空、截图里排版和文案都没问题再提交。
- 浏览器端的代码（`app/` 和它引用的 `server/` 里的文件）要能在[总体设计 §5.1](design.md#51-选型) 定的最旧浏览器上运行，也就是 `package.json` 里的 `browserslist`；`vite.config.ts` 的 `target` 是同一份名单，改的时候一起改。
  - `pnpm build` 会用 es-check 检查打包结果，用到这些浏览器没有的 JS 方法或语法（如 `toSorted`、`Object.groupBy`、Set 的新方法）时，构建失败，CI 也通不过。排序和倒序在副本上用 `sort()`、`reverse()`，lint 已经关掉了要求改用 `toSorted()`、`toReversed()` 的两条 unicorn 规则。
  - es-check 查不到的要自己留意：浏览器 API（如 `requestSubmit()`、`cookieStore`）先在 MDN 上查支持的版本，不够的就换写法，或者像 `startViewTransition` 那样先判断有没有再用；不用迭代器方法（`map.values().map()`）和正则的后行断言（`(?<=…)`）。
- 表情选择器用 frimousse，打开时才加载。表情数据（emojibase-data 的中文版，约 100KB gzip）在安装依赖时由 `scripts/copy-emoji-data.ts` 复制到 `public/emojibase/{版本}/`，由我们自己提供，不走默认的 jsDelivr（国内不稳定）；路径带版本号，所以服务器给 `/emojibase/` 发一年的缓存（`server/main.ts`）。
- 带宽很紧（[总体设计 §11.2](design.md#112-带宽)）：不用网络字体；不往浏览器里打包大依赖，Markdown 渲染和代码高亮只在服务端做；图片用显示档、懒加载并写明宽高；管理后台的代码只在后台的路由里引用。加前端依赖前，先看它让打包结果大了多少。
- 能点的元素用 `button`、`a`、`form`，不给 `div` 绑点击事件。
- Markdown 只在服务端渲染；插入页面的 HTML 只能是服务端过滤过的 `html` 字段，以及 `components/icons.tsx` 里 Lucide 自带的 SVG。

## 5. 测试

什么值得测见 [AGENTS.md · 测试](../AGENTS.md#测试)，这里只讲写法。

- Vitest 写服务和接口测试；Playwright 只跑少数关键流程（登录、发帖、回复、后台设置），在 `e2e/`：对着构建好的论坛跑，端口 3300、数据库 `mousehole_e2e` 都是它自己的，每次重建，不碰本地数据；`pnpm e2e` 先构建再跑，第一次要 `pnpm exec playwright install chromium`，CI 在构建之后跑；`pnpm load-test`（`scripts/load-test.ts`）用于[总体设计 §11.4](design.md#114-验收) 的性能验收，不放进 CI。新加常用的页面或接口时，把它加进 `server/indexes.test.ts`，CI 会检查它的查询走索引。
- 涉及数据库的测试连真实的 PostgreSQL 18，不 mock 数据库。`test/` 在全局准备时迁移一个模板库，每个测试文件开始前从模板复制一个自己的库，所以测试文件之间可以并行。模板库按 `DATABASE_URL` 里的库名命名（`<库名>_test`），各个 worktree 用各自的库，同时跑测试互不干扰；一次测试要用 50 个左右的连接，所以本地的 PostgreSQL 开到 300 个连接（`compose.yaml`）。同一个文件里的测试共用一个库：每个测试自己准备数据，不依赖其他测试的执行顺序。
- 接口测试用 `hono/testing` 的 `testClient(app)` 发请求，走完整的中间件（认证、代操作、幂等），类型和页面用的客户端一致。带 Cookie 的写请求要像浏览器一样带上 `Origin`，否则会被 CSRF 检查拦下。bot 的完整流程用 `scripts/mock-bot` 跑：开着 `pnpm dev`，先 `pnpm mock-bot setup --owner <你的QQ号>`（建 token、关联演示群、推送假成员，token 存在不进仓库的 `.mock-bot.json`），`pnpm mock-bot seed` 建演示用的版块和标签，再 `pnpm mock-bot demo` 在新的群里逐项检查成员同步和登录流程。新的 bot 接口做好后，在 `demo` 里加上对应的步骤。
- 发、删、审、合并内容的测试，在文件开头写 `afterAll(countsKept)`（`test/fixtures.ts`）：跑完后把存的计数和帖子的最后活动重新算一遍，和 `pnpm check-counts` 是同一份。
- 过期、冷却这类逻辑，直接构造已经过期的数据来测，不 `sleep` 等待。

## 6. 术语

文档、界面文案和接口的 `message` 都用下面的叫法，代码里用右边的英文名。

| 叫法 | 代码 | 含义 | 不要用 |
| --- | --- | --- | --- |
| 版块 | board | 帖子的分区 | 板块、分类 |
| 帖子 | thread | 一整个讨论：标题、主楼和全部回复。发帖就是发一个帖子 | 主题、话题 |
| 楼层 | post | 帖子里的一层，有楼层号（floor）；"3 楼"指楼层号是 3 的那层 | 帖子（指一层时） |
| 主楼 | 1 楼的 post | 帖子的第一层，楼主写的正文 | 首帖 |
| 回复 | 1 楼以后的 post | 主楼之后的楼层；也指回复这个动作，回复某一层时记下回复关系（`reply_to`） | 跟帖、评论 |
| 楼主 | thread 的作者 | 发帖的人。其他楼层的发布者叫作者 | |
| 短评 | boost | 楼层下面一句不超过 16 字的话，不占楼层 | 评论 |
| 表情回应 | reaction | 点赞是其中的爱心 | |
| 标签 | tag | 分话题、院校、方向三类，"话题"只用在这里 | |
| 简称 | short_names | 学校在全称以外的叫法，中文和英文缩写都算，和鼠钟一样 | 别名 |
| 等级 | level | 论坛的 L0–L5 | 信任等级、群等级 |
| 修改建议 | suggestion | L3 对别人帖子的标题、版块和标签提出的修改，楼主或版主同意后生效 | 申请、提案 |
| 成员 | member | 在群里、已同步的账号；不在群里的冻结（frozen） | |
| 访客 | guest | 没登录的人和冻结的账号 | 游客 |
| 代发、代操作 | act-as | bot 以某位成员的身份操作 | |
| 鼬鼬bot | `BOT_NAME` | 群里的 bot，给成员看的文案用这个名字；后台讲 token、bot 账号时叫 bot | 机器人 |
| Agent | agent | 成员自己的 AI 程序（Claude Code、Codex 等），用令牌以本人身份调接口和 MCP | 机器人、AI 助手 |
| 令牌 | token | 成员的凭证：设置里生成的个人令牌，或者授权时发给应用的；bot 的叫 bot token | 密钥、API Key |
| 应用 | app（OAuth client） | 经授权以成员身份访问论坛的程序：Agent 的应用，和用鼠洞账号登录的自家应用（如鼠钟） | 客户端、第三方 |
| 授权 | authorize | 本人允许某个应用以自己的身份访问 | |
| 草稿 | draft | 编辑器里还没发出的内容 | |
| 风控 | risk | 看帖不像真人的账号自动封禁、留依据、处理申诉 | 反爬、安全 |
| 风控记录 | case | 一个人的一次异常：过了哪些线、依据和处理经过 | 案件、工单 |
| 访问日志 | access log | 登录的人每次请求一行，风控用；每天汇总的那种叫访问记录（visits） | |
| 收录 | archive | bot 把群里的提问和回答整理成帖子和回复；一层整理自的那几条消息是它的来源（source） | 转存、转发 |
| 个性签名 | bio | 资料里的一句话，默认取 QQ 的 | 简介 |
| 背景 | background | 资料卡和个人主页头部的背景图，预设或上传 | 封面、横幅 |
| 头像框 | frame | 盖在头像外圈的装饰 | 挂件 |
| 主题色 | theme | 资料卡和个人主页的强调色 | 皮肤 |
| 展示徽章 | shown badges | 自己选的、显示在资料卡上的最多 3 枚徽章 | |
| 状态 | user status | 表情加一句话，可以定时清除 | 心情 |
| 代表作 | pins | 自己选的、排在个人主页上的最多 6 个帖子 | 置顶（版块里的置顶是 pinned） |
| 展柜 | showcase | 个人主页上自己写的 Markdown 介绍 | 简介、关于我 |
| 装扮 | look | 一款背景或头像框 | 皮肤、道具 |
| 动态版 | moving look | 用鼠币兑换的、会动的那一版装扮；按等级解锁的是静态版 | 特效版 |
| 鼠币 | coins | 论坛里攒的点数，只能自己用来兑换和发问答帖 | 积分、金币、credit |
| 签到 | check-in | 当天打开过论坛或在群里发过言，自动算的 | 打卡 |
| 兑换 | buy | 用鼠币换动态版 | 购买 |
| 悬赏 | bounty | 论坛上发的问题一天没人回答时，论坛拿出鼠币请群友来答 | 赏金 |
| 明细 | ledger | 鼠币的每一笔进出 | 流水、账单 |
| 赞助 | sponsorship | 群友自愿付给鼠群的钱，在论坛上登记、收款人确认 | 打赏、捐款、发电 |
| 收款人 | payee | 站长指定的收钱的管理员，一般是群主 | |
| 感谢墙 | thanks wall | 赞助页上确认过的赞助名单 | 赞助墙、捐赠榜 |
