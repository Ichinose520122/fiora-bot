# Fiora Bot · 大肥鱼

面向 [Fiora](https://github.com/Ichinose520122/fiora) 聊天站的机器人，基于 **[K0nd1us/QQ-agent](https://github.com/K0nd1us/QQ-agent) `0.4` 版本 Fork 改造**。原作者 Kondius 的 MIT 许可证和版权声明完整保留，来源说明见 [NOTICE.md](NOTICE.md)。本仓库为独立衍生项目。

## 功能与运行方式

- 通过 Fiora Bot WebSocket 网关实时收发消息，并在网站显示在线状态。
- 连接期间定期维护消息游标，短时断线和进程重启后可从上次已处理的游标补收。补收消息按编号与实时消息和近期会话记录去重。删除或清空本地记录时，近期 Fiora 消息仅保留编号和过期时间，防止重启补收时重新入库。编号在 10 分钟后失效，随后在该会话下次写入时清理。游标失效时记录缺口并重新建立起点，首次部署从当前消息开始接收。
- 支持文字、图片上传与发送，断线后自动重连；发送带请求编号，网络异常时保留 HTTP 回退路径。
- 长文本按 Fiora 单条 2048 个 UTF-16 码元的上限顺序分段，保留换行和完整 emoji。较小的文本分段配置继续生效；旧配置 `4000` 或 `0` 不会关闭平台上限。
- Fiora 不接受纯空白消息。短空白尾段会与相邻文字重新分配；仍含纯空白分段的文本会在发送前报错，需要缩短连续空白。
- 支持 OpenAI 兼容模型接口、人设、成员长期记忆、会话存档、用量统计和插件。
- 网页控制台提供会话、存档、记忆、模型和连接设置。Fiora ID 全程按字符串处理，兼容原 QQ 数字 ID 的本地数据。
- 提供 Linux Docker 镜像与 Compose 配置，使用独立数据目录，支持容器重启及升级后的数据保留。

Fiora 主站负责账号、会话授权、消息存储及广播。机器人负责模型调用、提示词、记忆和扩展执行。模型使用外部 API，基础运行不需要 GPU、QQ 客户端、OneBot 协议端或桌面环境。

## 重置用量统计

在控制台「用量与成本」中点击「重置统计」并确认。顶部今日用量、各时间范围和明细只计入重置后开始的运行，已经开始的运行仍归入历史。统计起点保存在 `data/usage-reset.json`，重启后继续生效。

点击「恢复历史统计」并确认，可取消统计起点并查看全部保留的用量。两项操作都保留会话、聊天、记忆和日记，不改变模型服务商的账单或技能每日限额。

## 小鲸鱼日记、肥鱼寄信与换装

三个技能默认关闭。在控制台「技能」中点齿轮配置，再点卡片启用。模型需支持工具调用。每项技能可以选择一种会话范围。

- **群聊**。在「主人识别」插件中只配置一个 24 位 Fiora 用户 ID 并启用。把同一个 ID 填入技能的「主人账号」，再填写「主人专属群 ID」。机器人须有该群授权，主人须在群内。只有主人本人单独 @ 机器人时能直接调用，混合其他发送者的消息批次无权调用。无需互加好友。群模式按群和主人隔离日记与绘画，群里翻日记只返回匹配日期和有无插画，全文可在控制台查看。
- **私聊**。保持「主人专属群 ID」为空，与机器人互加好友，允许好友私聊。主人账号填写「个人信息设置」中的 8 位 UID 或 24 位内部 ID。

- **小鲸鱼日记** 参考 [DSH 社区的日记技能](https://awesome-dsh-plugin.com/p/fanyingnie2163663/dsh-whale-journal/) 为本项目实现。模型写 SVG 代码，本机校验图元并渲染成 512×512 PNG，支持向指定会话发图或保留草稿。最近一张画在内存中保留 10 分钟，可以贴进日记、随信寄出或用作头像。日记持久保存在 `data/fish/` 下，按站点、机器人和主人隔离。点「翻日记」查看图文，模型也能按日期和关键词回看。每天最多写 20 篇。
- **肥鱼寄信** 在阿里企业邮箱给机器人开通独立邮箱和 SMTP，填写完整发件地址、客户端专用密码、自己的固定收件地址。默认主机为 `smtp.qiye.aliyun.com`，465 使用 TLS，也支持 587 强制 STARTTLS。以邮箱后台显示的服务器为准。只发纯文字和可选的本机绘画附件，模型不能改收件地址、指定文件或读取收件箱。每天默认最多尝试 3 次。
- **肥鱼换装** 需要同时更新 Fiora 服务端与网页，并在「机器人接入」勾选「允许机器人修改自己的用户名和头像」。本地可独立控制头像和改名，改名默认关闭，每天合计最多尝试 1 次。可独立画头像。改名后可用原 UID 和密码登录，机器人 API Key 和人设保持不变。

私聊可同时开启全局主动聊天和「允许在私聊安静时想起主人」。群模式下，每个技能都可以单独打开自主开关。授权群空闲时，创作与普通主动聊天共用全局检查间隔和概率。抽到创作机会后，小鱼可以画画发到群里、写私人日记、给固定收件人寄信、换装或安静结束。可先画一幅草稿再用于日记、寄信或换头像。自主判断不读取群消息和日记，也不能调用普通聊天工具。自主和手动调用共用每日限额。即使选择安静结束，模型判断也会消耗用量。

寄信和换装每轮各限一次。按运行机器的本地日期计数，连接失败或超时也会占用次数，避免重复执行。控制台会隐藏 SMTP 密码，磁盘配置 `data/config.json` 仍保存密码。请保护数据目录、备份和控制台访问权限。模型调用记录可能包含信件和日记内容。

旧部署升级时需更新机器人代码、依赖及挂载的 `skills/whale-journal`、`skills/fish-mail`、`skills/fish-profile` 三个目录。使用下方的源码构建命令重建镜像，或在本地执行 `pnpm install --frozen-lockfile` 后重新启动。

## 部署前提

- 支持 Bot API、WebSocket 网关及图片接口的 Fiora 服务端。
- 断线补收要求 Fiora 提供 `GET /api/bot/v1/events`。支持的游标恢复窗口为 5 分钟，参见 [Fiora Bot API 协议](https://github.com/Ichinose520122/fiora/blob/ichinose-custom/docs/bot-api.md#轮询与恢复)。
- 管理员绑定专用普通账号，授权群组或好友私聊并签发机器人 API Key。
- 可用的模型 API 地址、密钥和模型名称。
- Docker Engine 与 Compose 插件。自动发布镜像当前面向 `linux/amd64`；其他架构可在目标机器源码构建。

## Docker Compose 部署

```sh
git clone https://github.com/Ichinose520122/fiora-bot.git
cd fiora-bot
cp .env.example .env
sudo sh scripts/prepare-docker.sh
```

`.env` 仅保存端口、时区等部署参数。启动后在网页管理界面配置 Fiora 站点、机器人 API Key、模型服务地址、模型密钥和模型名称：

```sh
docker compose pull
docker compose up -d --no-build
docker compose logs --tail=100 -f fiora-bot
```

镜像位于 `ghcr.io/ichinose520122/fiora-bot:latest`。若 GHCR 包尚未设为公开，需要先登录有读取权限的 GitHub 账户，或使用下方的源码构建方式。

容器以 UID/GID `1000:1000` 运行，使用以下宿主机目录：

| 宿主机目录 | 容器目录 | 内容 |
| --- | --- | --- |
| `./data` | `/app/data` | 配置、人设、记忆、存档、用量和日志 |
| `./plugins` | `/app/plugins` | 插件，每个插件独立子目录 |
| `./skills` | `/app/skills` | 技能，每个技能独立子目录 |

部署目录为 `/opt/fiora-bot` 时，插件放入 `/opt/fiora-bot/plugins/<id>/`，技能放入 `/opt/fiora-bot/skills/<id>/`。控制台安装的扩展也写入这两个目录。新增或删除扩展后可在控制台刷新扩展列表；热重载开启时会自动加载。

热重载更新扩展入口及其目录内的 ESM 依赖。新版初始化失败时，现有版本和工具继续运行。修改宿主共享模块、第三方依赖或 CommonJS `require` 加载的模块后，应重启机器人。

`prepare-docker.sh` 初始化三个目录及其写入权限。扩展目录为空时，优先从当前部署的旧容器迁移；没有旧容器则从镜像提取内置扩展。已有主机扩展目录不会被覆盖。上传新扩展后，应确保其归属和目录写入权限允许 UID/GID `1000:1000` 访问。

镜像升级不会覆盖挂载目录中的扩展，内置扩展与自定义扩展均单独维护。

控制台仅发布到服务器本机 `127.0.0.1:3220`。在自己的电脑建立 SSH 转发：

```sh
ssh -N -L 13220:127.0.0.1:3220 user@server
```

随后打开 `http://127.0.0.1:13220`。控制台沿用本地来源检查，直接使用公网域名反向代理会被拒绝；公网管理需要另外配置认证与可信来源。

### 源码构建

```sh
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

默认 `compose.yaml` 只运行镜像，不要求服务器存在 Dockerfile。`compose.build.yaml` 提供源码构建选项。基础镜像不包含 `ffmpeg`，文字和基础图片收发可直接运行。需要视频处理、GIF 转换或图片压缩时，在 `.env` 设置 `INSTALL_FFMPEG=true`，使用上述构建命令。

### 与同机 Fiora 使用共享网络

默认配置通过站点地址连接 Fiora。仅在需要直连同机的 `fiora:9200` 或 `chat:9200` 时使用共享网络。确认目标服务已加入 `ichinose-proxy`，然后在 Bot 目录执行以下命令。已有 `compose.override.yaml` 时请合并网络设置并保留其他配置。

```sh
cp -n compose.fiora-network.yaml compose.override.yaml
docker compose config --quiet
docker compose up -d
```

实际网络名称可通过 `.env` 的 `FIORA_DOCKER_NETWORK` 修改。该网络须已存在。连接共享网络后，机器人容器可访问 `http://fiora:9200`；当前图片链接仍复用站点地址，使用内部站点地址时还需考虑控制台预览和图片下载的可达性及地址校验。

若旧版 `.env` 已指定 `FIORA_DOCKER_NETWORK`，该值优先于默认网络名。迁移时将其更新为 `ichinose-proxy`，并同步检查本地覆盖文件。使用共享网络时控制台仍仅发布到宿主机回环地址。

### 迁移便携版数据

先停止原机器人，将原 `data` 目录整体复制到仓库的 `data`，再调整该目录及其内容归属为 `1000:1000`。原有配置、人设、存档、记忆和扩展状态保留；自定义扩展源码分别放入 `plugins` 和 `skills`。避免两个实例使用同一账号同时自动回复。

迁移后若反复出现“实例锁被占用且无法清除”，先确认旧实例已停止，且没有其他实例共用数据目录。检查 `data` 和 `data/fiora-bot.lock` 的归属。若文件由 root 恢复，可在确认目录仅供本项目使用后执行以下步骤。启动时应用会尝试清理失效的锁。

```sh
docker compose stop fiora-bot
sudo sh scripts/prepare-docker.sh
docker compose up -d fiora-bot
docker compose logs --tail=30 fiora-bot
```

默认 Compose 不向应用传入站点和模型环境变量，管理界面保存的设置直接生效并持久化到 `data/config.json`。连接参数修改后需要重启机器人。

从旧版命名卷升级时，先停止机器人并备份配置、数据及扩展。保留旧容器，更新 Compose 后运行 `prepare-docker.sh`，脚本会在目标扩展目录为空时从旧容器复制扩展。旧命名卷不会被删除。原来通过环境变量设置的密钥和连接参数，需要在移除这些变量前保存到管理配置中。

直接运行容器时仍支持下表中的可选环境变量，非空值优先于配置文件，并可能随保存操作写入配置。配置文件和环境变量文件不应提交到仓库。

## 配置

| 变量 | 用途 |
| --- | --- |
| `FIORA_URL` | Fiora 站点根地址，例如 `https://chat.example.com` |
| `FIORA_BOT_KEY` | Fiora 管理员签发的机器人密钥，与模型密钥独立 |
| `FIORA_ENABLED` | 可选，`true` 或 `false`；默认配置启用 Fiora |
| `MODEL_API_BASE_URL` | OpenAI 兼容接口地址 |
| `MODEL_API_KEY` | 模型接口密钥 |
| `MODEL_NAME` | 模型名称 |
| `QQ_AGENT_DATA_DIR` | 数据目录；镜像内固定为 `/app/data` |
| `QQ_AGENT_HOST` | 控制台监听地址；本地默认 `127.0.0.1`，镜像内为 `0.0.0.0` |
| `QQ_AGENT_PORT` | 程序监听端口，镜像内为 `3220` |
| `CONSOLE_PORT` | Compose 在服务器本机发布的控制台端口 |
| `FIORA_DOCKER_NETWORK` | 可选网络覆盖文件使用的既有共享网络名称 |
| `TZ` | 时区，默认 `Asia/Shanghai` |
| `QQ_AGENT_TELEMETRY` | 可选，设为 `1` 才启用上游匿名用量上报；默认关闭 |

首次启动自动建立配置文件，已有配置不会被初始化程序覆盖。模型、人设和多数行为设置可在控制台修改；连接配置和环境变量更改后需要重新启动或创建容器。

机器人连接时上报运行系统；Docker 镜像内置容器标记，在线成员设备信息显示为 `Linux (Docker)`。该显示需要 Fiora 服务端支持读取机器人运行信息，因此升级时须同时更新主站和机器人；旧版机器人未上报时，服务端显示“未知系统”。

程序保留上游公开价格表、社区与扩展市场接口，相关页面和功能可能连接上游服务。Fiora 专属接口与 QQ 专属动作能力不同，插件需要逐项适配，不能将 OneBot 兼容层视为完整 QQ 协议实现。

### 联网搜索

对话模型与搜索服务分别配置。默认使用无需 API Key 的 Bing 网页搜索；搜索服务地址、提供方和密钥在控制台的搜索设置中管理。更换对话模型不会自动切换搜索提供方。

使用 DeepSeek 时，在控制台「设置 → 搜索服务」选择「DeepSeek 原生搜索」，填写官方 DeepSeek API Key 并保存。搜索模型默认使用 `deepseek-flash`，已保存的 `deepseek-v4-flash` 仍可使用。Bot 通过 [DeepSeek 服务端联网工具](https://api-docs.deepseek.com/zh-cn/guides/web_tools/#responses-api) 获得标题、来源链接和摘要。DeepSeek 对模型 Token 按量计费，服务端搜索不另收费。

Bing 默认地址为 `https://www.bing.com/search`。旧配置中的 `cn.bing.com/search` 在部分服务器网络中会重定向到首页；遇到该情况时自动重试全球站点。搜索结果提取标题对应的真实网页地址，供 `web_fetch` 继续读取，避免把 Bing 跳转页作为正文。自定义搜索端点不参与该站点回退。

## 本地运行与测试

需要 Node.js 24 和 pnpm 11.25.0：

```sh
pnpm install --frozen-lockfile
pnpm start
pnpm test
```

源码启动同样不需要 Electron。测试使用临时数据、模拟 Fiora 网关和控制台页面脚本，不需要真实站点或模型密钥。

## 更新与运行边界

```sh
docker compose pull
docker compose up -d --no-build
```

容器正常停止时处理 `SIGTERM`，终止模型任务并保存索引、刷新日志和关闭连接。健康检查验证控制台 HTTP 服务可用，不代表 Fiora 已连接、模型可用或插件能力全部可用。

容器仅保存机器人数据，不直接访问 Fiora 的 MongoDB 或 Redis。磁盘使用随存档、会话和日志增长；更新前应备份 `data` 及自定义扩展。

主分支推送触发自动测试、Docker 构建、容器启动与数据保留检查，通过后发布 `latest` 和提交 SHA 标签。具体发布结果以对应 GitHub Actions 运行结论为准。

升级后可在控制台核对 Fiora 连接状态，并通过已授权会话发送一条消息验证收发。已挂载的扩展目录独立于镜像，更新内置插件或技能时应单独更新相应目录。游标保存在 `data/fiora-event-cursor.json`，随 Bot 数据目录保留。恢复时使用原站点和机器人账号，仍受主站五分钟游标窗口限制。

## 许可证

[MIT](LICENSE)。原版权声明为 `Copyright (c) 2026 Kondius`。衍生项目来源及改造范围见 [NOTICE.md](NOTICE.md)。
