# 接口清单

> 由 `pnpm docs:api` 从代码里各接口的定义生成，不要手改。约定、bot 的认证和代操作、成员同步、事件流和令牌见[接口](api.md)；请求和响应的完整结构见运行中的 `/api/v1/openapi.json`。

路径省略 `/api/v1` 前缀。「权限」一栏是网页用户需要的身份 / token 需要的范围，「成员」指已登录、没被冻结的账号；写着「版主」而范围是 `act` 的，token 要以版主的身份做，还得有 `moderate`。「对象」一栏是成功时返回的[对象](#对象)。

## 登录与账号

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/auth/methods` | 开着的登录方式<br>`{ code, link, email }`；邮件服务没配置时 `email` 也是 `false` |  | 访客 |
| GET | `/auth/code` | 浏览器轮询口令状态<br>等待中返回 `{ status: "pending", code, expires_at, hint }`；bot 确认后建立会话，返回 `{ status: "confirmed" }`；没有有效口令返回 `410 login_code_expired` |  | 发起口令的浏览器 |
| POST | `/auth/code` | 申请登录口令<br>6 位数字，5 分钟有效。返回 `code`、`expires_at` 和提示文案 `hint`，同时给这个浏览器设置 `login_code` Cookie。同一个 IP 10 分钟内最多 20 次 |  | 访客 |
| POST | `/auth/email` | 把登录验证码发到 QQ 邮箱<br>`{ qq }`。把验证码发到 `QQ号@qq.com`，返回 204；没同步过的 QQ 号返回 `403 not_member`；同一个 QQ 号 60 秒内只能发一次、每天最多 10 次，同一个 IP 10 分钟内最多 10 次；发信失败返回 `502 email_failed` |  | 访客 |
| POST | `/auth/email/verify` | 用邮件验证码登录<br>`{ qq, code }`。校验验证码，建立会话，返回 204；不对、过期或输错 5 次作废都返回 `400 email_code_invalid`，`message` 说明是哪种 |  | 访客 |
| POST | `/auth/link` | 用一次性登录链接登录<br>`{ token }`。建立会话，返回 204；链接无效、用过或过期返回 `400 login_link_invalid` |  | 访客 |
| POST | `/auth/logout` | 退出当前会话<br>未登录时也返回成功 |  | 访客 |
| GET | `/me/sessions` | 已登录的设备<br>`user_agent`、`device`（例如"Chrome · macOS"）、`ip`、时间、是否当前设备 | [Session](#session) | 已登录，只能在网页上 |
| PUT | `/me/phone` | 这台手机弹不弹通知<br>总体设计 §6.8，鼠兜用。`{ notifies }` 记在当前会话上；为 `true` 时，提醒邮件先等 10 分钟，手机说弹过了（`POST /notifications/shown`）就不发 |  | 成员，只能在网页上 |
| PUT | `/me/phone/proof` | 由手机的硬件证明这次登录在鼠兜里<br>总体设计 §6.8，鼠兜登录后调一次。`{ certificates }` 是安卓密钥认证（key attestation）的证书链，密钥自己的在前，每张是 DER 的 base64；生成密钥时的 challenge 要填这次登录的令牌（Cookie `session` 的值）。通过的这次登录按鼠兜算，看帖的界线更宽（总体设计 §10.2）；没通过的和网页一样，`refused` 说明原因。一时取不到谷歌的吊销名单时返回 `503 revocations_unavailable`，过后再试 |  | 成员，只能在网页上 |
| DELETE | `/me/sessions/{id}` | 让某个设备下线 |  | 已登录，只能在网页上 |
| GET | `/me/tokens` | 自己有效的令牌，最近用过的在前<br>见 api.md 第 8 节 | [MemberToken](#membertoken) | 已登录，只能在网页上 |
| POST | `/me/tokens` | 生成个人令牌<br>`{ name, scopes }`，`name` 最多 24 个字，`scopes` 为 `["read"]` 或 `["read", "act"]`；返回 `{ id, token }`，令牌只出现这一次。冻结的账号和站长返回 `403 forbidden` |  | 成员，只能在网页上 |
| DELETE | `/me/tokens/{id}` | 撤销自己的令牌<br>个人令牌和应用的都可以，立即失效 |  | 已登录，只能在网页上 |
| GET | `/oauth/authorize` | 校验授权请求，返回授权页要显示的<br>参数见 api.md 8.3 节。返回 `app`（`{ name, first_party }`）、`redirect_host`（回调地址的主机名）、`local`（回调是不是本机）、`scopes`（请求的范围）、`level` 和 `role`（自己的等级和角色，提示发内容要 L3）。请求有误要带着错误跳回时，返回 `{ redirect_url }`。`client_id`、`redirect_uri` 不对或应用已停用返回 `400 invalid_client`；没登录时同 POST；冻结的账号和站长授权 Agent 的应用返回 `403 forbidden`，授权页显示原因 |  | 访客，只能在网页上 |
| POST | `/oauth/authorize` | 允许或拒绝授权<br>参数同校验授权请求，加 `approve`（是否允许，Agent 的应用要带，不是 `true` 就带着 `access_denied` 跳回）和 `scopes`（本人选定的范围，只能比请求的少，多了返回 `400`；不带时就是请求的）；返回 `{ redirect_url }`：带着授权码或错误的回跳地址。自家应用的授权页加载时直接调用它，不看这两项。没登录时，带 `prompt=none` 的返回带着 `error=login_required` 的地址，不带的返回 `401`，授权页转去登录页 |  | 访客，只能在网页上 |
| GET | `/me` | 当前用户<br>bot 代表某人时返回这个人 | [Me](#me) | 已登录 / `profile` |
| PATCH | `/me` | 修改自己的设置，只改带了的字段<br>返回改好的设置。`custom_name`（最多 24 个字，`null` 改回跟着 QQ，显示名随即重算）、`custom_bio`（最多 60 个字，`null` 改回跟着 QQ）、`allow_proxy`、`hide_from_guests`、`relations_public`、`title_badge_id`（只能是自己得到的金徽章或银徽章，否则 `400 badge_not_title`；`null` 改回 QQ 的专属头衔）、个性化（总体设计 §8.16；和现在不同又没解锁的返回 `403 cosmetic_locked`）：`background`（预设的 key，`null` 是不用背景；上传的用 `PUT /me/background`）、`background_opacity`（背景浓淡，20–100 的整数）、`frame`、`theme`（`null` 改回默认）；`shown_badge_ids`（最多 3 枚自己得到的徽章，否则 `400 badge_not_owned`；`null` 改回默认规则）；`user_status`（`{ emoji, text, until }`，`text` 最多 30 个字，`until` 是 Unix 秒、`null` 是不清除；整个为 `null` 是清除状态）；`pins`（最多 6 个自己发的、没匿名、没删除、没隐藏的帖子 ID，否则 `400 thread_not_pinnable`）；`showcase`（最多 1000 个字，`null` 是不要展柜）、`weekly_email`、`notify_email`、`notify_prefs`（每类的 `site`、`email` 都可以只带一个，只改带了的开关；没改过的开关跟着站长设的默认值） | [MySettings](#mysettings) | 成员 / `act` |
| GET | `/me/settings` | 自己的设置<br>个性化的各项见总体设计 §8.16 | [MySettings](#mysettings) | 已登录 / `read` |
| GET | `/me/export` | 导出自己的全部内容<br>作为附件 `mousehole-{id}.json` 下载：`user`（`id`、`qq`、`display_name`、`bio`）、`posts`（发过的主楼和回复，Markdown 原文，含待审核和已隐藏的，不含删掉的；`floor` 为 1 的就是自己发的帖子）、`boosts`、`bookmarks`；每小时最多 3 次 |  | 已登录，只能在网页上 |
| PUT | `/me/avatar` | 上传头像<br>multipart 的 `file` 字段，最大 20MB，格式同图片上传，裁成 96px 的方图；之后不再跟着 QQ 刷新。动图只留第一帧，兑换了动态头像的照常会动，压缩后超过 200KB 返回 `400 avatar_too_large`。返回 `{ avatar_url }` |  | 没被禁言的成员 / `act` |
| DELETE | `/me/avatar` | 头像改回跟着 QQ<br>立刻拉一次 QQ 头像，返回 `{ avatar_url }`；拉取失败返回 `502 fetch_failed`，头像不变 |  | 成员 / `act` |
| PUT | `/me/background` | 上传背景<br>总体设计 §8.16。multipart 的 `file` 字段，格式和大小同图片上传；`card`、`profile` 是在原图（按 EXIF 转正以后）上裁的区域 `x,y,宽,高`，单位像素，`card` 是方形 1:1（资料卡和手机上的主页用），`profile` 是横版 3:1（宽屏的主页用）。返回 `{ card_url, profile_url }`。L3 以下返回 `403 cosmetic_locked`；裁的区域超出图片返回 `400 invalid_crop`；没兑换上传背景的动态版时动图只留第一帧；动图压缩后方形超过 800KB 或横版超过 1MB 返回 `400 background_too_large`；每人每小时最多 10 次 |  | 没被禁言的成员 / `act` |
| POST | `/me/looks` | 用鼠币兑换动态版<br>总体设计 §8.16。`{ kind, key }`，`kind` 为 `background`、`frame` 或 `avatar`，上传背景的和动态头像的 `key` 为 `custom`，兑换后可以上传动图。只是兑换，换上照常用 `PATCH /me`。返回设置，同 `GET /me/settings`。这一款没有动态版返回 `400 invalid_request`；还没够得上这一款的等级返回 `403 cosmetic_locked`；鼠币不够返回 `403 coins_insufficient`；兑换过了返回 `409 look_owned` | [MySettings](#mysettings) | 成员，只能在网页上 |
| GET | `/me/coins` | 鼠币余额和明细，最近的日子在前<br>总体设计 §8.17，每页 50 条。`since`、`until`（Unix 秒，算 `[since, until)`）按 `day` 那天北京时间的零点筛，`reason` 只要一种。另带余额 `coins`，和这段时间里每种原因的条数和合计 `totals`，不受 `reason` 影响 | [CoinEntry](#coinentry) | 已登录 / `read` |
| GET | `/me/drafts` | 自己的草稿，最近改过的在前<br>`thread`（回复的帖子 `{ id, title, my_anonymity }`，`my_anonymity` 同帖子详情；发帖的为 `null`）、`title`、`excerpt`（正文前 100 个字）、`updated_at` |  | 已登录，只能在网页上 |
| GET | `/me/drafts/{key}` | 一份草稿<br>`key` 为 `new` 是发帖的，为帖子 ID 是回复这个帖子的；没有返回 `404 draft_not_found` | [Draft](#draft) | 已登录，只能在网页上 |
| PUT | `/me/drafts/{key}` | 保存草稿，整份替换<br>`{ body, title?, board?, kind?, poll?, lottery?, positioning?, tags?, author_anonymous?, anonymous_replies?, reply_to_id? }`，回复的草稿用 `author_anonymous` 记这条回复是否匿名；回复的帖子不存在返回 `404`，不在这个帖子里的 `reply_to_id`、不存在的版块不保存。发帖、回复成功后论坛删掉对应的草稿，180 天没动过的每天清理 |  | 已登录，只能在网页上 |
| DELETE | `/me/drafts/{key}` | 放弃草稿 |  | 已登录，只能在网页上 |
| PUT | `/me/reader` | 说明这次登录是本人还是 Agent 在用<br>`{ reader }`。翻得不像真人时，这次登录取内容会得到 `403 reader_unsaid`，说明后才能继续：`person` 本人，一天内不再问；`agent` 是 AI 助手或自动化程序，没问也可以说，这次登录读过的都改按 Agent 计算，直到重新登录（总体设计 §10.2） |  | 已登录，只能在网页上 |
| PUT | `/me/phone/days/{day}` | 这台手机一天的使用数据<br>总体设计 §6.8，鼠兜用。记在当前会话上，同一天、同一个版本的再发来就换掉。只收次数、用时、开关和闪退的代码位置 |  | 成员，只能在网页上 |
| DELETE | `/me/phone/days` | 删除自己的使用数据<br>总体设计 §6.8，在鼠兜里关掉「发送使用数据」时用；所有手机发来的都删 |  | 成员，只能在网页上 |

## 用户

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/users` | 找成员，编辑器的 @ 补全用<br>`q`：最多 8 个，匹配和排序同 `/users/search`；不含冻结的账号。每项比用户简要信息多一个 `qq` | [UserBrief](#userbrief) | 成员 / `read` |
| GET | `/users/search` | 搜索页找人<br>每页 20 个，最多 100 个，再多请把名字写全一些。`q`（最多 30 个字）、`cursor`。名字、所在群（启用的群、还没退）的群名片、QQ 昵称包含 `q` 的，`q` 是 5 位以上的数字时还有 QQ 号以它开头的；QQ 号正好是它的在前，再是还在群里的、名字以它开头的，再按最近活跃；不含 bot 和站长。每项比用户简要信息多 `qq`、`frozen`（已冻结）、`thread_count`、`post_count` 和 `match`：名字以外对上的，`{ field: "card", text, group }` 是 `group` 群里的群名片，`{ field: "qq_nickname", text, group: null }` 是 QQ 昵称，名字或 QQ 号对上的为 `null`。冻结的账号返回 `403` | [UserBrief](#userbrief) | 成员 / `read` |
| GET | `/users/{user}` | 资料卡<br>显示名、头像、角色、专属头衔、个性签名，以及统计（帖子数、回复数、获赞数、认可数、被采纳的回答数 `solved`、徽章有几种 `badges`、访问天数、阅读时间、读过的帖子和回复数、帮到的人 `people_reached`、被读次数 `reads`；本人另有最近 7 天的 `reads_week`），`badges`（本人选的展示徽章，按选的顺序；没选过的最多 3 枚，金的在前，同档的最近得到的在前），以及个性化（总体设计 §8.16）：`frame`、`user_status` 同楼层里的用户，`background`（预设的 `{ preset, moving }` 或上传的 `{ card_url, profile_url }`，没有为 `null`）、`background_opacity`（背景浓淡，20–100）、`theme`（`null` 是默认）；QQ 号，群名片、入群时间和最近发言时间（和名字取自同一个群），是否冻结、是否激活、是否公开赞和关系（`relations_public`）。统计里还有关注数、粉丝数和认可数；`followed`、`endorsed` 表示自己是否关注、认可了 TA。个人主页只给成员和 bot 看，冻结的账号只看得到自己的（总体设计 §8.10） | [User](#user) | 成员、本人 / `read` |
| PATCH | `/users/{user}` | 设置角色<br>`{ role }`，`user`、`moderator`、`admin` 会锁定，同步不再覆盖；`null` 解锁，按群里的角色重算。bot 账号和自己的不能改（`403`）；把人设为管理员、改管理员的角色、解锁后会变成管理员的，只有站长能做（`403`）；记操作日志 |  | 管理员 / `admin` |
| GET | `/users/{user}/showcase` | 个人主页上的展柜和代表作<br>总体设计 §8.16，资料卡用不到，所以单独取。`showcase_html`（渲染好的展柜，图片显示成链接，没有为 `null`）、`pins`（按 TA 排的顺序，每项 `{ id, title, board, reply_count, like_count }`；删除、隐藏了的和看的人打不开的不在里面） |  | 成员、本人 / `read` |
| GET | `/users/{user}/relations` | 某人的关注、粉丝和认可名单<br>`list` 为 `following`（TA 关注的人）、`followers`（粉丝）、`endorsing`（TA 认可的人）或 `endorsers`（认可 TA 的人），最新的在前，每页 50 个，`cursor` 是已经列出的人数；每项是 `{ user, created_at }`，关掉公开的人不在里面。可见范围同 `likes` | [UserBrief](#userbrief) | 成员 / `read` |
| PUT | `/users/{user}/follow` | 关注某人<br>TA 发新帖时通知我；不能关注自己（`400`） |  | 成员 / `act` |
| DELETE | `/users/{user}/follow` | 取消关注某人 |  | 成员 / `act` |
| PUT | `/users/{user}/endorsement` | 认可某人的帮助<br>每人对每人一次。不能认可自己（`400`） |  | 成员 / `act` |
| DELETE | `/users/{user}/endorsement` | 撤回对某人的认可 |  | 成员 / `act` |
| DELETE | `/users/{user}/customization/{item}` | 清除不合适的个性化<br>总体设计 §8.16。`item` 为 `background`、`status` 或 `showcase`，带 `{ reason }`，理由必填，记操作日志 |  | 版主 / `moderate` |
| GET | `/users/{user}/level` | 某人的等级和升级进度 | [LevelProgress](#levelprogress) | 本人、管理员 / `read` |
| PUT | `/users/{user}/level` | 设定某人的等级<br>`{ level, locked }`，`level` 为 0–5，L5 只能这样授予；`locked` 为 `false` 时之后照常自动升降。升级时本人收到通知；记操作日志 |  | 管理员 / `admin` |
| GET | `/badges` | 全部徽章，按组排 | [Badge](#badge) | 访客 |
| GET | `/badges/{id}` | 一枚徽章和得到的人，最近的在前<br>每页 50 个，`cursor` 是已经列出的人数。`{ badge, items: [{ user, granted_at }], next }` | [Badge](#badge)、[UserBrief](#userbrief) | 成员 / `read` |
| GET | `/users/{user}/badges` | 某人得到的全部徽章<br>按组和档排。每项是徽章，加 `count`（得到几次）、`granted_at`（最近一次）；能得多次的带 `posts`（最近 10 次的 `{ thread_id, title, post_id, floor, granted_at }`） | [UserBadge](#userbadge) | 成员、本人 / `read` |
| GET | `/coins/leaderboard` | 鼠币排行榜<br>总体设计 §8.17。`period` 为 `week`（默认，本周一起）、`month`（本月 1 日起）或 `all`，按北京时间；前 50 名 `{ items: [{ user, earned }] }`，`earned` 是这段时间挣到的鼠币，`user` 同楼层里的用户；不含 bot 和冻结的账号 | [UserBrief](#userbrief) | 成员 / `read` |
| GET | `/users/{user}/threads` | 某人发过的帖子，最新的在前<br>每页 30 个，不含匿名内容。`since`、`until`（Unix 秒，算 `[since, until)`）按发布时间筛 | [ListedThread](#listedthread) | 成员、本人 / `read` |
| GET | `/users/{user}/posts` | 某人的回复，最新的在前<br>不含主楼，每页 30 个，`cursor` 是上一页最后一条的 ID。`solved=true` 只要在别人的问答帖里被采纳的回答，`since`、`until`（Unix 秒，算 `[since, until)`）按发出的时间筛。每条带所在的帖子和正文前 140 个字的纯文本，不含匿名内容 |  | 成员、本人 / `read` |
| GET | `/users/{user}/likes` | 某人留过表情回应的楼层，最新的在前<br>每页 30 个，`cursor` 是已经列出的条数。每条同 `/users/{user}/posts`，另带 `emoji` 和 `liked_at`，`since`、`until`（Unix 秒，算 `[since, until)`）按 `liked_at` 筛。TA 关掉了公开时只给本人，别人得到 `403 relations_hidden`（总体设计 §9） |  | 成员 / `read` |
| GET | `/users/{user}/summary` | 某人的概要：获赞最多的楼层，和谁互相常赞<br>`top_posts` 获赞最多的 5 层（含主楼）；`likers` 最常赞 TA 的人、`liked` TA 最常赞的人，各 10 个，每项是 `{ user, count }`。匿名楼层不算，关掉公开的人不出现；两份名单只给成员，TA 关掉公开时只给本人，其余为 `null` | [UserBrief](#userbrief) | 成员、本人 / `read` |
| PUT | `/users/{user}/restriction` | 禁言或封禁<br>`{ type, until, reason }`，`type` 为 `mute` 或 `ban`，`until` 是到期的 Unix 秒、`null` 为永久，已有的就换掉，封禁只有管理员能换；只能对普通成员（版主和管理员返回 `403`）。封禁同时让他所有设备下线。理由记进操作日志 |  | 封禁要管理员 / `admin`，禁言要版主 / `moderate` |
| DELETE | `/users/{user}/restriction` | 解除禁言或封禁<br>可附 `{ reason }`。没有被限制返回 `404 not_restricted` |  | 版主，解除封禁要管理员 / `moderate` |
| GET | `/users/{user}/visits` | 某人的访问记录，最近的在前<br>总体设计 §10.1，每页 50 条，`cursor` 是已经列出的条数。`items` 每条 `{ day, ip, device, user_agent, views }`，`device` 是从 User-Agent 看出的浏览器和系统；`others` 是这个人用过的 IP 上来过的其他账号，共用的 IP 多的在前，最多 20 个，每项 `{ user, ips }`，`ips` 是共用的那些 | [UserBrief](#userbrief) | 站长，只能在网页上 |

## 版块与标签

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/boards` | 版块列表，按后台排好的顺序<br>访客看不到仅成员版块，成员看得到等级不够的版块（`read_level` 比自己高） | [Board](#board) | 访客 |
| POST | `/boards` | 新建版块<br>`slug`（小写字母、数字和短横线，建好后不能改）、`name`，以及可选的 `description`、`color`、`visibility`、`read_level`、`post_role`、`post_level`、`default_kind`、`review_mode`（不带时先发后审）。`read_level` 大于 0 时版块自动是仅成员，`visibility` 改成公开时 `read_level` 归零；排在最后。地址重复返回 `409 board_exists` | [Board](#board) | 管理员 / `admin` |
| GET | `/boards/{slug}` | 版块信息<br>访客看仅成员版块返回 `404 board_not_found` | [Board](#board) | 访客 |
| PATCH | `/boards/{slug}` | 修改版块，只改带了的字段<br>`position` 把版块移到第几位（从 0 开始），其他版块依次顺延 | [Board](#board) | 管理员 / `admin` |
| DELETE | `/boards/{slug}` | 删除版块<br>有过帖子（包括已删除的）的版块返回 `409 board_not_empty` |  | 管理员 / `admin` |
| GET | `/tags` | 标签列表<br>话题、院校、方向依次排列，同一类里用得多的在前 | [Tag](#tag) | 访客 |
| POST | `/tags` | 新建标签<br>`{ name, kind, short_names? }`，`short_names` 是院校的简称；重名返回 `409 tag_exists` | [Tag](#tag) | 版主 / `moderate` |
| PATCH | `/tags/{id}` | 修改标签的名字、类别或简称，只改带了的字段<br>新名字已有标签在用时返回 `409 tag_exists` | [Tag](#tag) | 版主 / `moderate` |
| DELETE | `/tags/{id}` | 删除标签<br>帖子上的这个标签一并去掉 |  | 版主 / `moderate` |
| POST | `/tags/{id}/merge` | 把标签合并到另一个<br>`{ into }`。帖子都改用那个标签，这个标签删除 | [Tag](#tag) | 版主 / `moderate` |
| GET | `/site` | 页面要用的站点设置<br>`{ banner }`，公告横幅，空字符串不显示 |  | 访客 |

## 帖子

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/threads` | 帖子列表<br>每页 30 个，`limit` 可以改小。`board`、`tag`（可以重复带几个，要同时有）、`view`、`since`、`until`、`cursor`；版块或标签不存在返回 404。`view` 默认 `latest`（按最后回复），还可以是 `created`（按发布时间）、`hot`（热门）、`unsolved`（待解答：在论坛上发的、没有采纳的问答帖，收录来的不算）、`unanswered`（没人回复的问答帖，收录来的也算）；以下几种要登录：`unvoted`（待投票：他人发的、还在投票、自己没投过的投票帖）、`unread`（读过、之后有新楼层）、`read`（读过的，按最后阅读时间）、`posted`（自己发过或回复过的，删掉的回复不算，按最后回复）、`bookmarked`（收藏的，按收藏时间）。`since`、`until`（Unix 秒，算 `[since, until)`）按这个列表排序的时间筛，热门按发布时间，`posted` 按自己在里面发言的时间。`latest` 的第一页先列置顶的帖子：首页是全站置顶，版块页还有版块内置顶；按标签或时间筛选时不置顶。`lines=true` 时每个帖子带上 `line`，标题下的一句话 | [ListedThread](#listedthread) | 访客 |
| POST | `/threads` | 发帖<br>`board`、`title`（4–80 个字）、`content`、`kind`（不带时用版块的默认类型）、`tags`（最多 5 个，只能用已有的）、`source` 和 `created_at`（api.md 2.5 节）、`anonymous`（楼主匿名）、`anonymous_replies`（楼主以外的人回复时匿名），后两个发出后不能改。`kind` 为 `poll` 时要带 `poll`（对象 PollInput），为 `lottery` 时要带 `lottery`（对象 LotteryInput）而且不能匿名，别的类型不能带；都是发出后不能改。L2 起才能发投票帖和抽奖帖（保研定位除外），否则返回 `403 level_required`。`kind` 为 `question` 时消耗 1 鼠币（总体设计 §8.17），不够返回 `403 coins_insufficient`；带 `source` 的不扣。只有版主能发的版块返回 `403 forbidden`。先审后发的版块里，版主以外的人发的帖子 `status` 为 `pending`，通过后才公开 | [ThreadDetail](#threaddetail) | 没被禁言的成员 / `act` |
| GET | `/threads/new` | 某个时间以后的新话题，最热的在前<br>总体设计 §6.8。`since` 是 Unix 秒，最多往前 7 天。按回复数 × 2 + 赞数 + 浏览数 / 20 排，返回最热的 30 个和一共有几个，每个带 `line` | [ListedThread](#listedthread) | 访客 |
| GET | `/threads/tags` | 一个列表里的帖子在哪些版块、带着哪些标签<br>总体设计 §6.8。参数同帖子列表，没有 `cursor` 和 `limit`；`view=frequent` 是高频问题（`GET /threads/frequent`），只认 `tag`，要登录。返回 `{ total, boards, tags }`：这个列表一共有几个帖子，和各版块、各标签在其中有几个，多的在前；接着按其中的版块或标签筛，不会是空的。要登录的列表同帖子列表 |  | 访客 |
| GET | `/threads/counts` | 当前范围里未读、待解答和待投票的帖子各有几个<br>`board`、`tag`，返回 `{ unread, unsolved, unvoted }` |  | 已登录 / `read` |
| GET | `/threads/frequent` | 高频问题<br>总体设计 §8.22。至少 3 个人在至少 3 个不同的日子（北京时间）问过、近 90 天里还有人问的问答帖，问过的人多的在前，每小时重算一次。`tag`、`cursor`，每页 30 个；标签不存在返回 404。每项是 `thread`（同列表）、`askers`（问过的人数：楼主，和后来在别的日子又问了一遍、有别人回答的人；同一个人实名和匿名算两个）和 `lead`（AI 总结的第一句，没有、没打开或者访客不能看时为 `null`）；另带 `topics`：其中的话题标签和各有几个，多的在前 | [Thread](#thread) | 成员 / `read` |
| GET | `/threads/frequent/count` | 高频问题有几个<br>返回 `{ count }`，只数能打开的 |  | 成员 / `read` |
| GET | `/threads/{id}` | 帖子详情<br>楼层（包括主楼）用 `/threads/{id}/posts` 取。合并到了别的帖子的返回 `404 thread_merged`，带 `thread_id`、`floor`：它的主楼现在在哪个帖子的第几楼，看不到那个帖子的人得到 `404 thread_not_found`。仅成员可看的帖子，访客得到 `401 login_required`，带上标题 `title`；请求头 `X-Pass: {帖子 ID}.{通行码}` 能打开 bot 发的链接指向的那一个（总体设计 §8.10） | [ThreadDetail](#threaddetail) | 访客 |
| PATCH | `/threads/{id}` | 修改帖子，只改带了的字段<br>楼主可以改 `title`、`tags`；版主还可以改 `board`（移动版块）、`pinned`（0–2）、`featured`、`locked`、`status`（`visible` 或 `hidden`，审核见 api.md 第 3 节）和 `reason`（隐藏的理由，最多 200 个字，会告诉作者）。L4 起可以改等级比自己低的人的 `title`、`tags`、`board`（只能移到自己能发帖的版块），L5 还可以改 `locked`；版主的和匿名的帖子不行（总体设计 §6.6）。改标题记在主楼的编辑记录里；锁定后只有版主和 L5 能改 | [ThreadDetail](#threaddetail) | 楼主、版主、L4 / `act` |
| DELETE | `/threads/{id}` | 删除帖子<br>有人回复后楼主不能删，只有版主能删 |  | 楼主、版主 / `act` |
| GET | `/threads/{id}/stream` | 帖子的事件流（SSE）<br>这个帖子的新回复、编辑和删除，事件名是 `post.created`、`post.updated`、`post.deleted`，`data` 是楼层号；每 20 秒一条心跳注释 |  | 访客 |
| GET | `/threads/{id}/posts` | 楼层，按楼层号升序<br>每次 20 层，`limit` 可以改，最多 500，一次取完整个帖子。`after=N` 取第 N 楼之后的（默认 0，从主楼开始），`before=N` 取第 N 楼之前的，二选一；不足 `limit` 层说明这个方向到头了。删除的楼层也在，带 `deleted: true`；待审核和已隐藏的楼层只给作者和版主，别人看到的楼层号会跳过它们。合并到了别的帖子的返回 `404 thread_merged`，带 `thread_id`、`floor`：要的那一楼（`after` 的下一楼或 `before` 的上一楼）现在在哪，看不到那个帖子的人得到 `404 thread_not_found` | [Post](#post) | 访客 |
| POST | `/threads/{id}/posts` | 回复帖子<br>`content`、`reply_to_id`（回复同一帖子里的哪一层，可选）、`anonymous`（只开了楼主匿名的帖子里，楼主以外的人这条回复是否匿名，不带是实名；别的情况带了返回 `400 invalid_request`）、`source` 和 `created_at`（api.md 2.5 节）；锁定的帖子只有版主能回复，否则返回 `403 thread_locked`；帖子待审核或已隐藏时不能回复（`403 forbidden`）。先审后发的版块里，版主以外的人发的回复 `status` 为 `pending` | [Post](#post) | 没被禁言的成员 / `act` |
| GET | `/threads/{id}/aliases` | 匿名的人各是谁<br>总体设计 §8.12。`{ items: [{ number, user }] }`，按编号排；每次查看记操作日志 `thread.reveal` | [UserBrief](#userbrief) | 管理员，只能在网页上 |
| POST | `/threads/{id}/read` | 记录阅读<br>`{ floors: [[1, 20], [480, 495]], seconds: 95 }`，读过的楼层区间（含两端）并入已读，超出楼层数的部分不算；自己看不到的楼层（待审核、已隐藏），读过它后面的一楼或者读到能看到的最后一楼时一并算读过，但不计入阅读统计；`seconds` 计入阅读时间，单次最多算 120 秒，也不超过距上次上报或访问过去的秒数。说的是新读到的楼层的通知（回复、@、新楼层、新帖这几类）一并标为已读。只有网页上报，见总体设计 §8.9，bot 调用返回 `403`；AI 助手在浏览器里读的不记 |  | 已登录，只能在网页上 |
| PUT | `/threads/{id}/bookmark` | 收藏帖子<br>已经收藏的不变，收藏列表里的位置也不变 |  | 成员 / `act` |
| DELETE | `/threads/{id}/bookmark` | 取消收藏帖子 |  | 成员 / `act` |
| PUT | `/threads/{id}/subscription` | 设置帖子的关注级别<br>`{ level }`，`watching` 每个新楼层都通知，`normal` 回复我、@我时通知，`muted` 都不通知；没设置过是 `normal`，发帖的人是 `watching` |  | 成员 / `act` |
| PUT | `/threads/{id}/answers/{post}` | 采纳一层回答<br>总体设计 §8.1。只能是问答帖子里公开、没删的回复（不含主楼），否则 `400`；可以采纳几层，已经采纳的不变；帖子待审核或已隐藏时返回 `403`。每采纳一层，回答的人收到通知，产生 `thread.solved` 事件；锁定后只有版主能改。返回帖子详情 | [ThreadDetail](#threaddetail) | 楼主、版主 / `act` |
| DELETE | `/threads/{id}/answers/{post}` | 取消采纳这一层<br>没采纳的不变。被采纳的回答被删除时也自动取消 | [ThreadDetail](#threaddetail) | 楼主、版主 / `act` |
| PUT | `/threads/{id}/poll/vote` | 投票、改票或撤票<br>`{ options }`，选项 ID；再投就换掉原来的，空数组是撤票。分行投票每行最多选一项，可以只投其中几行。单选选了几项、分行投票同一行选了几项、超过 `max_choices`、选项不在这个投票里返回 `400`；投票已结束返回 `403 poll_closed`，帖子锁定返回 `403 thread_locked`，待审核或已隐藏返回 `403`；不是投票帖返回 `404 poll_not_found`。返回投票 | [Poll](#poll) | 没被禁言的成员 / `act` |
| POST | `/threads/{id}/poll/close` | 提前结束投票<br>已经结束的不变。返回投票 | [Poll](#poll) | 楼主、版主 / `act` |
| GET | `/threads/{id}/poll/options/{option}/voters` | 投了某个选项的人，先投的在前<br>`{ items }`；匿名投票，或者自己还看不到结果时返回 `403` | [UserBrief](#userbrief) | 成员 / `read` |
| PUT | `/threads/{id}/lottery/entry` | 参与抽奖<br>已经参与的不变。只用于 `entry` 为 `button` 的抽奖，回复参与的返回 `403`。楼主、帖子锁定（`thread_locked`）、待审核或已隐藏返回 `403`，等级不够返回 `403 level_required`，已开奖、过了开奖时间或已取消返回 `403 lottery_closed`；不是抽奖帖返回 `404 lottery_not_found`。返回抽奖 | [Lottery](#lottery) | 没被禁言的成员 / `act` |
| DELETE | `/threads/{id}/lottery/entry` | 退出抽奖<br>没参与的不变。错误同参与抽奖。返回抽奖 | [Lottery](#lottery) | 成员 / `act` |
| POST | `/threads/{id}/lottery/cancel` | 开奖前取消抽奖<br>参与的人收到站内通知。已开奖或已取消返回 `403 lottery_closed`。返回抽奖 | [Lottery](#lottery) | 楼主、版主 / `act` |
| GET | `/threads/{id}/lottery/entries` | 参与抽奖的人<br>`{ items: [{ user, prize }] }`，`prize` 是中了第几个奖项（从 0 数），没中为 `null`。开奖前按参与的先后，开奖后按抽中的先后，就是复核时排出的顺序 | [UserBrief](#userbrief) | 成员 / `read` |
| POST | `/threads/{id}/suggestions` | 建议修改帖子的标题、版块和标签<br>总体设计 §6.6。`{ title?, board?, tags?, reason? }`，`reason` 最多 100 个字；只算和现在不一样的字段，一项都没改返回 `400`。帖子要是等级比自己低的人发的（不含版主的和匿名的），版块只能选自己能发帖的；锁定的帖子返回 `403 thread_locked`；对这个帖子已有待处理的建议返回 `409 suggestion_exists`。楼主收到站内通知 |  | L3 / `act` |
| PATCH | `/suggestions/{id}` | 处理修改建议<br>`{ status }`，`accepted` 照建议修改，`rejected` 不改；已经处理过的返回 `409 suggestion_handled`，帖子被删了返回 `404`。新标题记在主楼的编辑记录里，算提建议的人改的；记操作日志。提建议的人收到站内通知，版主处理的楼主也收到 |  | 楼主、版主 / `act` |
| POST | `/threads/{id}/merge` | 把这个帖子并进另一个<br>总体设计 §8.20。`{ into, title?, board?, tags?, kind? }`，`into` 是留下的帖子，其余是合并后留下的帖子的设置，不带的保持它原来的；`tags` 不带时是两边的合起来，超过 5 个返回 `400`；`kind` 是 `discussion` 或 `question`。两个帖子有一个不能合并的（类型、匿名、不公开、已删除，或者是同一个）返回 `400`。返回 `{ thread_id, floor }`：留下的帖子和被并帖的主楼现在在第几楼 |  | 版主 / `moderate` |
| POST | `/threads/{id}/renumber` | 按发的时间重排楼层号<br>总体设计 §8.20，主楼还是 1 楼。返回 `{ moved }`，换了号的层数 |  | 版主 / `moderate` |
| PATCH | `/threads/{id}/summary` | 关闭或恢复这个帖子的 AI 总结<br>`{ disabled }`。关闭时删掉已有的总结，之后不再写；恢复后按规则重写。记操作日志 |  | 版主 / `moderate` |

## 楼层

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/posts/{id}` | 单个楼层 | [Post](#post) | 访客 |
| PATCH | `/posts/{id}` | 修改楼层<br>`content`：Markdown 或 OneBot 消息段，旧的正文进编辑记录。收录的楼层更新时带上 `source`，是这一层整理自的全部消息，替换原来的，其中有消息属于别的楼层时返回 `409 source_exists`；版主也能改别人的，L5 能改等级比自己低的人的（不含版主的和匿名的），版主还可以改 `status` 和 `reason`，同帖子。主楼的状态跟着帖子（`400`）；帖子待审核或已隐藏时不能改回复的状态（`403`）；锁定的帖子只有版主能改 | [Post](#post) | 作者、版主 / `act` |
| DELETE | `/posts/{id}` | 删除回复<br>楼层号保留，显示"该楼已删除"。主楼不能单独删除（`400`），要删就删整个帖子 |  | 作者、版主 / `act` |
| GET | `/posts/{id}/replies` | 回复这一层的楼层，按楼层号升序<br>每次最多 20 层。`after=N` 取第 N 楼之后的，不足 20 层说明取完了 | [Post](#post) | 访客 |
| GET | `/posts/{id}/revisions` | 编辑记录，最近的在前<br>每次修改之前的 `body`，改标题时还有旧的 `title`，以及修改人 | [Revision](#revision) | 作者、版主 / `read` |
| POST | `/preview` | 预览 Markdown<br>`{ markdown }`。渲染成发布后的 HTML，返回 `{ html }`，编辑器预览用；每人每分钟最多 120 次 |  | 没被禁言的成员 / `act` |
| PUT | `/posts/{id}/reaction` | 留下或换掉表情回应<br>`{ emoji }`，取 `heart`（点赞）、`+1`、`laughing`、`open_mouth`、`clap`、`tada`、`hugs`、`thinking`、`sob`、`mouse` 之一；每人一个，已有就替换；不能回应自己的楼层。从群里收录的带 `source` 和 `created_at`（api.md 2.5 节） |  | 没被禁言的成员 / `act` |
| DELETE | `/posts/{id}/reaction` | 取消自己的表情回应 |  | 成员 / `act` |
| GET | `/posts/{id}/reactions` | 谁回应了什么，最近的在前<br>每次 50 个。可按 `emoji` 筛选，`cursor` 翻页 | [UserBrief](#userbrief) | 访客 |
| PUT | `/posts/{id}/boost` | 留下或修改自己在这一层的短评<br>`{ body }`，不超过 16 个字（emoji 算一个），首尾空白去掉；返回这条短评。从群里收录的带 `source` 和 `created_at`（api.md 2.5 节） | [Boost](#boost) | 没被禁言的成员 / `act` |
| DELETE | `/posts/{id}/boost` | 删除自己在这一层的短评 |  | 成员 / `act` |
| GET | `/posts/{id}/boosts` | 这一层的全部短评，先留的在前<br>楼层列表里每层只带前 6 条 | [Boost](#boost) | 访客 |
| DELETE | `/boosts/{id}` | 删除任意短评<br>可附 `{ reason }`，和短评原文一起记进操作日志 |  | 版主 / `moderate` |
| POST | `/posts/{id}/report` | 举报楼层<br>`{ reason }`（最多 200 个字）；每人对每层一次，再举报返回 `409 already_reported`；产生 `report.created` 事件。L4 举报等级比自己低的人的回复时，这一层先隐藏，驳回举报时恢复 |  | 没被禁言的成员 / `act` |
| POST | `/boosts/{id}/report` | 举报短评<br>`{ reason }`，每人对每条一次；短评被删时举报一并删掉 |  | 没被禁言的成员 / `act` |
| PUT | `/posts/{id}/archive-flag` | 反馈这一层收录有误<br>总体设计 §6.5，已反馈过的不变。不是从群聊收录的楼层返回 `400` |  | 没被禁言的成员 / `act` |
| DELETE | `/posts/{id}/archive-flag` | 撤回自己的收录有误反馈 |  | 没被禁言的成员 / `act` |

## 搜索

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/search` | 搜索帖子和回复<br>`q`（最多 100 个字；学校写全称或简称都一样），筛选 `board`、`tag`（可以重复带几个，要同时有）、`view`（只搜自己读过、发过或收藏的）、`author`（楼主）、`kind`（`discussion`、`question`）、`solved`（`true` 已解决，`false` 还在等回答的问答帖）、`since`（`week`、`month`、`year` 内发的，或者 Unix 秒）、`until`（Unix 秒，这一刻以前发的）、`title_only=true`（只搜标题）；排序 `sort`：`relevance`（默认，相关度，旧的逐渐靠后）、`created`（最新发布）、`last_post`（最新回复）、`hot`（最热：回复数 × 2 + 赞数 + 浏览数 / 20）；`cursor`。每个帖子一条，带最相关的那一层（`post`：`id`、`floor`）和命中处前后的纯文本 `snippet`，每页 20 个。只有一个汉字时只搜标题。一个也没找到时，`near` 里是相近的几个。网页上搜的第一页记进数据页的搜索词（总体设计 §10.1） | [Thread](#thread) | 成员 / `read` |
| GET | `/search/similar` | 相似问题<br>`text` 是一段提问原文（最多 2000 个字）；返回最相似的 5 个帖子和 0 到 1 之间的得分 `score`，提到学校时，带这所学校标签的靠前 | [Thread](#thread) | 成员 / `read` |

## 上传

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| POST | `/uploads` | 上传图片<br>multipart 的 `file` 字段（JPEG、PNG、WebP、GIF、AVIF，最大 20MB）。返回的 `url` 是大图的地址，写进正文用它，同一张图再传返回同一个。不是能识别的图片返回 `400 invalid_image`；每人 10 分钟最多 30 张 | [Upload](#upload) | 没被禁言的成员 / `act` |
| POST | `/uploads/fetch` | 转存 QQ 的图片<br>`{ url }`。论坛下载并转存，只接受 QQ 的图片域名（`multimedia.nt.qq.com.cn`、`gchat.qpic.cn`、`gxh.vip.qq.com`），不跟随跳转；连不上 QQ 或者下载失败返回 `502 fetch_failed` | [Upload](#upload) | 没被禁言的成员 / `act` |

## 通知

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| POST | `/sites/news` | 自家网站有了这些人的新消息<br>总体设计 §6.8。`{ user_ids }` 是鼠洞的用户 ID，用应用的 `client_id` 和密钥做 HTTP Basic 认证。装了鼠兜的人，手机会收到是哪个网站，再自己去那边取 |  | 自家应用 |
| POST | `/mail/unsubscribe` | 按邮件里的退订链接关掉一类邮件<br>`{ user_id, kind, sig }`，取自链接的 `u`、`k`、`s`，`kind` 是通知类型或 `weekly`（每周来信），见总体设计 §8.6。和在设置里关一样，记进操作日志。成功返回 204，签名不对返回 `400 unsubscribe_invalid` |  | 访客 |
| GET | `/notifications` | 通知，最新的在前<br>每页 30 条，合并的通知有新动静时排到前面。`unread_only`、`cursor` | [Notification](#notification) | 成员 / `act` |
| GET | `/notifications/unread-count` | 未读通知数<br>`{ count }` |  | 成员 / `act` |
| POST | `/notifications/read` | 把通知标为已读<br>`{ ids }`（最多 100 条）或 `{ all: true }` |  | 成员 / `act` |
| POST | `/notifications/shown` | 手机上已经弹出了通知<br>总体设计 §6.8，鼠兜用。`{ shown: [{ id, count }] }`，最多 100 条，照 `GET /notifications` 给的写；这几条还在等手机的提醒邮件不再发。合并的通知弹出以后又有新动静的，`count` 变了，那封照发 |  | 成员，只能在网页上 |
| GET | `/stream` | 自己的未读通知数（SSE）<br>连上时和每次变化时推一条 `unread` 事件，`data` 是未读数；每 20 秒一条心跳注释。`app=true` 是鼠兜在后台连的（总体设计 §6.8）：另有 `site` 事件，`data` 是有新消息的自家网站的主机名，心跳改成 4 分半一条 |  | 已登录，只能在网页上 |
| POST | `/mail/clicks` | 从邮件点进论坛<br>`{ mail }`，取自链接的 `m`（`邮件 ID.签名`，总体设计 §8.6）。记下这封邮件第一次点击，还没记过打开的一起记上；签名不对也返回 204，什么都不做 |  | 访客 |

## 赞助

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/sponsor` | 赞助页<br>`payee`（收款人，同楼层里的用户；没设时为 `null`，不能登记）、`codes`（收款码的内容 `{ wechat, alipay }`，没设的为 `null`；只给成员，访客为 `null`）、`year`（今年确认过的赞助 `{ amount, count }`，按北京时间） | [UserBrief](#userbrief) | 访客 |
| GET | `/sponsorships` | 感谢墙<br>确认过的赞助，最近登记的在前，每页 50 条，`cursor` | [Thanks](#thanks) | 成员 / `read` |
| POST | `/sponsorships` | 登记赞助<br>`{ method, amount, message, anonymous, show_amount }`，`show_amount` 是感谢墙上是否显示金额，`amount` 为 100–100000，`message` 最多 50 个字，可以为 `null`。记为待确认，收款人收到通知；返回这条记录。没设收款人或这种方式的码返回 `403 sponsor_closed`，已有待确认的返回 `409 sponsorship_pending` | [Sponsorship](#sponsorship) | 成员，只能在网页上 |
| GET | `/me/sponsorships` | 自己的赞助记录，最新的在前，最多 50 条<br>每条 `{ id, amount, method, status, message, anonymous, show_amount, paid_at, reason }`，`status` 为 `pending`、`confirmed`、`rejected` | [Sponsorship](#sponsorship) | 已登录 / `read` |
| PATCH | `/sponsorships/{id}` | 修改自己的赞助记录<br>`{ anonymous?, show_amount?, message? }`，至少带一个；`message` 只能为 `null`，删除留言 |  | 本人，只能在网页上 |
| DELETE | `/sponsorships/{id}` | 撤回自己待确认的赞助记录<br>已经确认或标为没收到的返回 `409 sponsorship_reviewed` |  | 本人，只能在网页上 |
| GET | `/admin/sponsorships` | 赞助记录<br>总体设计 §8.21，每页 30 条。`status`（默认 `pending`；`confirmed`、`rejected`）、`cursor`；待确认的先登记的在前，其余最近登记的在前 | [ReviewedSponsorship](#reviewedsponsorship) | 站长、收款人，只能在网页上 |
| POST | `/admin/sponsorships` | 补录赞助<br>`{ user, method, amount, paid_at, message }`，`paid_at` 不能晚于现在；直接是已确认，匿名、不显示金额；本人收到通知。返回这条记录 | [Sponsorship](#sponsorship) | 站长、收款人，只能在网页上 |
| GET | `/admin/sponsorships/count` | 待确认的赞助有几条<br>`{ count }`，后台的菜单上显示 |  | 站长、收款人，只能在网页上 |
| PATCH | `/admin/sponsorships/{id}` | 确认或修改赞助记录，只改带了的字段<br>`status`（`confirmed` 确认，`rejected` 没收到或撤销确认，可附 `reason`，最多 200 个字）、`amount`、`anonymous`（感谢墙上是否匿名）、`show_amount`（感谢墙上是否显示金额）、`message`（新的留言，最多 50 个字；为 `null` 或空时删除留言）。状态变了时本人收到通知 |  | 站长、收款人，只能在网页上 |
| DELETE | `/admin/sponsorships/{id}` | 删掉记错的赞助记录 |  | 站长、收款人，只能在网页上 |

## 管理后台

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| GET | `/admin/tokens` | bot token 列表，包括已吊销的<br>不含 token 本身 | [BotToken](#bottoken) | 站长，只能在网页上 |
| POST | `/admin/tokens` | 创建 bot token<br>`{ name, bot_qq, scopes }`，返回 `{ id, token }`，token 只出现这一次 |  | 站长，只能在网页上 |
| DELETE | `/admin/tokens/{id}` | 吊销 bot token |  | 站长，只能在网页上 |
| GET | `/admin/apps` | 站长登记的自家应用，最新的在前<br>见 api.md 8.3 节。Agent 注册的应用不在这里，成员在设置里管自己授权过的 | [App](#app) | 站长，只能在网页上 |
| POST | `/admin/apps` | 登记自家应用<br>`{ name, redirect_uris, scopes }`，`redirect_uris` 1–5 个，都是 https，本地开发可以是本机的 http 地址；返回 `{ id, client_id, client_secret }`，密钥只出现这一次 |  | 站长，只能在网页上 |
| PATCH | `/admin/apps/{id}` | 修改自家应用，只改带了的字段<br>`name`、`redirect_uris`、`scopes`、`disabled`。停用后它的令牌都失效，也不能再授权；再启用时大家重新登录 |  | 站长，只能在网页上 |
| POST | `/admin/apps/{id}/secret` | 给自家应用换一个密钥<br>旧的立即失效；返回 `{ client_secret }` |  | 站长，只能在网页上 |
| GET | `/admin/members` | 成员列表<br>每页 50 个。`q`（名字或 QQ 昵称包含它；是数字时也按 QQ 号开头）、`status`（`member`、`frozen`）、`activated`（`true`、`false`）、`role`、`level`、`restricted`（只看禁言或封禁中的）、`email`（邮件提醒的总开关）、`seen_within`（N 天内访问过）、`unseen_for`（N 天以上没访问，含从没访问的）、`sort`（`created_at`，默认；`activated_at`、`last_seen_at`、`level`、`thread_count`、`post_count`、`like_received`、`people_reached`、`days_visited`）、`order`（`desc`，默认；`asc`；没有值的总排在最后）、`page`（从 1 起）；返回 `items`、`total`、`pages`，每人带 `level`、`level_locked`、`notify_email`、`created_at`、`activated_at`、`last_seen_at` 和能排序的几项计数 |  | 版主 / `moderate` |
| POST | `/admin/badges` | 新建活动徽章<br>`{ name, description, tier, frame }`，名字最多 12 个字，说明最多 60 个字；`frame` 是配的活动框的 key，可以为 `null`（总体设计 §8.16）；重名返回 `409 badge_exists` |  | 管理员 / `admin` |
| PATCH | `/admin/badges/{id}` | 改活动徽章的名字、说明和活动框<br>自动授予的徽章不能改（`403`） |  | 管理员 / `admin` |
| POST | `/admin/badges/{id}/grants` | 手动授予活动徽章<br>`{ user, reason }`，理由必填；已经有了返回 `409 badge_granted`。本人收到通知；记操作日志 |  | 管理员 / `admin` |
| DELETE | `/admin/badges/{id}/grants/{user}` | 撤销手动授予的徽章<br>可附 `{ reason }`。TA 没有这枚返回 `404 badge_not_granted`；当头衔的一并去掉；记操作日志 |  | 管理员 / `admin` |
| GET | `/admin/groups` | 已关联的群和同步状态<br>最近一次增量、全量、群资料的时间，被拦下的全量 | [Group](#group) | 管理员 / `admin` |
| POST | `/admin/groups` | 关联 QQ 群<br>`{ group_id }`；第一个关联的群自动成为主群；已关联返回 `409 group_exists` |  | 站长，只能在网页上 |
| PATCH | `/admin/groups/{group_id}` | 启用、停用 QQ 群，或设为主群<br>`{ enabled?, is_primary?: true }`；相关成员的成员资格和显示名随即重算 |  | 站长，只能在网页上 |
| GET | `/admin/content` | 待审核或已隐藏的内容，最新的在前<br>每页 30 条。`status`（`pending`，默认；`hidden`）、`cursor`（上一页最后一条的 ID）；帖子以主楼出现，每条带楼层号、帖子、版块、作者和摘要 | [UserBrief](#userbrief)、[Anonymous](#anonymous) | 版主 / `moderate` |
| GET | `/admin/suggestions` | 待处理的修改建议，最新的在前<br>每页 30 条，`cursor` 是上一页最后一条的 ID。帖子删了的不列 | [Suggestion](#suggestion) | 版主 / `moderate` |
| GET | `/admin/reports` | 举报，最新的在前<br>每页 30 条。`status`（默认 `open`）、`cursor`（上一页最后一条的 ID）；每条带举报人、理由、被举报的楼层（帖子、楼层号、作者、摘要、是否已删除）或短评、处理人 | [Report](#report) | 版主 / `moderate` |
| PATCH | `/admin/reports/{id}` | 处理举报<br>`{ status }`，可选 `resolved`（已处理，内容另外删除或隐藏）、`dismissed`（驳回）；记操作日志 |  | 版主 / `moderate` |
| GET | `/admin/archive-flags` | 被反馈收录有误、还公开着的楼层<br>反馈的人多的在前，再按最近反馈的时间，最多 100 层 | [ArchiveFlag](#archiveflag) | 版主 / `moderate` |
| GET | `/admin/archive-flags/count` | 被反馈收录有误、还公开着的楼层有几层<br>`{ count }`，后台的菜单上显示 |  | 版主 / `moderate` |
| DELETE | `/admin/archive-flags/{id}` | 处理完一层的反馈<br>`id` 是楼层的 ID。清掉它收到的全部反馈，楼层要隐藏的另外用 `PATCH`；没有反馈返回 `404 archive_flags_not_found`；记操作日志 |  | 版主 / `moderate` |
| GET | `/admin/risk/count` | 没看过的风控记录有几条 |  | 管理员，只能在网页上 |
| GET | `/admin/risk/rules` | 风控的规则和现在的界线<br>总体设计 §10.2。站长用 `PATCH /admin/settings` 的 `risk` 修改 |  | 管理员，只能在网页上 |
| GET | `/admin/risk/cases` | 风控记录，最近的在前<br>每页 30 条，`cursor` 是上一页最后一条的 ID | [UserBrief](#userbrief) | 管理员，只能在网页上 |
| POST | `/admin/risk/cases` | 手动封禁一个异常的成员，记成风控记录<br>已经被封禁的只补一条记录，不重复封禁；已经因风控被封禁的返回 `409 already_banned`。返回记录的 ID |  | 管理员，只能在网页上 |
| GET | `/admin/risk/cases/{id}` | 一条风控记录和它的依据<br>超过的规则、按访问日志算出的行为特征、登录和用过的设备、同样地址上的其他账号，以及处理经过。打开后不再算进「没看过的」 | [UserBrief](#userbrief) | 管理员，只能在网页上 |
| GET | `/admin/risk/cases/{id}/requests` | 这条记录的每一次请求，最近的在前<br>每页 100 条，`threads=true` 只列打开帖子的 |  | 管理员，只能在网页上 |
| GET | `/admin/risk/cases/{id}/requests.csv` | 导出这条记录的全部请求 |  | 管理员，只能在网页上 |
| POST | `/admin/risk/cases/{id}/notes` | 记一笔申诉或处理经过 |  | 管理员，只能在网页上 |
| POST | `/admin/risk/cases/{id}/clear` | 解封，或把观察中的确认为正常<br>之前的阅读从此不再计入规则。`trusted` 为 `true` 时以后只记录，不再自动封禁这个人。处理过的返回 `409 case_cleared` |  | 管理员，只能在网页上 |
| GET | `/admin/overview` | 后台概览<br>`members`（`total`、`activated`、`frozen`，不算 bot 和站长）、`content`（`threads_today`、`posts_today`：今天公开的帖子和回复，按北京时间；`pending`：待审核；`reports`：待处理的举报；`suggestions`：待处理的修改建议；`archive_flags`：被反馈收录有误、还公开着的楼层）、`events`（`streams`：现在连着的事件流；`polled_at`：最近一次按游标拉取的时间，进程重启后为 `null`）、`storage`（`database`、`uploads`：数据库和上传图片占用的字节数）；群的同步状态见 `/admin/groups` |  | 管理员 / `admin` |
| GET | `/admin/settings` | 站点设置<br>按分组返回。`site`（`banner` 公告横幅，`guest_titles` 访客能否看到仅成员版块的帖子标题，`summaries` 是否显示和生成 AI 总结，`proxy_optional`、`usage_optional` 成员能不能自己关掉群聊收录和鼠兜的使用数据）、`login`（三种登录方式的开关和口令提示）、`smtp`（`accounts`：发信邮箱，按使用的顺序，每个是 `host`、`port`、`secure`、`user`，密码只返回 `password_set`）、`bot`（`require_operator`）、`notify`（`email`：每类通知的邮件规则，`on` 默认发送、`off` 默认不发、`never` 不发送，成员也不能打开；`unactivated`：未激活的成员也发通知邮件和每周来信，默认 `false`）、`weekly`（每周来信：`enabled`，`min_reads`、`min_likes` 被读和获赞的门槛，`top_likes` 写进信里的楼层至少几个赞）、`sponsor`（赞助：`payee` 收款人，同用户简要信息，另带 `qq`，没设为 `null`；`wechat`、`alipay` 收款码的内容，没设为空字符串）、`risk`（风控：`enabled`、`ban` 是否自动封禁、`notice` 被封禁的人看到的话、`limits` 和默认不同的界线） | [Settings](#settings) | 站长，只能在网页上 |
| PATCH | `/admin/settings` | 修改站点设置，立即生效<br>只改带了的分组和字段。`smtp.accounts` 整组替换，最多 10 个；某个邮箱不带 `password` 就沿用这个账号原来的密码；`notify.email` 只改带了的类型；`sponsor.payee` 写用户（ID 或 `qq:号码`）或 `null`，只能是管理员，`wechat` 要以 `wxp://` 开头、`alipay` 要以 `https://qr.alipay.com/` 开头，都最多 200 个字，不对返回 `400`。改了的字段连同改前改后的值记进操作日志，密码只记哪个邮箱的改了 |  | 站长，只能在网页上 |
| POST | `/admin/settings/test-email` | 用发信邮箱发测试邮件<br>`{ qq }`。每个发信邮箱各发一封测试邮件，返回 `results`，每项是 `user` 和失败的原因 `error`（成功为 `null`）；发出去的邮箱不再歇着；还没配置发信邮箱返回 `503 email_not_configured` |  | 站长，只能在网页上 |
| GET | `/admin/stats` | 数据页<br>总体设计 §10.1，按北京时间，不算 bot 和站长。`range` 为 `7`、`30`（默认）、`90` 或 `365`，最近几天，含今天。`days` 是逐天的数组，每天 `{ day, active: { site, qq, total }, members, activated, new_activated, joined, left, read_seconds, posts_read, guests, guest_views, member_views, bytes, content, logins, coins }`：`active` 是论坛、群里、合起来的日活；`members`、`activated` 是那天的群成员数和其中已激活的，开始记录以前为 `null`；`joined`、`left` 是进群、退群的人次，按群算；`guests` 是访客人数，`guest_views`、`member_views` 是访客和成员的浏览量，`bytes` 是发出的字节数 `{ page, api, image, asset }`，这四项开始记录以前为 `null`；`content` 是公开的新帖、回复和表情回应 `{ threads, replies, reactions }`，各分网页、bot 代发、群里收录和成员的 Agent `{ web, bot, qq, agent }`，收录的按在群里发出的时间算；`logins` 是口令、链接、QQ 邮箱验证码三种方式各登录了几次 `{ code, link, email }`，同一个人登录几次算几次；`coins` 是按记账的那天算的鼠币，`earned` 是发放的 `{ check_in, liked, accepted, bounty }`，`spent` 是消耗的 `{ question, look }`，都是正数。`totals` 有 `now`（这一段）和 `before`（之前同样长的一段），各是 `{ dau, wau, mau, new_activated, read_seconds, posts_read, guests, guest_views, member_views, bytes, content, questions, logins, coins }`：`dau` 是过完了的天的平均日活，`wau`、`mau` 是截至最后一天的 7 天、30 天里来过的人，三项都分 `site`、`qq`、`total`；访问和字节数是过完了的天里有记录的那些天的平均数，一天都没有时为 `null`；`content`、`logins`、`coins` 是整段的合计；`questions` 是这一段在论坛上发的问答帖（不算群里收录的）`{ asked, solved, answered, wait }`：`solved` 是其中已解决的，`answered` 是有别人回复的，`wait` 是提问后第一条别人回复的等待时间的中位数（秒），没人回复过时为 `null`。`retention` 是最近 12 周激活的人，最新的在前，每周 `{ week, size, back }`：`week` 是那周的周一，`back` 是其中第 1、2、4、8 周来过论坛的人数，那一周还没过完时为 `null`。这一段里访客的 `referrers`（`{ host, visits }`，来源网站的域名）、`landings`（`{ path, title, visits }`，最先打开的页面，帖子页带标题）各前 10，`devices` 是访客和成员用的浏览器和系统 `{ guests, members }`，各前 10，每项 `{ device, visits }`；`visits` 是人次，每人每天算一次。`mail` 是这一段的邮件，按类，发得多的在前，每类 `{ kind, sent, dropped, opened, clicked }`：`kind` 是通知类型、`weekly`、`login`（验证码）或 `test`，`dropped` 是发不出去丢掉的，`opened`、`clicked` 是其中打开过、点击过的，验证码和测试邮件不记，为 `null`。`searches` 是这一段网页上搜得最多的词 `most` 和没有结果的词 `unfound`，各前 20，每项 `{ term, searches }`：`term` 转成了小写，`searches` 是人次（`unfound` 里是没有结果的人次），每人每天搜同一个词算一次。`top` 是这一段公开的新回复和表情回应合起来最多的帖子 `threads`（`{ id, title, replies, reactions }`）、版块 `boards`（`{ slug, name, replies, reactions }`）和标签 `tags`（`{ name, replies, reactions }`），各前 10 |  | 管理员 / `admin` |
| GET | `/admin/stats/users` | 数据页的活跃用户<br>总体设计 §10.1，按北京时间，不算 bot 和站长。`range` 同 `/admin/stats`；`sort` 为 `posts`（默认，帖子和回复合起来）、`days`、`accepted`、`likes`、`votes` 或 `boosts`，这一项为 0 的不列；`staff` 为 `false` 时不含版主和管理员。返回 `{ items }`，最多 30 项，从多到少，每项 `{ user, days, threads, replies, accepted, likes, votes, boosts }`：`days` 是来过论坛的天数；`threads`、`replies` 是在网页上以本人名义发的公开帖子和回复；`accepted` 是其中的回复被他人采纳的次数；`likes` 是这些楼层在网页上收到的表情回应；`votes` 是投过票的投票帖；`boosts` 是在网页上以本人名义写的短评 | [UserBrief](#userbrief) | 管理员 / `admin` |
| GET | `/admin/stats/app` | 数据页的鼠兜<br>总体设计 §10.1，按北京时间。`days` 是逐天的，先是前一段同样长的时间，再是这一段；`phones` 是成员用过的每台手机，最近用过的在前；其余是手机发来的使用数据合起来的 | [UserBrief](#userbrief) | 管理员，只能在网页上 |
| GET | `/admin/audit-logs` | 操作日志，最新的在前<br>每页 50 条。`actor`（用户 ID 或 `qq:号码`）、`ip`、`action`、`target_type`、`target_id`、`cursor`；每条带以谁的身份、经由哪个 token、谁让 bot 做的、`data`、IP、`user_agent` 和从它看出的 `device` | [UserBrief](#userbrief) | 站长，只能在网页上 |

## bot 专用

| 方法 | 路径 | 说明 | 对象 | 权限 |
| --- | --- | --- | --- | --- |
| POST | `/bot/auth/code/confirm` | 以 X-Act-As 的身份确认登录口令<br>`{ code }`。登录发起口令的浏览器，返回它的设备摘要 `{ device }`，例如 `Chrome · macOS`；口令无效、用过或过期返回 `404 login_code_invalid`；同一个人 10 分钟内最多确认 10 次 |  | bot / `auth` |
| POST | `/bot/auth/links` | 给 X-Act-As 的成员签发一次性登录链接<br>返回 `{ url, expires_at }`，10 分钟有效；同一个人每小时最多 10 次 |  | bot / `auth` |
| PUT | `/bot/users/{user}/bio` | 推送 QQ 的个性签名<br>`{ bio }`，超过 60 个字的截掉；本人没写过自己的签名时显示它。插件在收到 `member.activated` 时查询后推送 |  | bot / `sync` |
| GET | `/bot/groups` | 已关联且启用的群<br>附各自最近一次同步的时间 | [Group](#group) | bot / `sync` |
| PUT | `/bot/groups/{group_id}/info` | 推送群资料<br>见 api.md 4.4 节 |  | bot / `sync` |
| PUT | `/bot/groups/{group_id}/members` | 全量同步成员<br>见 api.md 第 4 节 | [SyncCounts](#synccounts) | bot / `sync` |
| PATCH | `/bot/groups/{group_id}/members` | 增量同步成员<br>见 api.md 第 4 节 | [SyncCounts](#synccounts) | bot / `sync` |
| GET | `/bot/polls` | 新的投票帖，给插件每天在群里汇总<br>总体设计 §8.6。`since`、`until`（Unix 秒，算 `[since, until)` 里发的，`until` 默认现在）。返回 `{ items }`，先发的在前，每项 `{ thread: { id, title }, voters, url }`，`voters` 是到现在投了票的人数。包括保研定位帖；帖子要公开、没锁定、还能投，所在版块的阅读门槛是访客或成员 |  | bot / `read` |
| GET | `/bot/bounties` | 开始悬赏的问题，给插件每天在群里发<br>总体设计 §8.19。`since`、`until`（Unix 秒，算 `[since, until)` 里开始的，`until` 默认现在）。返回 `{ items, reward }`：`items` 是到现在还没有别人回复的，先开始的在前，每项 `{ thread: { id, title, kind }, board: { slug, name }, url, until }`，`until` 是悬赏的截止时间；`reward` 是奖励的鼠币，`{ reply, answer }` |  | bot / `read` |
| GET | `/bot/summaries/due` | 该写 AI 总结的帖子，最近有动静的在前<br>总体设计 §8.18。`limit`（1–50，默认 10）。返回 `{ items: [{ thread_id, replies }] }`；后台关着 AI 总结时为空 |  | bot / `read` |
| GET | `/bot/summaries/{thread}/source` | 写 AI 总结用的内容<br>`thread`（`id`、`kind`、`title`、`board`（版块名）、`tags`、`positioning`：是不是保研定位帖）、`replies`（现在的回复数，推送时带回来）、`posts`：公开、没删的楼层，按楼层号排，每层 `{ floor, op, accepted, likes, text }`，`op` 是不是楼主写的，`text` 是正文的纯文字，图片写成"[图片]"，最多 1000 个字。不带名字，也不带投票的结果。帖子不该写总结时返回 `404` |  | bot / `read` |
| PUT | `/bot/summaries/{thread}` | 推送写好的 AI 总结<br>`{ lead, points, replies }`，`lead` 最多 80 个字，`points` 1–5 条，每条 `{ text, floors }`，`text` 最多 80 个字，`floors` 1–5 个这个帖子里有的楼层号；`replies` 是取内容时的回复数。覆盖原来的；取内容之后有新回复，或者有楼层被删除、隐藏，返回 `409 summary_outdated`，重新取内容再写；这个帖子的总结被版主关闭了返回 `409 summary_disabled`，后台关着 AI 总结返回 `403` |  | bot / `moderate` |
| GET | `/bot/messages/{chat_type}/{chat_id}/{message_id}` | 某条 QQ 消息收录在哪一层<br>`{ thread_id, post_id }`；没有收录时返回 `404 message_not_linked` | [MessageLink](#messagelink) | bot / `read` |
| GET | `/bot/answers` | 收录的提问在论坛上有了哪些新回答，给插件提醒提问的人<br>总体设计 §8.6。`since`、`until`（Unix 秒，算 `[since, until)` 里发的回复，`until` 默认现在）。返回 `{ items }`，一个帖子一项：`thread`（`id`、`title`、`created_at`：发帖时间，收录的提问就是在群里问的时间）、`asker`（楼主，`{ id, display_name, qq }`）、`source`（主楼整理自的第一条群消息：`chat_id`、`message_id`）、`count`（新回答几条）、`url`（第一条新回答）。帖子要是问答帖，楼主没有匿名，主楼整理自群消息，帖子公开，所在版块的阅读门槛是访客或成员；回答要是公开的、在论坛上写的（`via` 不是 `qq`），不是楼主自己写的，匿名的也算。楼主已经冻结，或者在论坛上读过了每一条新回答的，不返回 | [NewAnswers](#newanswers) | bot / `read` |
| GET | `/bot/stats/weekly` | 一周的统计，给插件排周榜图片<br>总体设计 §8.15。`until`（Unix 秒，统计 `[until - 7 天, until)`，默认现在）。返回 `since`、`until`（统计的起止，Unix 秒），`overview`（`threads`、`posts`（含收录的）、`archived`（收录了几层）、`active`（发过内容的人数）、`activated`（第一次登录的人数）、`badges`（发出的徽章数））；`threads`：`most_liked`、`most_replied`、`most_read`，各前 5，每项 `{ thread: { id, title, url }, board, author, count }`；`people`：`most_liked`、`most_accepted`、`most_replies`，各前 5，每项 `{ user, count }`；`gold_badges`：`[{ user, badge }]`。用户对象是 `{ id, display_name, qq, avatar_url }`，匿名的楼主是匿名用户对象。只算阅读门槛为访客或成员的版块，人的榜单不算匿名的内容，bot 和站长不上榜 | [WeeklyStats](#weeklystats) | bot / `read` |
| GET | `/bot/events` | 事件流（SSE）<br>见 api.md 第 5 节 |  | bot / `events` |
| GET | `/bot/events/batch` | 按游标拉取事件<br>`after`、`limit`（1–500，默认 100）、`types`，返回 `{ items: [{ id, type, data, created_at }], next_after }`，`next_after` 是下次的 `after` |  | bot / `events` |

## 对象

### Error

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `error` | `{ code, message }` |  |

### Session

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `user_agent` | `string` |  |
| `device` | `string` |  |
| `ip` | `string \| null` |  |
| `created_at` | `number` |  |
| `last_seen_at` | `number` |  |
| `current` | `boolean` |  |
| `agent` | `boolean` | 由 AI 助手或脚本使用，按 Agent 限额 |

### BotToken

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `name` | `string` |  |
| `scopes` | `string[]` |  |
| `bot` | `{ id, qq, display_name }` |  |
| `created_at` | `number` |  |
| `last_used_at` | `number \| null` |  |
| `revoked_at` | `number \| null` |  |

### MemberToken

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `name` | `string` | 个人令牌是自己起的名字，应用的是应用名 |
| `scopes` | `string[]` |  |
| `app` | `{ name, first_party } \| null` | 授权的应用，first_party 是不是自家应用；个人令牌为 null |
| `created_at` | `number` |  |
| `last_used_at` | `number \| null` |  |

### App

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `client_id` | `string` |  |
| `name` | `string` |  |
| `redirect_uris` | `string[]` |  |
| `scopes` | `string[]` | 能要的范围 |
| `tokens` | `number` | 有效的令牌数，每人一个 |
| `last_used_at` | `number \| null` |  |
| `disabled` | `boolean` |  |

### UserBrief

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `display_name` | `string` |  |
| `avatar_url` | `string \| null` | QQ 头像的副本；还没拉到时为 null |
| `role` | `"user" \| "moderator" \| "admin" \| "owner" \| "bot"` |  |
| `level` | `number` | 论坛等级 0–5 |
| `title` | `string` | 头衔：选了徽章当头衔时是徽章名，否则是 QQ 的专属头衔；没有为空字符串 |
| `title_tier` | `"bronze" \| "silver" \| "gold" \| null` | 当头衔的徽章的档，gold 或 silver；QQ 的专属头衔为 null |
| `user_status` | `{ emoji, text } \| null` | 状态：一个表情加一句话；没有或过期了为 null |
| `frame` | `{ key, moving } \| null` | 头像框；moving 是动不动：兑换了动态版的、徽章解锁的会动。没有为 null |

### User

[UserBrief](#userbrief) 的字段，加上：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `bio` | `string` |  |
| `theme` | `string \| null` | 主题色；null 是默认的海青 |
| `background` | `{ preset, moving } \| { card_url, profile_url } \| null` | 背景：预设的 { preset, moving }，moving 是兑换了动态版；或上传的两张图。没有为 null |
| `background_opacity` | `number` | 背景浓淡，20–100 的百分数 |
| `card` | `string \| null` | 群名片，取自主群，不在主群时取最早加入的群，都不在为 null |
| `joined_at` | `number \| null` | 加入这个群的时间 |
| `last_sent_at` | `number \| null` | 最近一次在这个群发言，精确到小时 |
| `qq` | `number \| null` | 站长账号为 null |
| `restriction?` | `{ type, until } \| null` | 禁言（mute）或封禁（ban）和到期时间；只给本人和版主 |
| `followed` | `boolean` | 自己是否关注了 TA |
| `endorsed` | `boolean` | 自己是否认可了 TA |
| `member_status` | `"member" \| "frozen"` |  |
| `activated` | `boolean` |  |
| `relations_public` | `boolean` | TA 是否公开赞和关系 |
| `badges` | `{ id, name, tier }[]` | TA 选的展示徽章，按选的顺序；没选过的最多 3 枚，金的在前，同档的最近得到的在前 |
| `stats` | `{ threads, posts, likes, days_visited, read_seconds, threads_read, posts_read, followers, following, endorsements, solved, badges, people_reached, reads, reads_week }` |  |
| `stats.threads` | `number` |  |
| `stats.posts` | `number` |  |
| `stats.likes` | `number` | 获赞数 |
| `stats.days_visited` | `number` |  |
| `stats.read_seconds` | `number` |  |
| `stats.threads_read` | `number` |  |
| `stats.posts_read` | `number` |  |
| `stats.followers` | `number` |  |
| `stats.following` | `number` |  |
| `stats.endorsements` | `number` |  |
| `stats.solved` | `number` | 在别人的问答帖里被采纳的回答数 |
| `stats.badges` | `number` | 得到的徽章有几种 |
| `stats.people_reached` | `number` | 帮到的人：读过 TA 至少一层的人数 |
| `stats.reads` | `number` | 被读次数：别人第一次读到 TA 的一层算一次 |
| `stats.reads_week?` | `number` | 最近 7 天的被读次数，只给本人 |

### Me

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `display_name` | `string` |  |
| `avatar_url` | `string \| null` |  |
| `role` | `"user" \| "moderator" \| "admin" \| "owner" \| "bot"` |  |
| `level` | `number` |  |
| `qq` | `number \| null` | 站长账号没有 QQ 号，为 null |
| `member_status` | `"member" \| "frozen"` |  |
| `restriction` | `{ type, until } \| null` | 禁言（mute）或封禁（ban）和到期时间，没有为 null |
| `by` | `"person" \| "app" \| "agent" \| "unsaid"` | 谁在用：person 本人；agent 是 Agent，用令牌或在 AI 助手的浏览器里；unsaid 还没确认，`PUT /me/reader` 之前看不了内容（总体设计 §10.2） |
| `activated` | `boolean` |  |
| `coins` | `number` | 鼠币余额 |
| `counts` | `{ posted, bookmarked, read, badges }` | 侧栏用：发过或回复过、收藏、读过的帖子数，只算看得到的；得到的徽章有几种 |

### MySettings

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `custom_name` | `string \| null` | 自己起的名字；null 是跟着 QQ |
| `custom_bio` | `string \| null` | 自己写的个性签名；null 是跟着 QQ |
| `qq_bio` | `string` | QQ 的个性签名，由 bot 推送 |
| `avatar_custom` | `boolean` | 头像是自己上传的；false 是跟着 QQ |
| `allow_proxy` | `boolean` | 是否允许 bot 代自己发帖、回复等 |
| `proxy_optional` | `boolean` | 能不能自己关掉 `allow_proxy`；`false` 时不显示这一项 |
| `usage_optional` | `boolean` | 能不能在鼠兜里关掉使用数据；`false` 时不显示这一项 |
| `hide_from_guests` | `boolean` | 我的内容不给访客看 |
| `relations_public` | `boolean` | 公开我的赞和关系：赞过、概要里的名单、关注和认可的名单 |
| `title_badge_id` | `number \| null` | 当头衔的徽章；null 是 QQ 的专属头衔 |
| `title_badges` | `{ id, name, tier }[]` | 能当头衔的徽章：自己得到的金徽章和银徽章 |
| `shown_badge_ids` | `number[] \| null` | 资料卡上展示的徽章，按顺序；null 是没选过，按默认规则 |
| `badges` | `{ id, name, tier }[]` | 自己得到的全部徽章，选展示徽章用 |
| `theme` | `string \| null` | 主题色；null 是默认的海青 |
| `background` | `string \| null` | 背景：预设的 key，上传的为 custom，没有为 null |
| `background_urls` | `{ card_url, profile_url } \| null` | 上传的背景，没有为 null |
| `background_opacity` | `number` | 背景浓淡，20–100 的百分数 |
| `frame` | `string \| null` | 头像框；null 是不用 |
| `unlocked` | `{ backgrounds, frames, upload }` |  |
| `unlocked.backgrounds` | `string[]` | 能选的预设背景 |
| `unlocked.frames` | `string[]` | 能选的头像框 |
| `unlocked.upload` | `boolean` | 能不能上传自己的背景 |
| `owned` | `{ backgrounds, frames, avatar }` | 兑换了的动态版，key 的列表；上传背景的为 custom |
| `owned.backgrounds` | `string[]` |  |
| `owned.frames` | `string[]` |  |
| `owned.avatar` | `boolean` | 兑换了动态头像 |
| `coins` | `number` | 鼠币余额 |
| `user_status` | `{ emoji, text, until } \| null` | 状态；until 是自动清除的时间，null 是不清除 |
| `pins` | `{ id, title }[]` | 代表作，按顺序；删除、隐藏了的不在里面 |
| `showcase` | `string \| null` | 展柜的 Markdown 原文 |
| `weekly_email` | `boolean` | 收每周影响力邮件 |
| `notify_email` | `boolean` | 邮件提醒的总开关；关掉后哪类通知都不发邮件 |
| `notify_prefs` | `{ [key]: { site, email } }` | 每类通知的站内（site）和邮件（email）开关；自己没改过的跟着站长设的默认值，站长设为不发送的类型 email 是 null |

### LevelProgress

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `level` | `number` |  |
| `locked` | `boolean` | 管理员定下的等级，不再自动升降 |
| `next` | `{ level, days, items } \| null` | 要的各项条件和现在的数；L5 和锁定的等级为 null |
| `next.level` | `number` | 下一级；和 level 相同时是 L4 保级的条件 |
| `next.days` | `number \| null` | 只算最近几天的数；累计的为 null |
| `next.items` | `{ key, label, have, need }[]` |  |
| `next.items[].key` | `string` |  |
| `next.items[].label` | `string` |  |
| `next.items[].have` | `number` |  |
| `next.items[].need` | `number` | 阅读时间以秒计 |

### Badge

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `name` | `string` |  |
| `description` | `string` | 怎么得到；隐藏徽章对没得到的人是一句提示 |
| `tier` | `"bronze" \| "silver" \| "gold"` | bronze 铜、silver 银、gold 金 |
| `grouping` | `"start" \| "likes" \| "answers" \| "activity" \| "persistence" \| "social" \| "community" \| "coins" \| "fun" \| "limited"` | start 入门、likes 人气、answers 回答、activity 勤快、persistence 坚持、social 交际、community 共建、coins 鼠币、fun 趣味、limited 绝版 |
| `multiple` | `boolean` | 能不能得多次 |
| `manual` | `boolean` | 管理员手动授予的活动徽章 |
| `hidden` | `boolean` | 隐藏徽章，没得到的人看不到怎么得到 |
| `frame` | `string \| null` | 活动徽章配的活动框，得到的人能用（总体设计 §8.16） |
| `granted_count` | `number` | 有几个人得到 |
| `granted_rate` | `number` | 得到的人占成员（不含 bot 和站长）的比例，0 到 1 |
| `granted` | `number` | 自己得到了几次，没登录为 0 |
| `progress` | `{ have, need } \| null` | 同一串里还没得到的徽章：自己现在有多少、要多少；得到了的和不成串的为 null |

### UserBadge

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `name` | `string` |  |
| `description` | `string` |  |
| `tier` | `"bronze" \| "silver" \| "gold"` |  |
| `grouping` | `"start" \| "likes" \| "answers" \| "activity" \| "persistence" \| "social" \| "community" \| "coins" \| "fun" \| "limited"` |  |
| `multiple` | `boolean` |  |
| `count` | `number` | 得到几次 |
| `granted_at` | `number` | 最近一次得到的时间 |
| `posts` | `{ thread_id, title, post_id, floor, granted_at }[]` | 能得多次的徽章最近 10 次是哪几层，只含看得到的 |

### CoinEntry

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `amount` | `number` | 挣为正、花为负 |
| `reason` | `"check_in" \| "liked" \| "accepted" \| "bounty" \| "question" \| "look"` | check_in 签到、liked 获赞、accepted 回复被采纳、bounty 回答悬赏、question 发问答帖、look 兑换动态版 |
| `day` | `string` | 北京时间的日期 YYYY-MM-DD：挣的是算的那天，花的是花的那天 |
| `created_at` | `number` |  |
| `thread` | `{ id, title } \| null` | 发的问答帖，或者回答的悬赏 |
| `look` | `{ kind, key } \| null` | 兑换的动态版 |

### Thanks

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `user` | `UserBrief \| null` | 匿名的为 null |
| `days` | `number \| null` | 档位：7（¥24 起）、4（¥14 起）、2（¥7 起），不到 ¥7 的为 null |
| `amount` | `number \| null` | 金额，以分记；本人没选显示金额的为 null |
| `message` | `string \| null` |  |
| `paid_at` | `number` |  |

### Sponsorship

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `amount` | `number` | 金额，以分记 |
| `method` | `"wechat" \| "alipay"` |  |
| `status` | `"pending" \| "confirmed" \| "rejected"` | pending 待确认、confirmed 已确认、rejected 没收到 |
| `message` | `string \| null` |  |
| `anonymous` | `boolean` | 在感谢墙上匿名 |
| `show_amount` | `boolean` | 在感谢墙上显示金额 |
| `paid_at` | `number` |  |
| `reason` | `string \| null` | 标为没收到的理由 |

### ReviewedSponsorship

[Sponsorship](#sponsorship) 的字段，加上：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `user` | `UserBrief & { qq }` | 赞助的人，匿名的也给 |
| `reviewer` | `UserBrief \| null` | 最近一次确认或标为没收到的人 |
| `reviewed_at` | `number \| null` |  |
| `created_at` | `number` | 登记的时间 |

### Group

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `group_id` | `number` |  |
| `name` | `string` |  |
| `member_count` | `number \| null` |  |
| `max_member_count` | `number \| null` |  |
| `is_primary` | `boolean` |  |
| `enabled` | `boolean` |  |
| `info_synced_at` | `number \| null` |  |
| `full_synced_at` | `number \| null` |  |
| `delta_synced_at` | `number \| null` |  |
| `shrink_held_at` | `number \| null` |  |

### SyncCounts

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `joined` | `number` |  |
| `left` | `number` |  |
| `updated` | `number` |  |
| `unchanged` | `number` |  |
| `stale` | `number` |  |
| `held` | `boolean` |  |

### Board

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `slug` | `string` |  |
| `name` | `string` |  |
| `description` | `string` |  |
| `color` | `string` |  |
| `visibility` | `"public" \| "members"` | public：公开；members：仅成员 |
| `read_level` | `number` | 仅成员的版块还要几级才能看，0 不限；版主和管理员不受限 |
| `post_role` | `"user" \| "moderator"` | 谁能发帖。user：成员；moderator：版主 |
| `post_level` | `number` | 成员要几级才能发帖，0 不限 |
| `default_kind` | `"discussion" \| "question"` | 发帖时默认的类型：discussion 或 question |
| `review_mode` | `"after" \| "before"` | after：先发后审；before：先审后发，版主以外的人发的内容通过审核才公开 |
| `thread_count` | `number` |  |
| `can_read` | `boolean` | 自己的等级够不够看；列表里也有还看不了的版块 |
| `can_post` | `boolean` | 自己能不能在这里发帖、把帖子移到这里 |

### Tag

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `name` | `string` |  |
| `kind` | `"topic" \| "school" \| "major"` | topic：话题；school：院校；major：方向 |
| `short_names` | `string[]` | 院校的简称，搜索和选标签时和全称一样用；其他标签没有 |
| `thread_count` | `number` |  |

### ListedThread

[Thread](#thread) 的字段，加上：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `author?` | `UserBrief \| Anonymous \| null` | 访客只看得到标题的帖子为 null，`posters` 是空的，`line` 也为 null；登录的成员和 bot 总有 |
| `listed_at?` | `number` | 自己最后读它的时间（`view=read`）或收藏它的时间（`view=bookmarked`） |

### Anonymous

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `anonymous` | `true` |  |
| `number` | `number` | 这个人在这个帖子里的编号 |
| `display_name` | `string` | 匿名鼠 3 |

### Thread

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `board` | `{ slug, name, color }` |  |
| `kind` | `"discussion" \| "question" \| "poll" \| "lottery"` | discussion：讨论；question：问答；poll：投票；lottery：抽奖 |
| `title` | `string` |  |
| `author` | `UserBrief \| Anonymous` |  |
| `posters` | `UserBrief[]` | 作者以外最近公开回复的最多 4 个人，不含匿名回复的 |
| `tags` | `string[]` |  |
| `pinned` | `number` | 0：不置顶；1：版块内置顶；2：全站置顶 |
| `featured` | `boolean` |  |
| `locked` | `boolean` |  |
| `solved` | `boolean` | 问答帖有被采纳、公开的回答 |
| `bounty_until` | `number \| null` | 悬赏的截止时间；没有悬赏或已经结束时为 null |
| `reply_count` | `number` |  |
| `floor_count` | `number` |  |
| `view_count` | `number` |  |
| `like_count` | `number` |  |
| `last_post_at` | `number` |  |
| `created_at` | `number` |  |
| `last_read_floor?` | `number` | 自己读过的最高一楼，没打开过为 0；只在登录时有 |
| `line?` | `{ kind, text } \| { kind, text, author, floor } \| null` | 只在 `lines=true` 时有；还没人回的为 null |

### ThreadDetail

[Thread](#thread) 的字段，加上：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `url` | `string` | 帖子的地址；给 bot 的带 7 天内免登录的通行码，可以直接发到群里（总体设计 §8.10） |
| `accepted_floors` | `number[]` | 被采纳、公开的回答在第几楼，从小到大 |
| `excerpt` | `string` | 主楼正文的前 100 个字，分享卡片用 |
| `status` | `"visible" \| "pending" \| "hidden"` | visible 公开；pending 待审核、hidden 已隐藏，这两种只有作者和版主打得开 |
| `author_anonymous` | `boolean` | 楼主匿名 |
| `anonymous_replies` | `boolean` | 楼主以外的人回复时匿名 |
| `poll` | `Poll` |  |
| `lottery` | `Lottery` |  |
| `my_alias?` | `number \| null` | 自己在这个帖子里匿名时的编号；只在登录时有 |
| `my_anonymity` | `"named" \| "anonymous" \| "optional" \| null` | 自己在这里回复时：named 实名，anonymous 匿名，optional 每条回复自己选（楼主匿名、回复不匿名的帖子里，楼主以外的人）；未登录时为 null |
| `read_floors?` | `[number, number][]` | 读过的楼层区间，含两端，例如 [[1, 20], [480, 495]]；只在登录时有 |
| `bookmarked?` | `boolean` | 自己是否收藏了；只在登录时有 |
| `notify_level?` | `"watching" \| "normal" \| "muted"` | 自己的关注级别：watching 每个新楼层都通知，normal 回复我、@我时通知，muted 都不通知；只在登录时有 |
| `can` | `("edit" \| "suggest" \| "decide" \| "move" \| "lock" \| "feature" \| "review" \| "merge" \| "delete" \| "reply" \| "accept" \| "vote" \| "close_poll" \| "enter_lottery" \| "cancel_lottery")[]` | 自己能对帖子做什么，按身份、等级和帖子现在的状态算，访客为空：edit 改标题和标签，suggest 建议修改，decide 处理修改建议，move 移动版块，lock 锁定和解锁，feature 置顶和加精，review 审核和隐藏，merge 合并，delete 删除，reply 回复，accept 采纳回答，vote 投票，close_poll 结束投票，enter_lottery 参与抽奖（等级和是否开奖另看 lottery），cancel_lottery 取消抽奖。账号被禁言、冻结，或者 token 没有权限时仍会被拒绝 |
| `suggestions?` | `Suggestion[]` | 待处理的修改建议，先提的在前；只给楼主和版主 |
| `summary?` | `{ lead, points, replies, created_at } \| null` | AI 总结；打开了 AI 总结时才有，没有总结、被关闭或者访客不能看时为 null |
| `summary.lead` | `string` | 讨论的是什么，一句话 |
| `summary.points` | `{ text, floors }[]` |  |
| `summary.points[].text` | `string` |  |
| `summary.points[].floors` | `number[]` | 出处的楼层号 |
| `summary.replies` | `number` | 根据几条回复写的 |
| `summary.created_at` | `number` |  |
| `summary_disabled?` | `boolean` | 版主关闭了这个帖子的总结；打开了 AI 总结时只给版主 |

### Poll

投票帖的投票；其他类型为 null

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `multiple` | `boolean` | 多选 |
| `max_choices` | `number \| null` | 多选时最多选几项；null 不限 |
| `anonymous` | `boolean` | 匿名投票：只有票数，看不到谁投了什么 |
| `results` | `"voted" \| "always"` | voted 投过票或结束后才看得到结果，always 随时公开 |
| `rows` | `string[] \| null` | 分行投票的各行，每行各有一组选项；普通投票为 null |
| `preset` | `"positioning" \| null` | 生成它的预设：positioning 保研定位；普通投票为 null |
| `closes_at` | `number \| null` | 截止时间；null 不限 |
| `closed` | `boolean` |  |
| `voter_count` | `number` | 一共多少人投了票 |
| `options` | `{ id, row, label, votes, abstain }[]` |  |
| `options[].id` | `number` |  |
| `options[].row` | `number` | 第几行，从 0 起；普通投票都是 0 |
| `options[].label` | `string` |  |
| `options[].votes` | `number \| null` | 票数；还看不到结果时为 null |
| `options[].abstain` | `boolean` | 弃权，即保研定位的「不清楚」：算投过票，不计入这一行的结果 |
| `my_votes` | `number[] \| null` | 自己投的选项；访客为 null，没投为空数组 |

### Lottery

抽奖帖的抽奖；其他类型为 null

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `prizes` | `{ name, winners, won_by }[]` |  |
| `prizes[].name` | `string` |  |
| `prizes[].winners` | `number` | 抽几人 |
| `prizes[].won_by` | `UserBrief[] \| null` | 中奖的人，按抽中的先后；开奖前为 null |
| `entry` | `"button" \| "reply"` | button 点按钮参与，reply 回复帖子就算参与 |
| `min_level` | `number` | 参与要几级；版主和管理员不受限制 |
| `draws_at` | `number` | 开奖时间 |
| `drawn_at` | `number \| null` | 实际开奖的时间；没开奖为 null |
| `cancelled` | `boolean` |  |
| `seed_hash` | `string` | 种子的 SHA-256，发帖时就公布 |
| `seed` | `string \| null` | 种子，开奖后公开；之前为 null。复核：它的 SHA-256 等于 seed_hash；参与的人按 SHA-256("种子:用户 ID") 的十六进制从小到大排，依次抽满各个奖项 |
| `entry_count` | `number` | 参与人数 |
| `entered` | `boolean \| null` | 自己是否参与了；访客为 null |

### Suggestion

待处理的修改建议；没建议改的字段为 null

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `user` | `UserBrief` | 提建议的人 |
| `title` | `string \| null` |  |
| `board` | `{ slug, name, color } \| null` |  |
| `tags` | `string[] \| null` |  |
| `reason` | `string \| null` |  |
| `created_at` | `number` |  |

### Post

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `thread_id` | `number` |  |
| `floor` | `number` |  |
| `author` | `UserBrief \| Anonymous` |  |
| `html?` | `string` | 渲染好的正文；带 ?body=markdown 时没有 |
| `body?` | `string` | Markdown 原文；只在 ?body=markdown 时有 |
| `via` | `"web" \| "bot" \| "qq" \| "agent"` | web、bot、qq 或 agent（成员的 Agent 发的） |
| `reply_to` | `{ id, floor, author } \| null` | 回复的是哪一层，没有为 null |
| `reply_count` | `number` | 有几条回复它 |
| `like_count` | `number` |  |
| `reactions` | `{ [key]: number }` | 各表情的数量，例如 { heart: 2, "+1": 1 } |
| `my_reaction` | `string \| null` | 自己的表情回应；访客为 null |
| `boosts` | `Boost[]` | 最先留下的 6 条短评 |
| `boost_count` | `number` |  |
| `my_boost` | `string \| null` | 自己的短评；访客为 null |
| `my_archive_flag?` | `boolean` | 自己是否反馈过这一层收录有误；只有从群聊收录的楼层有 |
| `deleted` | `boolean` | 已删除的楼层保留楼层号，没有正文 |
| `members_only` | `boolean` | 作者设置了不给访客看：访客拿到的这一层没有正文、表情和短评 |
| `status` | `"visible" \| "pending" \| "hidden"` | visible 公开；pending 待审核、hidden 已隐藏，这两种只有作者和版主看得到 |
| `accepted` | `boolean` | 问答帖里被采纳为答案 |
| `can` | `("edit" \| "delete" \| "history" \| "accept" \| "review" \| "remove_boosts")[]` | 自己能对这一层做什么，算法同帖子的 can：edit 编辑，delete 删除（主楼随帖子删除），history 看编辑记录，accept 采纳或取消采纳，review 审核和隐藏，remove_boosts 移除别人的短评 |
| `edited_at` | `number \| null` |  |
| `created_at` | `number` |  |

### Boost

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `user` | `UserBrief \| Anonymous` |  |
| `body` | `string` |  |
| `created_at` | `number` |  |

### Revision

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `rev` | `number` | 第几次修改，从 1 开始 |
| `title` | `string \| null` | 改标题时的旧标题 |
| `body` | `string` | 这次修改之前的 Markdown |
| `editor` | `UserBrief \| Anonymous` |  |
| `created_at` | `number` |  |

### PollInput

投票帖必带，其他类型不能带

以下几种之一：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `options` | `string[]` |  |
| `rows?` | `string[] \| null` | 分行投票的各行，每行用同一组选项各投一票，只能单选；null 是普通投票 |
| `multiple?` | `boolean` |  |
| `max_choices?` | `integer \| null` | 多选时最多选几项；null 不限 |
| `anonymous?` | `boolean` | 匿名投票 |
| `results?` | `"voted" \| "always"` | voted 投过票或结束后才看得到结果，always 随时公开 |
| `closes_at?` | `integer \| null` | 截止时间，Unix 秒，10 分钟以后、一年以内；null 不限 |

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `preset` | `"positioning"` |  |
| `rows` | `string[]` | 目标院校，每所一行 |

### LotteryInput

抽奖帖必带，其他类型不能带

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `prizes` | `{ name, winners }[]` | 奖项，按顺序开奖：参与的人排出先后后，先抽满第一个 |
| `prizes[].name` | `string` |  |
| `prizes[].winners` | `integer` | 抽几人 |
| `entry?` | `"button" \| "reply"` | button 点按钮参与，reply 开奖前回复过帖子就算参与 |
| `min_level?` | `integer` | 参与要几级 |
| `draws_at` | `integer` | 开奖时间，Unix 秒，10 分钟以后、一年以内 |

### Source

内容整理自同一个聊天里的哪几条 QQ 消息

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `chat_type` | `"group" \| "private"` |  |
| `chat_id` | `integer` |  |
| `message_ids` | `integer[]` |  |

### Draft

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `thread_id` | `number \| null` | 回复哪个帖子；null 是发帖 |
| `title` | `string` |  |
| `board` | `string \| null` |  |
| `kind` | `"discussion" \| "question" \| "poll" \| "lottery" \| "positioning" \| null` |  |
| `poll` | `DraftPoll` |  |
| `lottery` | `DraftLottery` |  |
| `positioning` | `DraftPositioning` |  |
| `tags` | `string[]` |  |
| `author_anonymous` | `boolean` |  |
| `anonymous_replies` | `boolean` |  |
| `body` | `string` | Markdown |
| `reply_to` | `{ id, floor, name } \| null` | 回复的是哪一层 |
| `updated_at` | `number` |  |

### DraftPoll

写了一半的投票，选项可以是空的；截止时间是 days 或 closes_at，其余字段同发帖的 poll

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `options` | `string[]` |  |
| `multiple` | `boolean` |  |
| `max_choices` | `integer \| null` |  |
| `anonymous` | `boolean` |  |
| `results` | `"voted" \| "always"` |  |
| `days` | `integer \| null` | 选的是几天后截止 |
| `closes_at` | `integer \| null` | 自定义的截止时间 |

### DraftLottery

写了一半的抽奖，奖品可以是空的；开奖时间是 days 或 draws_at，其余字段同发帖的 lottery

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `prizes` | `{ name, winners }[]` |  |
| `entry` | `"button" \| "reply"` |  |
| `min_level` | `integer` |  |
| `days` | `integer \| null` | 选的是几天后开奖 |
| `draws_at` | `integer \| null` | 自定义的开奖时间 |

### DraftPositioning

写了一半的保研定位：各项背景和目标院校，可以是空的

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `fields` | `{ [key]: string }` | 各项背景，键是编辑器定的 |
| `schools` | `string[]` |  |

### Upload

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `url` | `string` |  |
| `width` | `number` |  |
| `height` | `number` |  |

### MessageLink

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `thread_id` | `number` |  |
| `post_id` | `number` |  |

### NewAnswers

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `items` | `{ thread, asker, source, count, url }[]` |  |
| `items[].thread` | `{ id, title, created_at }` |  |
| `items[].thread.id` | `number` |  |
| `items[].thread.title` | `string` |  |
| `items[].thread.created_at` | `number` | Unix 秒；收录的提问是在群里问的时间 |
| `items[].asker` | `{ id, display_name, qq }` |  |
| `items[].source` | `{ chat_id, message_id }` | 主楼整理自的第一条群消息 |
| `items[].count` | `number` | 新回答几条 |
| `items[].url` | `string` | 第一条新回答 |

### WeeklyStats

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `since` | `number` |  |
| `until` | `number` |  |
| `overview` | `{ threads, posts, archived, active, activated, badges }` |  |
| `overview.threads` | `number` |  |
| `overview.posts` | `number` | 新回复，含收录的 |
| `overview.archived` | `number` | 收录了几层 |
| `overview.active` | `number` | 发过内容的人数 |
| `overview.activated` | `number` | 第一次登录的人数 |
| `overview.badges` | `number` | 发出的徽章数 |
| `threads` | `{ most_liked, most_replied, most_read }` |  |
| `threads.most_liked` | `{ thread, board, author, count }[]` |  |
| `threads.most_replied` | `{ thread, board, author, count }[]` |  |
| `threads.most_read` | `{ thread, board, author, count }[]` | 这一周里读过它的人数 |
| `people` | `{ most_liked, most_accepted, most_replies }` |  |
| `gold_badges` | `{ user, badge }[]` |  |

### Notification

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `type` | `"reply" \| "thread_reply" \| "mention" \| "like" \| "boost" \| "watching" \| "following" \| "solved" \| "moderation" \| "suggestion" \| "level" \| "lottery" \| "badge" \| "sponsor"` | reply 回复了我的楼层，thread_reply 回复了我的帖子、没指定哪一层，mention @了我，like 赞了我的楼层，boost 给我的楼层留了短评，watching 关注的帖子有新楼层，following 关注的人发了新帖，solved 我的回答被采纳，moderation 版主审核或隐藏了我的内容，suggestion 修改建议，level 我升级了，lottery 抽奖开奖或取消了，badge 得到了徽章，sponsor 赞助 |
| `actor` | `UserBrief \| Anonymous \| null` | 最近触发的人；匿名时是编号 |
| `count` | `number` | 合并了几次：点赞、短评按楼层，新楼层按帖子 |
| `thread` | `{ id, title } \| null` | 升级的通知为 null |
| `thread.id` | `number` |  |
| `thread.title` | `string` | 帖子隐藏、删除了或者看不了了是空字符串 |
| `post` | `{ id, floor } \| null` | 新的那一层；点赞和短评是被赞的那一层；升级的通知为 null |
| `excerpt` | `string` | 这一层正文的前 80 个字；删掉、隐藏了或者看不了了是空字符串 |
| `data` | `{ [key]: string }` | like 带最近的 emoji；boost 带最近的短评 body，短评删掉了或者看不了了就没有；moderation 带 action（approve 通过、reject 不通过、hide 隐藏、unhide 恢复、merge 并进了别的帖子，thread 是留下的帖子）和 reason；suggestion 带 kind（new 有人建议修改我的帖子，accepted、rejected 我的建议被同意或未被同意，applied 版主照建议修改了我的帖子）；level 带 level；lottery 带 result（won 中奖、lost 没中、drawn 自己发起的开奖了、cancelled 取消了），中奖的还带 prize，奖项名；badge 带 badge_id 和 name；sponsor 带 action（pending 有人登记了，发给收款人；confirmed 确认或补录了、rejected 没收到，发给赞助的人）、amount（以分记）和没收到的 reason |
| `read` | `boolean` |  |
| `created_at` | `number` |  |

### Report

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `number` |  |
| `reason` | `string` |  |
| `status` | `"open" \| "resolved" \| "dismissed"` | open 待处理，resolved 已处理，dismissed 已驳回 |
| `held` | `boolean` | L4 举报等级比自己低的人，这一层先隐藏了；驳回时恢复 |
| `reporter` | `UserBrief` |  |
| `post` | `{ id, floor, thread, author, excerpt, deleted }` |  |
| `boost` | `{ id, body, user } \| null` | 举报的是这一层下的短评时 |
| `handler` | `UserBrief \| null` |  |
| `handled_at` | `number \| null` |  |
| `created_at` | `number` |  |

### ArchiveFlag

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `post` | `{ id, floor, thread, author, excerpt, created_at }` |  |
| `post.id` | `number` |  |
| `post.floor` | `number` |  |
| `post.thread` | `{ id, title }` |  |
| `post.author` | `UserBrief \| Anonymous` |  |
| `post.excerpt` | `string` |  |
| `post.created_at` | `number` | 在群里发出的时间 |
| `count` | `number` | 几个人反馈了 |
| `flagged_at` | `number` | 最近一次反馈的时间 |

### Settings

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `site` | `{ banner, guest_titles, summaries, proxy_optional, usage_optional }` |  |
| `site.banner` | `string` | 公告横幅，空字符串不显示 |
| `site.guest_titles` | `boolean` | 访客能在列表里看到仅成员版块的帖子标题；关掉后只看得到公开的版块 |
| `site.summaries` | `boolean` | 显示 AI 总结，并给插件派写总结的活 |
| `site.proxy_optional` | `boolean` | 成员能不能自己关掉群聊收录 |
| `site.usage_optional` | `boolean` | 成员能不能在鼠兜里关掉使用数据 |
| `login` | `{ code, link, email, code_hint }` |  |
| `smtp` | `{ accounts }` |  |
| `smtp.accounts` | `{ host, port, secure, user, password_set }[]` | 发信邮箱，按顺序用，一个发不出去就换下一个 |
| `bot` | `{ require_operator }` |  |
| `notify` | `{ email, unactivated }` |  |
| `notify.email` | `{ [key]: "on" \| "off" \| "never" }` | 每类通知是否发邮件；成员没改过的按这里的默认 |
| `notify.unactivated` | `boolean` | 没登录过论坛的成员也发通知邮件和每周来信 |
| `weekly` | `{ enabled, min_reads, min_likes, top_likes }` | 每周影响力邮件：被读和获赞都达到门槛，或者有回答被采纳，才发 |
| `weekly.enabled` | `boolean` | 是否发每周影响力邮件 |
| `weekly.min_reads` | `integer` | 一周被读至少几次 |
| `weekly.min_likes` | `integer` | 同时获赞至少几次 |
| `weekly.top_likes` | `integer` | 一层一周获赞至少几次才写进邮件 |
| `sponsor` | `{ payee, wechat, alipay }` | 赞助 |
| `sponsor.payee` | `UserBrief & { qq } \| null` | 收款人；没设为 null |
| `sponsor.wechat` | `string` | 微信收款码的内容，没设为空字符串 |
| `sponsor.alipay` | `string` | 支付宝收款码的内容，没设为空字符串 |
| `risk` | `{ enabled, ban, notice, limits }` | 风控（总体设计 §10.2） |
| `risk.enabled` | `boolean` | 关掉后不再判断，访问日志照记 |
| `risk.ban` | `boolean` | 超过封禁线时自动封禁；关掉时只记录 |
| `risk.notice` | `string` | 因风控被封禁的人登录时看到的话，写明怎么申诉 |
| `risk.limits` | `{ threads_10m, threads_1h, threads_1d, old_7d, old_30d, hours_1d, networks_1d, ahead_1d, posts_1h, posts_1d, users_1h, users_1d, lookups_1d, lists_1h, lists_1d, requests_1h, requests_1d, agent_threads_30d, agent_requests_1d }` | 和默认不同的界线：watch 提醒线，ban 封禁线，null 是不设 |
