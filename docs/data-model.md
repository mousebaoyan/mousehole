# 数据表

> 建表语句在 [`db/migrations/`](../db/migrations/)，列的含义写在注释里；查询用的类型由 kysely-codegen 生成到 `db/types.ts`。这里按领域说明各张表的用法。

## 约定

- PostgreSQL 18。主键用 `integer` 自增（identity），增长快的表（通知、事件、审计）用 `bigint`；QQ 号、群号、消息 ID 用 `bigint`。
- 时间用 `timestamptz`，接口里统一转成 Unix 秒。布尔用 `boolean`；枚举用 `text` 加 CHECK，比 PostgreSQL 的枚举类型好改，`pnpm db:codegen` 从 CHECK 生成它们的类型；结构化数据用 `jsonb`。
- 软删除用 `deleted_at`，常用索引都是排除已删除行的部分索引。
- 回复数、点赞数等计数冗余存在父行里，和写入在同一个事务里更新，列表页不做聚合。`threads`、`posts` 设 `fillfactor = 90`，计数更新可以走 HOT 更新，不用改索引。
- 列表用游标分页，沿索引顺序取下一页；帖子内按楼层号分页，第 N 页直接定位楼层范围，不用 OFFSET。
- 正文列用 lz4 压缩，超过约 2KB 的长文会自动压缩。
- 会话、登录链接、bot token、成员的令牌、授权码和应用的密钥等令牌只存 SHA-256 哈希。
- 连接：`pg`（node-postgres）连接池最多 10 个连接，另用 1 个单独的连接 LISTEN 事件通知。论坛账号设置 `statement_timeout = '5s'`、`idle_in_transaction_session_timeout = '30s'`。
- 迁移是按编号排列的 SQL 文件，启动时由 Kysely 的 Migrator 依次执行，执行前先取 advisory lock。改完表结构后用 kysely-codegen 重新生成类型，CI 检查生成的类型和迁移是否一致。
- `bigint` 在应用里读成 JS 的 `number`：QQ 号和各种 ID 都远小于 2^53。

## 成员与账号

表：`users`、`qq_groups`、`group_members`。

- **成员资格**：在任意一个启用的群里（`left_at IS NULL`）为 `member`，否则为 `frozen`。这个人的群成员记录变化、或者群的启用状态变化时重算。没有任何群成员记录的账号（站长、本地用首次部署命令建的管理员、创建 token 时新建的 bot 账号）保持创建时的状态。重算只写有变化的账号；冻结、恢复和角色变化写入审计日志。
- **同步时间**：`qq_groups` 的 `full_synced_at`、`delta_synced_at`、`info_synced_at` 记的是最近一次生效推送的 `observed_at`（插件读到数据的时间），不是收到的时间。早于 `full_synced_at` 的推送一律忽略：那次全量已经反映了之前的变化，所以全量里没变化的成员行不用改写 `observed_at`；增量里的每次都写。成员资格、角色和显示名看的是一个人所在的全部群和自己起的名字，所以推送、改群的设置、改名和改角色都先锁住全部群的行，一次只处理一个。
- **角色**：未锁定角色的用户，在任一启用的群里是群主或群管理员的为 `admin`，其余为 `user`，`moderator` 只能手动指定；冻结后变回 `user`。机器人（`is_robot`）同步为 `bot`。
- **站长**（[总体设计 §6.4](design.md#64-角色与权限)）：`role` 为 `owner` 的账号，最多一个（部分唯一索引 `users_owner`），由首次部署命令创建。只有它的 `qq` 为空（`CHECK ((qq IS NULL) = (role = 'owner'))`），所以不收通知和邮件、没有 QQ 头像，也不自动升降级；按 QQ 号或用户 ID 找成员时排除它。
- **显示名**：取主群的群名片；不在主群时，取其他启用群里最早加入的那个，入群时间不知道的排在最后，再一样的取群号小的。专属头衔、资料卡上的群名片、群龄和最近发言也取自这个群。
- **个性签名**：`custom_bio` 是自己写的，为 `NULL` 时显示 bot 推送的 `qq_bio`。
- **等级**（[总体设计 §6.6](design.md#66-等级)）：`users.level`，`level_locked` 是管理员定下的、不再自动升降，`level_since` 是升到现在这一级的时间，L4 头两周不降级看它。规则是 `levels/rules.ts` 里的纯函数和常量；累计的数直接用 `users` 上的计数（`posts_read`、`read_seconds`、`days_visited`、`like_received`），进入的帖子数和回复过的帖子数现查（`thread_users`、`posts_author`）。最近 100 天的访问和阅读来自 `user_days`：每人每天（北京时间）一行，在看论坛、阅读上报和发帖、回复、表情回应、短评时写入（收录的内容写群里发出的那天），这一天第一次写入时 `days_visited` 加一；超过 105 天的每天清理。最近 100 天的获赞现查表情回应。`like_received` 和最近 100 天的获赞都不算匿名楼层得到的赞。禁言封禁看 `restricted_through`：最近一次禁言或封禁到期或解除的时间（没有期限的，在解除前记的是开始的时间），过期后也留着。每小时取 `user_days` 里今天和昨天有记录的人检查升级，走 `user_days_day`。
- **不给访客看**（[总体设计 §8.10](design.md#810-可见范围)）：`users.hide_from_guests`。访客的帖子、楼层和短评查询都加上"作者没有打开它"的条件（`NOT EXISTS`），走只收打开了的人的部分索引 `users_hidden_from_guests`，不扫 `users` 全表。
- **全量同步**：
  - 名单里的人逐个合并：没带的字段保持原值；只有字段有变化、且推送的读取时间不早于这行的 `observed_at` 时才写入。
  - 名单里没有、仍在群里、`observed_at` 又早于这次全量的成员，标记为退群（`left_reason = 'unknown'`）。
  - 要标记的人数超过当前人数的 20% 时，这次只更新资料、记下 `shrink_held_at`；下一次全量仍然这样，就照常标记。

## 登录、令牌与应用

表：`sessions`、`login_tickets`、`email_codes`、`api_tokens`、`idempotency_keys`、`oauth_clients`、`oauth_codes`。

- 邮件验证码每人一条，重发就覆盖。每次校验在同一条 `UPDATE` 里累加 `attempts` 并取出验证码，第 5 次之后作废，并发校验也不会多试。
- `sessions.reader`：这次登录是本人还是 Agent 在用（总体设计 [§6.7](design.md#67-agent-和自家应用)、[§10.2](design.md#102-风控)）。`unasked` 没问过，`asked` 问了还没回答，回答前取不到内容，`person` 说是本人，一天内不再问，`agent` 是 Agent，直到重新登录；`reader_since` 是从什么时候起。
- `sessions.genuine`：手机的硬件证明过这次登录在鼠兜里（[总体设计 §6.8](design.md#68-鼠兜安卓-app)）；`access_log.genuine` 是当时来自这样的登录。
- `sessions.notifies`：这台手机弹通知（鼠兜，[总体设计 §6.8](design.md#68-鼠兜安卓-app)），`last_seen_at` 在 3 天内的，提醒邮件先等它。
- 登录票据用完立即删除。过期的口令票据在申请新口令时顺手删掉，这样表不会变大，旧口令也能再被抽到；过期的链接票据由定时任务清理。口令票据创建时 `user_id` 为空，bot 确认后填入，浏览器换到会话后删除。
- `api_tokens` 存 bot token 和成员的令牌（[总体设计 §6.7](design.md#67-agent-和自家应用)），`user_id` 是以谁的身份操作：账号是 `bot` 角色的是 bot token，其余是成员的令牌。`last_used_at` 最多一分钟写一次。
  - 每个 bot token 绑定一个 `bot` 角色的账号，创建 token 时按 bot 的 QQ 号找到或新建，角色锁定；登录过的账号不能用作 bot。
  - 成员的令牌：`client_id` 指向 `oauth_clients`，应用授权的才有；`name` 在个人令牌是自己起的名字，在应用的令牌是授权时的应用名。`last_used_at`（没用过看 `created_at`）早于 90 天前就失效，撤销记 `revoked_at`。失效的行不删，操作日志和幂等键引用着它们。自家应用的令牌每人一个：签发新的时，把这个人在这个应用的旧令牌标为撤销。设置页按部分索引 `(user_id) WHERE revoked_at IS NULL` 查自己的令牌。
- `oauth_clients` 是应用，`client_id` 都由论坛随机生成。有 `secret_hash` 的是自家应用，没有的是 Agent 注册的。
  - 自家应用由站长登记：`secret_hash` 存密钥的 SHA-256，`redirect_uris` 和 `scopes` 是登记的；停用记 `disabled_at`，同时把它的令牌都标为撤销。
  - Agent 注册时建行，`name`、`redirect_uris` 是它报的，`scopes` 三种都有，本人在授权页决定给哪些。一天内没换到令牌、也没有待换的授权码的，由定时任务删除。
- `oauth_codes` 是授权码：只存 SHA-256，带应用、本人、回调地址、范围和 `code_challenge`，5 分钟过期。换令牌时在同一条 `DELETE … RETURNING` 里取出，用过就没了，并发换也只有一次成功；封禁时删掉这个人的，过期的由定时任务清理。
- 通过成员的令牌写的楼层、表情回应和短评，`via` 为 `agent`：`posts`、`reactions`、`boosts` 的 CHECK 都加上它。
- 幂等：收到带键的请求，先插入一行占位（`status` 为 NULL）再执行，成功了回填状态码和响应；出错（4xx、5xx）不算结果，删掉占位让重试重新执行。回填在业务事务提交之后，两者之间进程崩溃的话，占位超过 5 分钟视为中断，重试会再执行一次；从群消息创建内容的请求另有 `409 source_exists` 兜底。超过 7 天的键当作新键，旧行由定时任务清理。键属于 token（`token_id`）或者登录的人（`user_id`），两者只有一个：`UNIQUE NULLS NOT DISTINCT (token_id, user_id, key)`。

## 版块与标签

表：`boards`、`tags`、`thread_tags`。

标签页和版块页一样按帖子自己的 `last_post_at` 排，`thread_tags` 只记帖子有哪些标签（每个帖子最多 5 个），按 `tag_id` 有索引。这三张表都只由 `boards` 模块写入，发帖、改标签和合并帖子时 `threads` 调用它的 `setThreadTags`。

- 等级门槛：`boards.read_level` 只用于仅成员的版块（CHECK 约束），`post_level` 是发帖要几级。代码里把"能看到哪些版块"算成一个数 `reach`：访客 -1，只看公开版块；成员是自己的等级，看 `read_level` 不超过它的版块；版主、管理员和 bot 自己的账号是 5，都能看。列表、搜索和单个帖子都按它过滤；只有版块列表和帖子列表对访客放宽到门槛是成员的版块，而且只给标题（`site` 设置的 `guest_titles`，默认打开）。
- `boards.position` 是侧栏里的顺序；移动一个版块时，在同一个事务里给全部版块重新编号。
- `tags.short_names`（`text[]`）是院校的简称，其他标签为空。每个是两个字以上的一串汉字，或者一串字母和数字，搜索按它们拆开搜索词（`search/schools.ts`）。
- `boards.thread_count` 和 `tags.thread_count` 只算公开、没删除的帖子。合并标签时把帖子挪过去（两个标签都有的只留一行），再重新数一遍目标标签的帖子数。
- 删除的帖子仍然指向原来的版块，所以有过帖子的版块删不掉（外键拦下）。

## 帖子与楼层

表：`threads`、`posts`、`post_revisions`、`drafts`、`thread_aliases`、`polls`、`poll_options`、`poll_votes`、`lotteries`、`lottery_entries`、`thread_suggestions`、`thread_summaries`、`thread_merges`。

- 帖子里的每一层都是 `posts` 的一行，主楼是 `floor = 1` 的那层，没有楼中楼。`reply_to_id` 记回复的是同一帖子里的哪一层，`reply_count` 冗余有几条回复它，和发帖在同一个事务里更新。
- 列表里的参与者：楼主加最近 20 层里最近回复的 4 个人。列表查询时按 `posts_floor` 倒着取，每个帖子最多读 20 行，不另存。
- 改帖子和里面的东西，凡是看帖子或楼层现在的状态的（楼层、投票、抽奖、表情回应、短评、写总结、修改建议）：事务一开始用 `threads/lock.ts` 的 `lockThread` 锁住帖子这一行，按锁住时的状态判断能不能改（对某一层做的，锁住后再看一眼这一层还在不在），再动楼层和别的表。同一个帖子的改动因此依次进行，不会按过时的状态写入，也不会互相等成死锁。
- 发楼层：在同一个事务里 `UPDATE threads SET floor_count = floor_count + 1 ... RETURNING floor_count` 分配楼层号，再插入回复，并更新计数和最后回复。
- 审核状态：`threads.status`、`posts.status` 取 `visible`（公开）、`pending`（待审核）、`hidden`（已隐藏），主楼跟着帖子。不公开的回复只占一小部分，另有部分索引 `posts_moderated`，后台的内容页和概览从这里读。楼层号在发的时候就分配，待审核和隐藏的楼层也占着号。
- 计数只算公开的内容：内容公开时（直接发布，或者通过、恢复）加进帖子、版块、标签和作者的计数，隐藏时减掉，删除时只减公开的。帖子不公开期间，它里面回复的增减只动帖子和作者的回复数，版块的回复数在帖子公开、隐藏时整体加减。
- 删除只设 `deleted_at`，楼层号保留，页面显示"该楼已删除"，指向某一楼的链接不会错位。帖子的 `last_post_at`、`last_poster_id` 总是公开的楼层里最后写的那一层的：晚通过审核、补收或恢复的回复按写的时间算，删除或隐藏最后一层时退回前一层的。删除回复时帖子的回复数、被回复那层的 `reply_count`、版块和作者的回复数都减一；删除帖子时版块、标签和作者的帖子数减一，版块的回复数减去这个帖子的回复数。
- 编辑：`UPDATE posts ... RETURNING edit_count, old.body` 一步拿到新的版本号和旧正文，再插入 `post_revisions`，并发编辑不会撞号。改标题也算主楼的一次编辑，旧标题存在 `post_revisions.title`。
- 正文：`body` 是 Markdown 原文，`html` 是渲染好的，`render_version` 记 `html` 出自哪一版渲染器（`markdown.ts` 的 `RENDER_VERSION`）。渲染规则一变就把常量加一，启动时把版本更旧的楼层分批重新渲染、重建索引；更新时带上"版本仍然更旧"的条件，期间被编辑过的楼层不会被盖掉。
- "最新发布"排序直接按 `id DESC` 走主键，不用单独建索引。热门从最近 7 天的帖子开始找，走部分索引 `threads_recent`。
- 采纳（[总体设计 §8.1](design.md#81-版块帖子与楼层)）：`posts.accepted_at` 是被采纳的时间，不为空的就是被采纳的回答（周榜按它数本周被采纳的），一个问答帖可以有几层；`posts.accepted_by` 是谁采纳的，和 `accepted_at` 同时为空或不为空，等于作者本人的（楼主或版主采纳自己的）不算回答，不给鼠币、不进徽章和周榜；`threads.accepted_count` 是其中公开、没删的层数，采纳、取消、隐藏、恢复和删除时在同一个事务里加减，为 0 的问答帖是待解答，走部分索引 `threads_unsolved`；收录来的（主楼的 `via` 是 `qq`）不算。
- 计数：`threads.reply_count` 只算公开的回复（不含主楼）；`boards.post_count`、`users.post_count` 只算公开的帖子里公开的回复，帖子隐藏、恢复、删除时连同里面的回复一起加减；`users.thread_count` 算公开的帖子；`users` 的两个数不算匿名的内容；都和发帖在同一个事务里更新。
- 列表翻页的游标是最后一个帖子的 `last_post_at`（微秒，JavaScript 的 Date 只到毫秒）和 ID，"最新发布"是 ID，收藏列表是 `thread_users.bookmarked_at`（微秒）和 ID。
- 热门：最近 7 天发布的帖子按 `(回复数 × 2 + 赞数 + 浏览数 / 20 + 1) / (发布至今的小时数 + 2)^1.5` 排序，取前 500 个，在内存里存 10 分钟；读列表时再按可见范围和筛选条件过滤。
- 浏览数在内存里累计，每分钟批量写一次；同一个人（登录用户按 ID，访客按 IP）一分钟内只算一次，bot 的请求不算。
- 匿名（[总体设计 §8.12](design.md#812-匿名)）：`threads.author_anonymous`、`threads.anonymous_replies` 是发帖时的两个开关，`posts.anonymous`、`boosts.anonymous` 在写入时按"楼主看前者、别人看后者"定下；只开楼主匿名时，别人的回复按每条自己选的，回复的草稿把这个选择记在 `drafts.author_anonymous`。`thread_aliases` 记每个人在一个帖子里的编号，第一次匿名写入时分配：帖子这时已经锁住，取已有的最大编号加一，楼主匿名时是 1 号。读的时候 left join `thread_aliases`（只在 `anonymous` 为真时连上），有编号的显示成"匿名鼠 N"。通知的 `actor_alias` 是触发的人匿名时的编号。`author_id`、`user_id` 照常记真实的人。
- 草稿（[总体设计 §8.2](design.md#82-正文)）存在 `drafts`，每人每个帖子一行，`thread_id` 为 `NULL` 的是发帖的那份，唯一约束用 `NULLS NOT DISTINCT`，所以发帖的也只有一份。整份覆盖保存；选的版块删掉后 `board_id` 置空，草稿的其余部分留着，只有帖子挡得住删除版块。发帖、回复时在同一个事务里删掉对应的草稿（bot 代发的不删）。`updated_at` 超过 180 天的每天清理，走 `drafts_updated`。写了一半的投票、抽奖和保研定位整个存在 `drafts.poll`、`drafts.lottery`、`drafts.positioning`（jsonb），`kind` 为编辑器里选的类型（保研定位是 `positioning`，发出去是投票帖），只在发帖时按接口校验。
- 投票（[总体设计 §8.11](design.md#811-投票)）：`threads.kind = 'poll'` 的帖子在 `polls` 里有一行，和帖子在同一个事务里建，`poll_options` 按 `position` 排。`polls.closes_at` 是截止时间，`closed_at` 是提前结束的时间，二者有一个到了就算结束。分行投票（总体设计 §8.11）的各行存在 `polls.rows`（`text[]`，普通投票为 `NULL`），每行各有一组 `poll_options`，`row` 是第几行（普通投票都是 0），同一行内按 `position` 排；`polls.preset` 是生成它的预设，目前只有保研定位 `positioning`（总体设计 §8.14），普通投票为 `NULL`；保研定位每行最后一个选项"不清楚"（`position` 为 5）是弃权，不计入结果。每人每个选项一行 `poll_votes`，改票是删掉自己的再插入新的；`via` 记从哪投的（`web`、`bot`、`agent`），数据页的活跃用户按它只算网页上投的；`poll_options.vote_count` 和 `polls.voter_count` 冗余计数，投票时帖子已经锁住，同一个投票的票按顺序计。取自己投了什么走 `poll_votes_voter`。
- 修改建议（[总体设计 §6.6](design.md#66-等级)）：`thread_suggestions` 每条一行，`title`、`board_id`、`tag_ids`（`integer[]`）为 `NULL` 的是没建议改的。标签按 ID 记，改了名照样适用，删掉或合并掉的同意时略过；建议的版块删掉后 `board_id` 置空。`status` 取 `open`（待处理）、`accepted`、`rejected`，处理时写 `handler_id`、`handled_at`。部分唯一索引 `thread_suggestions_open` 保证同一个人对同一个帖子只有一条待处理的，帖子页按它取待处理的建议。同意时先锁住帖子，确认这一条还是 `open`，再在同一个事务里改帖子。
- AI 总结（[总体设计 §8.18](design.md#818-ai-总结)）：每个帖子最多一行 `thread_summaries`，由 `summaries` 模块写。`lead` 和 `points`（jsonb，`[{ text, floors }]`）是插件写的总结，`floors` 冗余出全部引用的楼层号，`replies` 是写的时候的回复数，用来判断要不要重写。版主关闭时只留一行 `disabled = true`、`lead` 为 `NULL`。删除或隐藏楼层时在同一个事务里删掉引用了这一层的总结（`floors` 包含它，`disabled` 为假）。
- 悬赏（[总体设计 §8.19](design.md#819-悬赏)）：`threads.bounty_at` 是开始悬赏的时间，每小时从最近 3 天发的帖子里（走 `threads_recent`）找出该悬赏的写上；悬赏 3 天，截止时间按它算。结算时从 `threads_bounty` 找悬赏过的帖子。
- 合并（[总体设计 §8.20](design.md#820-合并帖子)）：在一个事务里按 ID 从小到大锁住两个帖子的行，把被并帖的楼层、`qq_message_links`、`thread_users`、`notifications`、`drafts` 改到留下的帖子（`thread_users` 和 `drafts` 里同一个人两边都有的合成一行），重排楼层号，重算两边的计数，被并帖设上 `deleted_at`。重排楼层号时主楼排第一，其余按 `(created_at, id)` 排，先编成新号的负数再一起取反，避开 `posts_floor` 唯一索引的冲突；`read_floors` 按新旧楼层号的对照换算，被并帖主楼的检索数据去掉标题重建，被并帖的 `thread_tags` 删掉，AI 总结删掉。`thread_merges` 每个被并帖一行：`thread_id` 和 `post_ids`（`integer[]`，第 N 个是原来第 N 楼的楼层 ID；楼层号从 1 连续编，删除的也占号）。打开被并帖的旧地址时，按 `post_ids` 取出原来那一楼，跳到它现在所在的帖子和楼层，留下的帖子后来又被并走、重排过也对得上；超出的楼层号跳到原来的主楼。谁合并的记在操作日志里。重排楼层号单独做时也是同样的步骤。
- 抽奖（[总体设计 §8.13](design.md#813-抽奖)）：`threads.kind = 'lottery'` 的帖子在 `lotteries` 里有一行，和帖子在同一个事务里建。`prizes` 是按顺序排的奖项（jsonb，`[{ name, winners }]`），发出后不改。`seed` 是建抽奖时生成的 32 个随机字节（十六进制），开奖前不出现在任何接口和日志里；`seed_hash` 是它的 SHA-256，一开始就公布。点按钮参与的每人一行 `lottery_entries`；回复参与的开奖前现查回复（公开、没删、楼层号大于 1、不晚于 `draws_at`），开奖时才写进 `lottery_entries`。每分钟查一次到点的抽奖（走 `lotteries_due`），逐个在事务里锁住帖子开奖：先删掉开奖时不符合条件的参与者，这时 `lottery_entries` 就是参与开奖的全部人，再按 `SHA-256(seed:用户 ID)` 排序，依次给前面的人填上 `prize`（中的是第几个奖项），最后写 `drawn_at`。取消写 `cancelled_at`，之后不再开奖。

## 互动与通知

表：`reactions`、`boosts`、`thread_users`、`user_follows`、`endorsements`、`notifications`、`mail_queue`。

- 表情回应每人每条一个，主键 `(post_id, user_id)`，换表情就是覆盖。`via` 和楼层的一样记从哪来（`web`、`bot`、`qq`、`agent`），换表情时跟着换，数据页按它分来源；加这一列以前的，没登录过的人留的算 `qq`，其余算 `web`。每个表情都算一次赞：`posts.like_count` 是总数，`posts.reactions` 是各表情的数量，都和写入在同一个事务里更新。
- 短评每人每层一条，`UNIQUE (post_id, user_id)`，修改就是覆盖，排序位置不变。`via` 同表情回应，修改时跟着换，数据页的活跃用户按它只算网页上写的；加这一列以前的，bot 留的算 `qq`（插件收录短评都带来源消息），其余算 `web`。字数（16 个字，emoji 算一个）由应用按字素计数，库里不设长度约束。
- 短评数冗余在 `posts.boost_count`，楼层列表每层取前 6 条短评，其余点开再取。删除短评是真删除，它的举报跟着删掉。

- 关注级别：`watching` 每个新楼层都通知，`normal` 只在回复我、@我时通知，`muted` 都不通知。发帖时自动设为 `watching`。
- 收藏是 `thread_users.bookmarked_at`，重复收藏保留第一次的时间。帖子的查询都 left join 读者自己的那行（访客没有），详情里的收藏和关注级别、收藏列表都从这里来。
- 关注用户（`user_follows`）和认可（`endorsements`）每对人一行，不能对自己。关注数、粉丝数、认可数不冗余存，资料卡里直接数，各是一段索引范围。
- 个人主页的名单（[总体设计 §9](design.md#9-页面)）：赞过按 `reactions_user`（`user_id, created_at`）倒序取；关系名单分别走 `user_follows` 的主键和 `user_follows_followee`、`endorsements` 的主键和 `endorsements_endorser`，都按 `created_at` 倒序、用偏移翻页。`users.relations_public` 关掉时，别人看不到这几项，这个人也不出现在别人的名单和概要里。概要的两份名单现算：按楼层作者或回应的人分组数表情回应，不算匿名楼层。
- 通知的 `type`：`reply`、`thread_reply`、`mention`、`like`、`boost`、`watching`、`following`、`solved`、`moderation`、`level`、`lottery`、`badge`、`sponsor`，含义见[接口清单](endpoints.md#notification)的通知对象。都和触发它的写入在同一个事务里插入。
- 一条新楼层只给每人一条通知，按先后取第一个适用的：被回复的那一层的作者（`reply`）；@到的人（`mention`）；没指定楼层时是楼主（`thread_reply`）；关注这个帖子的人（`watching`）。新帖通知 @到的人和作者的粉丝（`following`）。从群里收录来的帖子和楼层（`via` 为 `qq`）不产生通知。
- 合并通知：`like:{楼层 ID}`、`boost:{楼层 ID}`、`thread_reply:{帖子 ID}`、`watching:{帖子 ID}` 是 `group_key`，未读期间再次触发只更新触发者、次数、`data` 和时间，不新增行；`post_id` 留着第一次的，点进去从最早没看的那层开始。合并帖子时按帖子分组的键跟着换；同一个人在两边都有没读的，合成一条，次数相加，留最早的那层和最近的触发者。短评的正文不存进 `data`，读的时候取 `boosts` 里现在的，短评删掉了就不带。
- 不通知：自己做的事、冻结的账号、把这个帖子设为 `muted` 的人、在 `users.notify_prefs` 里关掉了这类站内通知的人。`notify_prefs` 形如 `{ "like": { "site": false, "email": true } }`，站内通知没写的按开着算，邮件没写的按站长设的默认值（`settings` 的 `notify`，形如 `{ "email": { "thread_reply": "on", "like": "never" }, "unactivated": false }`，没写的类型用代码里的默认）；站长设为 `never` 的类型不管怎么写都不发邮件。`users.notify_email` 是邮件提醒的总开关，关掉时哪类都不发邮件，`notify_prefs` 里的设置留着。`activated_at` 为空的人只在 `notify.unactivated` 为 `true` 时收到邮件，每周来信也一样。
- 要发的邮件（`mail_queue`：收件地址、标题、纯文本正文 `body`、HTML 正文 `html`，提醒和每周来信还有退订链接 `unsubscribe`，也作为 `List-Unsubscribe` 邮件头发出）和通知在同一个事务里写入，并 `NOTIFY mousehole_mail`；事务提交后，进程按 `id` 顺序取出到了 `next_at` 的来发，发出去就删掉。先等手机弹通知的（[总体设计 §6.8](design.md#68-鼠兜安卓-app)）写上 `notification_id` 和当时合并了几次 `notification_count`，`next_at` 往后 10 分钟；手机弹过了，连同 `mail_log` 的那一行一起删掉。通知没了的（合并帖子时合掉）`notification_id` 变空，照发。发不出去的 `attempts` 加一，`next_at` 往后推（[总体设计 §8.6](design.md#86-通知与实时)），试满 5 次的删掉；每分钟再取一次，放了一天的删掉不发。
- 已读超过 180 天的通知每天清理。

- 阅读记录（[总体设计 §8.9](design.md#89-阅读记录)）存在 `thread_users`：`read_floors` 是读过的楼层（`int4multirange`），上报时 `read_floors + 新区间` 并进去，相邻的区间自动合并；`last_read_at` 是最后一次上报的时间。列表里的 `last_read_floor` 取 `upper(read_floors) - 1`。
- 发帖和回复时，自己的楼层在同一个事务里并进 `read_floors`，也更新 `last_read_at`，但不计入 `posts_read`。
- 同一个事务里更新 `users` 的阅读统计：`posts_read` 加上这次新读的楼层数（并入前后区间集合的大小之差），`read_seconds` 加上阅读秒数。读过的帖子数直接数 `thread_users` 里 `last_read_at` 不为空的行，走 `thread_users_read`。
- `days_visited`：每次更新 `last_seen_at` 时，如果按北京时间已经是新的一天就加一。看论坛（离上次超过一小时，或者到了新的一天）和阅读上报都会更新 `last_seen_at`；没有人看的请求不更新（[总体设计 §6.8](design.md#68-鼠兜安卓-app)）。同时更新连续访问的天数 `visit_streak`，指截至最近一天连着来了几天：新的一天紧接着最近一天就加一，否则从 1 重新算；收录的内容可能补上最近一天之前的某天，这时按 `user_days` 重数截至最近一天的连续天数，比原来多才换上（`user_days` 只留 105 天，算不了更长的连续访问）。

## 徽章与影响力

表：`badges`、`user_badges`、`job_runs`、`user_reads`。

- 徽章（[总体设计 §8.8](design.md#88-徽章)）：`badges` 每枚一行，`tier` 取 `bronze`、`silver`、`gold`，`grouping` 是徽章页上的组，`multiple` 表示能得多次，`hidden` 表示隐藏徽章（没得到的人看不到条件）。同一类、按门槛排成一串的徽章（同一层获赞、主楼获赞、被采纳、连续访问、累计阅读时间等）有 `ladder`（数的是哪一项）和 `need`（要多少），邮件据此说离下一枚还差多少（[总体设计 §8.6](design.md#86-通知与实时)），徽章页据此显示进度；其余为 `NULL`。自动授予的徽章和规则都写在代码里（`badges/rules.ts`），进程启动时按 `slug` 写入或更新 `badges`；管理员新建的活动徽章 `slug` 为 `NULL`，只能手动授予，每人一次。
- `user_badges` 每次得到一行：能得多次的记 `post_id`（获赞的那一层、获赞的帖子的主楼、中奖的抽奖帖的主楼），其余为 `NULL`；`UNIQUE NULLS NOT DISTINCT (user_id, badge_id, post_id)`，授予用 `ON CONFLICT DO NOTHING`，当场检查和每小时补查重复了也不会多发。`granted_by` 是手动授予的管理员，自动的为 `NULL`；撤销手动授予的就删掉这一行，记进操作日志。
- 每 5 分钟把每条规则跑一遍：`INSERT INTO user_badges … SELECT` 规则查出的人 `… ON CONFLICT DO NOTHING RETURNING`，先用 `NOT EXISTS` 排除已经有的，每条规则一个事务，新授予的在同一个事务里写通知和 `badge.granted` 事件。`badges.caught_up_at` 是这条规则第一次检查完成的时间，为 `NULL` 的还没检查过：第一次检查补齐以前的内容，不写通知和事件，在同一个事务里写上这个时间。上线时的第一次检查、后来新加的规则都是这样。
- 头衔：`users.title_badge_id`，只能是自己得到的金徽章或银徽章，为 `NULL` 时显示 QQ 的专属头衔。撤销了这枚徽章时一并清空。
- 被读（[总体设计 §8.15](design.md#815-影响力每周邮件和周榜)）：阅读上报时已经算出新读的楼层（并入前后区间集合之差），在同一个事务里按作者分组，不算自己的、匿名的、不公开的楼层，把次数累加到每个作者的 `user_reads`（每人每天一行，按北京时间）。`user_reads` 用来算最近 7 天和每周邮件，超过 105 天的每天清理，次数并进 `users.older_reads`；被读的总次数是两者之和。上报时不改作者的 `users` 行：读者自己那一行也要改，两个人同时读对方的楼层会互相等对方的锁。
- 帮到的人：`users.people_reached` 是读过这个人至少一层的人数，每小时给今天有 `user_reads` 的人重算：按 `thread_users_thread` 取出他发过楼层的帖子的读者，`read_floors @> floor` 的去重计数。
- 每周来信每小时看一次到没到时间（周一 9 点），`job_runs` 的 `weekly_letters` 记这周发过了；`users.weekly_email` 是成员自己的开关。
- `job_runs` 记不能重复、要接着上次做的定时任务做到了哪里（每周来信、鼠币结算、数据汇总），由 `platform/schedule.ts` 的 `recordRun` 在任务的事务里写入。每天一次的任务也各有一行，记上次跑完的时间，满一天才再跑。
- 每周来信和周榜现算，每周各一次：赞看 `reactions.created_at`，采纳看 `posts.accepted_at`，新帖新回复看 `created_at`，被读看 `user_reads`，读帖子的人数看 `thread_users.last_read_at` 落在这一周里的行，徽章看 `user_badges.granted_at`。

## 个性化

表：`users` 上的列、`user_looks`（[总体设计 §8.16](design.md#816-个性化)）。预设的背景、头像框、主题色、解锁条件和动态版的价格写在代码里（`users/customization.ts`），页面和服务共用，库里只存 key；保存时检查解锁，和原来一样的值不再检查，读的时候也不检查。

- 背景：`background` 是预设的 key，上传的为 `custom`；`background_opacity` 是浓淡，20–100 的百分数，默认 40。上传的裁成两张，方形的存在 `data/backgrounds/{用户ID}-card.webp`（资料卡和手机上的主页用），横版存在 `{用户ID}-profile.webp`，每次上传覆盖，用 `background_version` 控制缓存，同头像；换成预设或不用背景时删掉这两个文件。
- 动态版：兑换了的记在 `user_looks`，每款一行，主键 `(user_id, kind, key)`，`kind` 取 `background`、`frame`、`avatar`，上传背景的动态版和动态头像的 `key` 为 `custom`。资料卡、个人主页和楼层作者按戴着的那一款连一下这张表，有这一行就动。兑换在一个事务里写这一行、扣鼠币（`coins` 模块的 `spendCoins`），不改戴着的；换上照常保存设置。没兑换上传背景的动态版或动态头像时，上传的动图按静图处理，只留第一帧。
- 头像框：`frame`。活动徽章能配的活动框是 `badges.frame`；撤销手动授予的徽章时，戴着的框如果是徽章解锁的（种子用户、金徽章、活动框），剩下的徽章又解锁不了它，就一并清空；等级解锁的不动。
- 展示徽章：`shown_badge_ids integer[]`，`NULL` 是没选过、按默认规则，`'{}'` 是一枚都不展示；保存时检查是自己得到的，撤销手动授予的徽章时从数组里去掉（`array_remove`，头衔用 `nullif` 一并清掉），读的时候直接按数组取。
- 主题色：`theme`，`NULL` 是默认的海青。
- 状态：`status_emoji`、`status_text`、`status_until`（`NULL` 是不清除），读的时候只取没过期的，不另外清理。
- 代表作：`pins integer[]`，帖子 ID 按显示的顺序；删除、隐藏、匿名的帖子和看的人打不开的，读的时候过滤掉。
- 展柜：`showcase` 是 Markdown 原文，只在个人主页上用，打开时现渲染，不存 HTML，渲染规则变了也不用重新渲染。

## 鼠币

表：`coin_ledger`、`coin_balances`（[总体设计 §8.17](design.md#817-鼠币)）。只由 `coins` 模块写入；它不调用别的模块，签到、发问答帖和兑换由 `users`、`members`、`threads` 在各自的事务里调用它导出的函数。

- `coin_ledger` 是只追加的流水：`amount` 挣为正、花为负；`reason` 取 `check_in`、`liked`、`accepted`、`bounty`、`question`、`look`；`day` 是北京时间的日期，签到、获赞、采纳、悬赏是算的那一天，花的是花的那天；发问答帖和悬赏记 `thread_id`，兑换记 `look_kind`、`look_key`。
- 签到、获赞、采纳、悬赏每人每天各一行，靠部分唯一索引 `(user_id, reason, day) WHERE reason IN ('check_in', 'liked', 'accepted', 'bounty')` 和 `ON CONFLICT DO NOTHING`：网页和群同步同一天各来一次、结算重跑，都不会多发。获赞那一行的 `amount` 是这一天给了赞的人数。
- `coin_balances` 每人一行余额，`CHECK (coins >= 0)`，和流水在同一个事务里改：挣的用 `INSERT … ON CONFLICT DO UPDATE SET coins = coins + n`；花的用 `UPDATE … SET coins = coins - n WHERE user_id = … AND coins >= n`，没改到一行就是不够，返回 `403 coins_insufficient`。没有这一行就是 0。
- 签到：`users` 记新的一天（`recordDay`，见上面的阅读统计）时调用 `checkIn`；成员同步写入的 `group_members.last_sent_at` 往后移时，也给那一天签到。都只认今天和昨天；冻结的账号、bot 和站长不签到。
- 结算：每小时的任务看 `job_runs` 里 `coins` 结算到了哪天，昨天还没结算就结算，一天一个事务。获赞：`reactions.created_at` 落在那天、给赞的人不是 bot、楼层没删没隐藏也不匿名、作者是成员的，按（作者，给赞的人）去重计数；采纳：`posts.accepted_at` 落在那天、同样条件的楼层，有就记一次。悬赏：悬赏期间发的、不是楼主的、不是收录来的回复，`created_at` 或 `accepted_at` 落在那天的，每人取一条，被采纳的优先，记上它的帖子。
- 明细按 `(day, id)` 倒序，游标是最后一条的 ID：获赞和采纳次日才结算，按 ID 排会夹在后一天里。一个人的流水每天一两条，走 `coin_ledger (user_id, id DESC)` 找出来再排。排行榜现算：按 `day` 的范围汇总 `amount > 0` 的流水，走 `coin_ledger (day)`。

## 赞助

表：`sponsorships`（[总体设计 §8.21](design.md#821-赞助)），只由 `sponsors` 模块写入。收款人和收款码存在 `settings` 的 `sponsor`：`payee` 是收款人的用户 ID，`wechat`、`alipay` 是收款码的内容，空字符串是没设。

- 每笔赞助一行：`user_id` 赞助的人；`amount` 金额，以分记，`CHECK (amount > 0)`；`method` 取 `wechat`、`alipay`；`status` 取 `pending`、`confirmed`、`rejected`；`message` 留言，没有为 `NULL`；`anonymous` 上墙时是否匿名；`show_amount` 感谢墙上是否显示金额，没有默认值，登记时本人选，补录的为 false，加这一列以前登记的也是 false（那时说过只显示档位）；`paid_at` 付款时间，自己登记的是登记的时间，补录的由收款人填；`reviewer_id`、`reviewed_at`、`reason` 是最近一次确认或标为没收到的人、时间和理由。
- 每人同时只有一条待确认的：部分唯一索引 `(user_id) WHERE status = 'pending'`，登记时冲突返回 `409 sponsorship_pending`。撤回待确认的、删掉记错的，都直接删掉这一行。
- 感谢墙和后台按状态的列表走 `sponsorships_status`（`status, id`），按 `id` 翻页；自己的记录走 `sponsorships_user`（`user_id, id`）。档位不存，按金额现算。今年的合计和笔数现算，一年几十笔。
- 「投喂鼠」徽章的规则（`badges/rules.ts`）查 `status = 'confirmed' AND NOT anonymous` 的人。

## 图片

表：`uploads`、`post_uploads`。

- 每张图存两个文件：`data/uploads/{哈希前两位}/{哈希}.webp` 是大图，同目录的 `{哈希}-960.webp` 是正文里显示的一档，长截图的只有顶上一段，尺寸见[总体设计 §8.3](design.md#83-图片)；动图只存大图。地址里带内容哈希，可以永久缓存。
- 动图（`uploads.animated`）保留每一帧，只存大图。`width`、`height` 是大图的尺寸，页面上的尺寸由它算出来，写进渲染好的 HTML。
- 发帖和编辑时，正文里用到的图片记进 `post_uploads`（编辑时先删后加）。
- 上传后 24 小时内没有被任何 `post_uploads` 引用、也不在草稿和编辑记录正文里的图片，每天清理，文件一起删掉。
- 头像统一转成 96px，缓存在 `data/avatars/{用户ID}.webp`，不进数据库，只用 `users.avatar_version` 控制刷新：地址是 `/avatars/{用户ID}.webp?v={版本}`，可以永久缓存；版本为 0 表示还没拉到。自己上传的头像也存在这里，`users.avatar_custom` 为真，刷新任务跳过它。
- 刷新任务每小时跑一次，只拉文件已经满 23 小时（或者还没有文件）的，一个接一个地拉，每个头像大约一天拉一次，新成员一小时内就有头像。拉到的图片和现有文件逐字节比较，变了才写入并给 `avatar_version` 加一，没变只更新文件时间；拉取失败的下一小时再试。

## QQ 消息映射与事件

表：`qq_message_links`、`events`。

- `qq_message_links` 以消息为主键，每行是某一层整理自的一条消息；一层可以有几条，一条消息只属于一层。和发帖、回复在同一个事务里写入；更新收录的楼层时，整个换成新的列表。群友引用某条消息回复时，按它找到对应的楼层。
- `position` 是这条消息在这一层里的顺序，按 `source.message_ids` 从 0 数。NapCat 的消息 ID 不按时间递增，所以要单独记顺序；新回答提醒（`GET /bot/answers`）引用的是主楼的第一条（`position = 0`）。
- 事件和触发它的写入在同一个事务里插入：事务提交了事件才存在，不会丢，也不会多。
- 事件 ID 按提交的先后编号，读取时直接按 `id > 游标` 取，不会越过还没提交的事件：

  ```sql
  SELECT * FROM events WHERE id > $cursor ORDER BY id LIMIT 100;
  ```

  插入时的 ID 只是临时的。提交时，延迟到提交才执行的约束触发器 `number_event` 先取一把事务级的咨询锁，再把 ID 换成标识列的下一个值；锁到提交完成才释放，所以先换号的事件一定先提交，读到某个 ID 时，比它小的都已经能读到。每个事件因此用掉两个 ID，ID 不连续。
- 咨询锁只在提交时持有，这时事务里的行锁都已经拿到，不会和别的事务互相等待；写了事件的事务提交时排一下队，按论坛的写入量可以忽略。不按事务号判断（比如 `pg_snapshot_xmin(pg_current_snapshot())`）：事务号的先后和插入事件的先后不一定一致，会漏事件；而且它看的是整个 PostgreSQL 实例，生产库和别的应用共用实例，别的库里的长事务会把事件挡住。
- 事务提交后发 `NOTIFY mousehole_events`（在写事件的事务里调用 `pg_notify`，PostgreSQL 在提交时才发出），bot 的事件流连接收到通知再按各自的游标读取，不用轮询；每次读之前记下已经收到几次通知，读的时候又来了通知就不再等，接着读；网页上跟着帖子的连接由进程里统一读一次再分发。未读通知数变化时发 `NOTIFY mousehole_notifications`，内容是这些人的 ID（逗号分隔，每次最多 500 个）。两个频道用连接池以外的同一个连接监听，断了一秒后重连，重连后当作都可能变了再读一次。
- 事件保留 7 天，每天清理；最新的一个不删，一周没有新事件时，跟上了的插件的游标照样能续上。

## 管理

表：`reports`、`archive_flags`、`audit_logs`、`settings`。

- 举报的是短评时填 `boost_id`，`post_id` 填它所在的楼层；同一个人对同一条内容只能举报一次。
- `reports.held`：L4 举报等级比自己低的人的回复时，这一层在同一个事务里改为 `hidden`（[总体设计 §6.6](design.md#66-等级)）；驳回这条举报时，这一层还是 `hidden` 就恢复。
- `archive_flags`：成员反馈收录有误的群聊楼层（`via = 'qq'`），每人每层一行，主键 `(post_id, user_id)`；版主处理后这一层的全部删掉（[总体设计 §6.5](design.md#65-bot-代操作)）。

- 审计日志记什么见[总体设计 §13](design.md#13-安全与隐私)。每行有 `actor_id`（以谁的身份）、`operator_id`（谁让 bot 做的）、`token_id`、`ip`、`user_agent`（截到 500 字）、`action`、对象和 `data`；`data` 存看得出改了什么的字段，正文只存开头 100 个字。和改动在同一个事务里写入。按操作人查走 `audit_logs_actor`，按 IP 查走 `audit_logs_ip`。
- 设置每个分组一行（`login`、`smtp` 等），字段的默认值写在代码里，加字段不用迁移。在进程内缓存，后台修改后立即刷新，不用重启。`smtp` 是发信邮箱的列表，每个邮箱的密码用 `APP_SECRET` 做 AES-256-GCM 加密后存入（IV、认证标签和密文拼起来存 base64）。

## 搜索

表：`post_search`。

- 检索数据单独成表，回复表保持紧凑，计数更新也不会牵动检索数据。
- 发布、编辑时在同一个事务里写入（`search` 模块的 `indexPost`），删除回复时去掉；改标题时重建主楼那一行。待审核和已隐藏的内容也在索引里，查询时按状态过滤，所以审核和隐藏不用动索引。正文取渲染后 HTML 的纯文本，主楼加上标题（权重 A）。
- 进程启动时把还没进索引的回复补上，所以要按新的切分方式重建，清空表再重启即可。
- 相似问题：把提问原文的所有二元组和单词用 `|` 连起来查，按 `ts_rank(…, 1 | 32)`（按楼层长度折算，落在 0 到 1 之间）取每个帖子最高的一层。提问里有学校时，查询里加上它的简称，带这所学校标签的帖子把得分 s 换成 s(2 − s)，仍在 0 到 1 之间。长楼层几乎什么词都有，不折算会总排在前面；不用 `ts_rank_cd`，因为一段长提问有上千个词，它要算好几分钟。
- 查询：应用把查询词切成二元组，每个词组成一个短语（例如"华东师范"变成 `'华东' <-> '东师' <-> '师范'`），多个词之间用 `&` 连接；学校的名字换成它的几种写法，用 `|` 连接，挨着别的校名里的字的用 `!` 排除（`!'东北' <-> '北大'`），再并上带这所学校标签的帖子。相关度是搜索词的 `ts_rank_cd`，加上每所学校的分：带标签的 1，标题里有名字的 1，只有正文里有的 0.1，和 `ts_rank_cd` 给标题、正文里一个词的一样。学校不用 `ts_rank_cd` 算：它每算一层，要给查询里的每个词和运算符各清 32KB 内存，几种写法加起来有几十个，在服务器上搜一所热门学校要 1 秒，这样算不到 0.1 秒。再和时间综合排序，再按可见范围过滤。命中片段从原文生成。

## 统计

表：`active_days`、`daily_stats`、`visits`、`mail_log`、`search_terms`、`app_days`。后台的数据页（[总体设计 §10.1](design.md#101-数据)）用。

- `active_days` 每人每天（北京时间）一行，`site` 是这天来过论坛，`qq` 是这天在群里活跃，留 400 天。由 `stats` 模块写：`user_days` 记一天的几处一起记，登录、看论坛、阅读上报和网页上的发帖、回复、表情回应、短评是 `site`，经 bot 来的（群里收录和代发）是 `qq`；成员同步里 `last_sent_at` 往后移的人，给移到的那天记 `qq`。写入用 `ON CONFLICT DO UPDATE … WHERE`，这天已经记过同一种的不再写。记一个人的一天时先锁住 `users` 里他那一行，和登录、阅读上报的顺序一样，同时记也不会互相等成死锁。不并进 `user_days`：那里的一行就是访问了一天，等级、签到和连续访问都看它，群里说话不算。
- `daily_stats` 每天一行，一直留着：`members`、`activated` 是成员数和已激活数（不算 bot 和站长）；`guests`、`guest_views`、`member_views` 由 `visits` 汇总，当天同一个 IP 和 User-Agent 上有人登录过的那行不算访客；`read_seconds`、`posts_read` 由 `user_days` 汇总；`page_bytes`、`api_bytes`、`image_bytes`、`asset_bytes` 是发出的页面、接口、图片和静态文件的字节数。每小时重算今天、昨天和上次汇总以来各天的汇总（上次是什么时候记在 `job_runs` 的 `daily_stats`），成员数只写今天的，所以过去每天的是那天最后一次的值；字节数每分钟累加。开始记录以前的天，这些列为 `NULL`。
- `visits` 每天每个"IP + User-Agent"一行，`user_id` 为空的是访客，登录了的另记一行（唯一约束 `NULLS NOT DISTINCT`）。`user_agent` 截到 500 字，`views` 是浏览数，`referrer` 是这天第一次从别的网站来时的域名，`landing` 是这天第一个打开的页面的路径。在进程内累计，每分钟写一次，记到写入时的那天，和浏览数一样。成员的行留 400 天，访客的留 90 天。成员主页上的访问记录走 `visits_user`（`user_id, day DESC`），同一个 IP 上的账号走 `visits_ip`（`ip, day DESC`）。
- `mail_log` 每封邮件一行，留 400 天：`kind` 是通知类型、`weekly`、`login`（验证码）或 `test`；`sent_at` 发出去的时间，`dropped_at` 丢掉的时间，`opened_at`、`clicked_at` 第一次打开、点击的时间，数据页按 `created_at` 分天。提醒和每周来信和 `mail_queue` 的那一行在同一个事务里写，`mail_queue.mail_id` 指向它；验证码和测试邮件不排队，发完记一行。由发邮件的 `platform/mail.ts` 写。
- `search_terms` 每天每个词一行，留 400 天：`term` 是去掉首尾空白、合并中间空白、转成小写后的搜索词，最多 100 字；`searches` 搜了几人次，`empty` 其中没有结果的几次。同一个人（用户 ID，访客按 IP）一天内搜同一个词只算第一次：这天谁搜过哪个词只记在进程内，不存库。只记网页上搜的第一页，不算 bot、站长和爬虫，由 `search` 模块写。
- `app_days` 鼠兜发来的使用数据（[总体设计 §6.8](design.md#68-鼠兜安卓-app)），每次登录、每天、每个 App 版本一行，再发来就换掉，留 90 天。`android` 和 `phone` 取自请求的 User-Agent；`version` 是那一天用的版本，更新当天有两行，也可能比发来时的旧；`session_id` 不设外键，退出登录后那一行就没了。`counts` 是 `{ 名字: 次数 }`，`times` 是 `{ 名字: [每一次的用时] }`，启动和等页面是毫秒，提醒是晚了几秒；`switches` 是最后一次发来时打开着的开关和设置；`crashes` 是闪退和卡死 `[{ at, frozen, trace }]`，`trace` 只有异常的种类和代码位置，类名是混淆过的，用鼠兜仓库的 `scripts/retrace.sh` 还原。按时间范围合计走 `app_days_day`，删除一个人的走主键。
- 登录方式现查操作日志里 `action = 'auth.login'` 的 `data->>'method'`，鼠币现查 `coin_ledger`，内容和排行现查 `threads`、`posts`、`reactions`，活跃用户再加上 `active_days`、`poll_votes`、`boosts`。这些只有数据页用，不另加索引。

## 风控

规则和用法见[总体设计 §10.2](design.md#102-风控)。

- `access_log` 登录的人每次请求一行，由 `risk` 模块在进程内攒着，每 15 秒写一次：`session_id`、`token_id` 是来自哪次登录、哪个令牌，不设外键，封禁后那两行就没了；`kind` 和 `target` 是读了什么（`thread`、`post`、`user`、一页列表 `list`、找人 `lookup`，或上报阅读的 `read`，见 `modules/risk/reads.ts`）和它的编号，按请求里写的存，个人主页可能是 `qq:号码`，列表和找人的为空；`thread_id` 是读的哪个帖子，单独取楼层的也有；`old` 是那个帖子当时已经 7 天没有新回复；`ahead` 是鼠兜为列表里看得见的帖子预先加载的；`agent` 是 Agent 的，用令牌或在浏览器里，和本人的分开数。`path` 不带查询串和通行码，最多 200 字。规则按 `access_log_user`（`user_id, at`）数最近 30 天；每天清掉 30 天前的，没处理完的记录和处理完不到半年的记录用到的除外。
- `risk_cases` 一条记录是一个人的一次异常，同一个人同时只有一条没处理完的（部分唯一索引）。`status`：`watched` 只过了提醒线，`banned` 封禁了，`cleared` 解封或确认正常；`tripped` 是过了的线 `[{ rule, level, value, limit }]`，每条规则留到过的最高值。它的依据是这个人从上一条的 `cleared_at` 到自己的 `cleared_at` 之间的日志，只按时间分，不在日志上记是哪一条的：每行日志只属于一条记录，什么时候写进来都一样。`cleared_at` 之前的日志不再计入规则；`trusted` 是处理时选了以后不再自动封禁；`seen_at` 是管理员第一次打开的时间。
- `risk_notes` 每条记录的经过：进入观察、封禁、处理和记下的申诉，`author_id` 为空的是系统自动做的。
- 登录和这次登录带来的请求靠操作日志里 `auth.login` 的 `data->>'session'` 对上。

## 二期（占位）

| 表 | 用途 |
| --- | --- |
| `conversations`、`conversation_members`、`messages` | 私信：会话、双方各自的已读位置和屏蔽状态、消息 |
| `group_notices`、`group_essences`、`group_files` | 同步来的群公告、精华消息、群文件目录 |

## 热点查询与索引

| 查询 | 索引 |
| --- | --- |
| 版块帖子列表（置顶在前，按最后回复时间） | `threads_board` |
| 首页"最新" | `threads_latest` |
| 首页"待解答" | `threads_unsolved` |
| 标签页 | `thread_tags_list` |
| 帖子里某一楼之后或之前的 20 层 | `posts_floor` |
| 回复某一条的楼层 | `posts_reply_to` |
| 列表里每个帖子的参与者 | `posts_floor` |
| 用户的帖子和回复 | `threads_author`、`posts_author` |
| 个人主页上被采纳的回答数 | `posts_accepted`（`author_id`，只含被采纳、没删的） |
| 全量同步时取出一个群的成员 | `group_members` 主键 |
| 重算一个人的成员资格 | `group_members_user` |
| 未读通知数 | `notifications_unread` |
| 给关注者发通知 | `thread_users_watchers` |
| 资料卡的关注数、粉丝数、认可数 | `user_follows` 主键、`user_follows_followee`、`endorsements` 主键 |
| 收藏列表 | `thread_users_bookmarks` |
| 已读列表、未读列表、读过的帖子数 | `thread_users_read` |
| 重算帮到的人 | `thread_users_thread` |
| 某枚徽章得到的人、资料卡上的徽章 | `user_badges_badge`（`badge_id, granted_at DESC`）、`user_badges` 的唯一索引 |
| 新帖（最近 7 天发布、没打开过） | 主键倒序取最近 7 天的，再排除 `thread_users` 里读过的 |
| 高频问题（总体设计 §8.22） | 不另建索引：每小时在后台算一次，顺序读一遍 `posts`，取问答帖的主楼和不回复别的楼层的楼层，有没有别人回答走 `posts_reply_to`；线上（5 万层）约 0.13 秒，变慢了再看。读列表时按算好的帖子 ID 走主键 |
| 由 QQ 消息找论坛内容 | `qq_message_links` 主键 |
| 由楼层找来源消息 | `qq_message_links_post` |
| 事件流续传 | `events` 主键 |
| 校验会话 | `sessions.token_hash` 唯一索引 |
| 校验 bot token 和成员的令牌 | `api_tokens.token_hash` 唯一索引 |
| 设置页里自己的令牌 | `api_tokens_user`（`user_id`，只含没撤销的） |
| 全文搜索 | `post_search_document` |
