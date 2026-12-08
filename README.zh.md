# dsh-remote-development

[English](README.md) | 中文

[![收录于 dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/zh/plugins/cjylzs/dsh-remote-development)

<img src="docs/img/preview_zh.png" alt="DeepSeek Harness Web GUI 中的 dsh-remote-development：远程工作区会话与右侧文档预览" width="100%">

<p align="center">
  <img src="docs/img/settings_zh.png" alt="远程开发设置：已保存的机器、认证方式与标记颜色" width="45%">
</p>

## 摘要

本插件为 DeepSeek Harness 提供轻量化远程开发：注册一台 SSH 机器，把远程目录选为会话工作区之后，agent 即可用与本地完全相同的工具（文件工具、shell、搜索）在该远程工作区上工作。插件不新增任何面向模型的工具，也不引入第三方 UI 插件：它把文件系统、子进程、bash 三个 provider 替换为路由版本，将本地工具调用翻译为经 SSH 的远程执行；同时在 Web GUI 中贡献一个设置分区和一个工作区目录选择对话框。

<a id="核心特性"></a>
## 核心特性

- **同构工具集。** 远程工作区不增加任何工具调用：agent 的工具集与本地工作区完全一致，由插件在底层把调用翻译为远程执行。
- **远程零依赖。** 远程机器不需要任何额外的服务端，一条 SSH 连接即可使用。
- **Web GUI 集成。** 连接管理覆盖密码 / 私钥 / SSH agent、跳板机、主机密钥 TOFU 与连接测试；支持为不同远程工作区设置自定义颜色标记。

## 目录

- [核心特性](#核心特性)
- [安装](#安装)
  - [Desktop](#desktop)
- [兼容性](#兼容性)
- [使用](#使用)
- [理解设计](#理解设计)
- [配置](#配置)
- [已知限制与延期工作](#已知限制与延期工作)
- [开发说明](#开发说明)
  - [第三方代码](#第三方代码)

-----

<a id="安装"></a>
## 安装

先确认宿主的 dsh 版本：

```sh
dsh -V
```

dsh ≥ 0.1.7-alpha.1（当前代）直接安装默认分支上的最新插件，**不需要加 `#<tag>`**：

```sh
dsh plugin --profile web add github:CJYLZS/dsh-remote-development
```

`--profile` 是 `plugin` 命令自己的选项，必须写在 pnpm 动词**之前**。动词写在前面会被原样转发给 pnpm，启动即报 `required option '--profile <name>' not specified`。

只有旧一代宿主仍需锁定 ref：dsh 0.1.2-rc.1 – 0.1.5-rc.x 对应 v0.1.x，在该命令后追加 `#v0.1.0` 即可。配对关系见[兼容性](#兼容性)。

`lib/` 构建产物已入库，从 GitHub 安装无需构建，也不会触发 pnpm 对 `prepare` 脚本的 `allowBuilds` 拦截。profile 的 `package.json` 记录你安装的内容。

### 更新

`github:` 依赖在 profile 的 lockfile 里被解析成确切 commit，因此普通重装仍会沿用旧 commit。用下面任意一条切到默认分支最新：

```sh
dsh plugin --profile web update dsh-remote-development
dsh plugin --profile web add github:CJYLZS/dsh-remote-development   # specifier 未变时等价
```

两条都会把 lockfile 重写到默认分支的头。之后重启 harness 生效。若想固定到某个发布版本，直接写 tag：`github:CJYLZS/dsh-remote-development#v0.2.1`。

彻底移除：`dsh plugin --profile web remove dsh-remote-development`。

<a id="desktop"></a>
### Desktop

Desktop 只内置当前一代 dsh，不存在低版本，没有需要配对的旧宿主、也不需要选 ref，直接安装即可：

```sh
dsh plugin --profile desktop add github:CJYLZS/dsh-remote-development
```

请使用 Desktop 自带的 `dsh`：它位于安装目录下的 `resources\runtime\cli\bin`（Windows 为 `dsh.cmd`，macOS 为 `bin/dsh`）。以 Windows 为例，命令为：

```
<安装目录>\resources\runtime\cli\bin\dsh.cmd plugin --profile desktop add github:CJYLZS/dsh-remote-development
```

npm 安装的 `dsh` 无法管理 desktop profile。请先启动一次 Desktop 以初始化其 profile，完全退出应用后执行上述命令，再重新打开 Desktop 即可使用该插件。

开发模式则链接本地检出：

```sh
cd dsh-remote-development
pnpm install          # 自包含 workspace；store 位于 .pnpm-store/
pnpm run build        # 产出 lib/index.js（宿主半）与 lib/client.js（浏览器半）
dsh plugin --profile web add link:/absolute/path/to/dsh-remote-development
```

`link:` 安装把 profile 指向检出目录，之后每次 `pnpm run build` 重启 harness 即生效，无需重新 add。

安装后重启 harness。

<a id="兼容性"></a>
## 兼容性

dsh 在 0.1.7-alpha.1 对 shell seam 做了两处破坏性改动，都没有保留兼容层：执行入口收敛为 `resolve()` + `execute()`（`run()`/`start()` 被删除），本地执行器的 Config 改为活配置访问器（`Volatile`，并新增 `pwshPath`）。因此插件与宿主按代对应：

- **v0.2.x → dsh ≥ 0.1.7-alpha.1**，声明为 `peerDependencies: >=0.1.7-alpha.1`（不设上限）。
- **v0.1.x → dsh 0.1.2-rc.1 – 0.1.5-rc.x**（`run()`/`start()` seam）。

该范围不设上限，是因为现有代码在 dsh 0.2.1-rc.1 上实测无需修改：安装、Web 设置页、远程目录浏览，以及远程会话中的 bash、文件与搜索工具均正常工作。dsh 0.2.1 的插件管理器在安装时校验 peer 范围，仍声明旧上限 `<0.2.0` 的插件会被判为不兼容而拒绝安装；本次直接放宽范围，不需要逐版本风险豁免。

更早的错配组合仍不会被自动拦截：v0.1.x 插件装在 0.1.7+ 宿主上，启动即抛 `TypeError: Cannot read properties of undefined (reading 'get')`（构造本地执行器时读 `config.pwshPath`）；0.1.7+ 插件装在 v0.1.x 宿主上，启动在本地执行器构造处校验失败（`pwsh-local: timeoutMs must be a positive finite number`），命令执行时抛 `ctx.shell.run is not a function`。

该开放范围会放行后续 0.2.x 版本；0.3 一代仍需重新做兼容性实测后才能信任（semver 的 prerelease 规则不会自动放行新的 alpha）。

<a id="使用"></a>
## 使用

只需三步：

1. **添加机器。** 在 Web GUI 的 **dsh-remote-development** 设置分区填入 host、port、用户名，选择密码 / 私钥 / SSH agent 认证（可选跳板机），点击测试连接。
2. **选择远程目录。** 在工作区目录流（hero 的「选择目录」对话框或侧边栏工作区选择器）打开**远程**页签，浏览机器目录，把某个远程目录设为会话工作区。
3. **照常工作。** 到此为止。文件工具、shell、bash、搜索仍以同样的调用方式执行，只是落在远程机器上；模型的工作目录就是远程路径，不需要任何额外说明，也不会多出任何新工具。所选目录之外的路径保持本地行为，既有会话不受影响。

其底层机制：设置远程工作区会在 `$DSH_HOME/remote-workspaces/<host>-<user>-<port>/<basename>` 下创建一个**锚点**——一个真实本地目录，元数据记录远程坐标。不存在「当前机器」或默认目标，锚点独自决定其会话工具的执行位置。若该机器随后被删除，工作区上的操作会以明确的「机器已失配（no longer configured）」错误失败，而不是悄悄换到别的机器执行——重新添加机器即可恢复，或删除该工作区目录。

<a id="windows-wsl"></a>
## Windows + WSL

Windows 工作区不必离开会话就能把 WSL 当作第二个 shell：只要装了 WSL 发行版（且 `wsl.enabled` 打开，默认打开），`bash` 工具就在 WSL 里执行，`pwsh` 仍在 Windows PowerShell 里执行，两者操作同一批文件。

- **直连传输。** `wsl.exe` 以 `-e` 启动 `bash -c <脚本>`：`-e` 让 WSL 不插入它自己的默认 shell（用 `--` 时那个 shell 会先把脚本重新解析一遍，`$DSH_*` 与命令内赋值的变量都会在 bash 看到之前被展开），配合 `WSL_UTF8=1` 与脚本内 `cd`，命令不经 PowerShell、也不经任何中间 shell。这一下拿掉了整条旧工作链：没有按 UTF-16 解码出的乱码诊断，没有 stderr 被包成 `NativeCommandError`，没有多层引号转义，也不需要「写脚本 → 重定向到文件 → 再读回来」；Linux 退出码就是工具的退出码。
- **路径映射。** 工作区 `D:\code\app` 在 `bash` 里是 `/mnt/d/code/app`；文件工具两种写法都接受，所以从命令输出里复制出来的路径可以直接用于 `read`/`write`/`edit`。
- **方言如何判定。** shell 接缝本身不带方言，插件因此贡献一个受管的 `DSH_SHELL_TOOL` 环境事实，记录每次执行背后的工具名；路由执行器从已解析 spec 的 `dshEnv` 里读到它，把 `bash` 调用送进 WSL、把 `pwsh` 留在 PowerShell。
- **WSL 里的 `DSH_*`。** 每次 `bash` 调用导出的环境由受管快照重建：`DSH_HOME`、`DSH_PROFILE_DIR` 这类盘符路径改写成 `/mnt/<drive>` 拼法，`DSH_SHELL`、`DSH_SESSION_ID`、`DSH_SHELL_TOOL`、`DSH_WEB_URL`、`DSH_PROFILE` 以及任何不含路径的事实原样传入；`DSH_INSTALL_DIR` 与 `DSH_NODE_EXECUTABLE` 指向 Windows 侧的 asar 归档和可执行文件，Linux 里没有对应物，因此不导出。`wsl.exe` 启动前会剔除宿主的 `DSH_*`，即使 `WSLENV` 列出了某个键，陈旧的会话值也进不来；调用方经 `env` 传入的普通变量不受影响，照原样导出。
- **沙箱边界。** WSL 无法在 Windows 沙箱内运行（低完整性下 `wsl.exe` 被拒绝），插件不会悄悄放弃约束：read-only / workspace-write 会话里的 `bash` 调用会以该原因失败，只有 `danger-full-access` 才会真正进入 WSL。另外 WSL 能看到它挂载的所有盘，而不只是工作区。
- **范围。** 这里覆盖的是文件留在 Windows 盘上的工作区。仓库本身位于 Linux 文件系统（`~/…`）时，仍需要 SSH 远程工作区或原生 WSL 工作区，后者留待后续。

配置：`wsl.enabled`（默认 `true`）与 `wsl.distro`（留空 = WSL 默认发行版）。

-----

<a id="理解设计"></a>
## 理解设计

三个路由 provider 替换同一服务的基座行，所有本地工具继续可用，只有传输层改变：

- `RoutingFileSystem`（替换沙箱文件系统）——路径解析到远程根的读写、编辑、列目录经 SFTP 完成；其余调用经 `super()` 委托本地基座。
- `RoutingSubprocessRuntime`（替换本地子进程运行时）——以锚点为 cwd 的 spawn 在远程主机上经 SSH exec 通道执行；搜索工具使用的打包 ripgrep 会被改写为远程 `rg` 二进制。路由只看工作目录，所有宿主平台行为一致。
- `RoutingBashExecutor` / `RoutingPwshExecutor`（替换沙箱 bash/pwsh 执行器）——工作目录在锚点下的命令经远程 `bash -c` 执行；后台进程通过进程组 kill 协议拿到真实远程 PID。宿主平台决定挂载哪个执行器——只有**本地回退**与平台相关（POSIX 用本地 bash，Windows 用本地 pwsh）；远程方言始终由远程主机的 POSIX shell 决定。
- **按 agent 的工具可见性。** patch 同时挂载两套 shell 工具栈，并按会话安装作用域限制，隐藏该会话工作区不应使用的方言：远程会话只见 `bash` 工具（不见 `pwsh`）；Windows 本机会话见 `pwsh`，并在 WSL 可用时同时见到插件补入的 `bash`——因为后者跑在 WSL 里。POSIX 本机会话两个世界都用 `bash`，与基础组合一致。远程会话还会自行声明展示模式（`native`）：`run_code` 需要在会话目录所属机器上启动 Node 进程并与它建立控制管道，锚点会话两者都没有，因此在 PTC 模式部署下模型否则只会拿到一个必然失败的工具。
- **每机器一条共享 SFTP 会话。** SFTP 协议在单一子系统通道上多路复用所有请求，全部文件操作共享一条会话，而不是每次调用开一条（并泄漏）通道——服务器对单连接的会话数有上限，耗尽后所有打开请求都以通道失败告终。
- **失效的池连接会自愈。** 连接可能在服务端无声消失（主机硬重置会话、中间设备丢弃连接），缓存的 client 看起来还活着，但每个请求都没有响应。exec 与 SFTP 两条路径都会识别这类错误——`No response from server`、`Broken pipe`、`ECONNRESET`、`EPIPE`、`Keepalive timeout`、通道打开失败、`Not connected`——淘汰缓存连接并在新连接上重试一次；流式读取只在首个分块之前重试，因为已经开始输出的流重来一次会重复内容。对于按固定时钟重置会话的主机，`maxConnectionAgeMs` 会让连接在两次调用之间被主动回收，而不是在调用中途被重置。
- **远程工作区在文件树中有标记。** client 会为远程工作区重新着色文件夹图标：host 将每个锚点与其机器的标记颜色（`Machine` 字段，可在设置中编辑）联接，client 把这份清单转成文件树 `data-files-*` 钩子上的属性选择器并以样式表注入。每台机器一个颜色；留空则回退到主题强调色。侧边栏的工作区行没有数据钩子，其规则经行内 `aria-label`（`:has()`）命中，匹配锚点工作区采用目录基名得到的标题。两台机器挂载同一个远程目录时会得到同样的标题，同一条行规则就会把两行都涂成最后一台机器的颜色；因此 host 会为这类锚点定出一个唯一标题（追加机器名，如 `myapp (build-box)`；两台机器同名时退回到远程路径哈希），client 再把工作区改名为该标题。操作者自己改过的标题不会被覆盖；若标题仍然歧义，则该行规则完全不生成，这些行保持主题默认色而不是错色。
- **远程工作区显示远程路径。** shell 展示工作区目录的位置——文件树的根头部与工作区列表的 hover 卡片——显示的是会话工作目录，而远程工作区的会话工作目录是插件的本地锚点目录。client 维护一张别名表（锚点目录 → 远程路径，与标记颜色共用同一份 `/status` 联接），经 mutation observer 把这些展示文本改写为远程路径，只修改既有文本节点的值，React 的协调器因此保留它拥有的每个元素。底层的 `data-files-*` 坐标保持本地：文件树仍按它们导航。

**模型看不到锚点句柄。** harness 的系统提示会报告会话工作目录；远程会话下插件按 agent 覆盖该变量为远程路径，模型可见的 `cwd` 即命令真正运行的目录。作为兜底，命令文本中的锚点目录写法（绝对路径、`~`、`$HOME`、`${HOME}`）会在执行前改写为远程路径——仅限同机锚点，stdin 保持原样。本地会话不受影响。

远程变更策略与本地沙箱一致：read-only 模式拒绝远程写入；workspace-write 仅允许写远程工作区根与远程 `/tmp`。远程写入按文件串行化、原子发布（临时文件 + rename），并对过期版本与歧义编辑返回与本地文件系统相同的错误码。

主机密钥采用 TOFU（默认 `accept-new`）：首次见到的密钥被记录，变更的密钥以中间人原因拒绝；每台机器可选 `verify`/`off` 模式。

-----

<a id="配置"></a>
## 配置

机器在设置分区中管理；插件自身通过 cordis.yml 接受配置默认值（均可选）：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `commandTimeoutMs` | 20000 | 单命令超时；SIGTERM 宽限后关闭通道。 |
| `connectTimeoutMs` | 15000 | SSH 连接建立超时。 |
| `maxOutputChars` | 200000 | 超出后命令输出保留头尾。 |
| `maxFileBytes` | 52428800 | SFTP 单次读写的最大文件体积。 |
| `maxConnectionAgeMs` | `0` | 池中 SSH 连接的最大存活毫秒数；`0` 表示不限制。 |
| `hostKeyMode` | `accept-new` | `accept-new`、`verify` 或 `off`。 |
| `remoteRipgrep` | `rg` | 打包 ripgrep 改写到的远程二进制。 |
| `anchorRoot` | `$DSH_HOME/remote-workspaces` | 锚点目录的根目录。 |
| `auditLog` | 关闭 | 远程执行的追加式 JSONL 审计。 |
| `wsl.enabled` | `true` | 在 Windows 本机会话中把 `bash` 工具作为 WSL shell 提供（仅在装有发行版时生效）。 |
| `wsl.distro` | 空 | 运行使用的发行版；留空则用 WSL 默认发行版。 |

`maxConnectionAgeMs` 面向按固定时钟硬重置 SSH 会话的主机：部分共享主机会在约 60-70 秒后无条件重置每一条会话，正在执行的调用因此中断。把它设在该间隔之下（例如 `50000`），连接池便会在两次调用之间主动回收连接；`0` 表示一直保留到连接自行失败。

-----

<a id="已知限制与延期工作"></a>
## 已知限制与延期工作

- **Windows 远程机延期支持。** 远程机器必须运行 POSIX shell；`uname` 探测会以明确错误拒绝 Windows 目标。适配预留到后续阶段。
- **Windows 本机支持远程 shell 路由。** Windows 宿主挂载基于 pwsh 的路由执行器：本地工作目录保持沙箱 pwsh 执行器（`bash` 调用则进 WSL），锚点工作目录跨到远程主机的 bash。模型在远程会话看到 `bash` 工具；在本机会话里看到 `pwsh`，WSL 可用时还会看到 `bash`。
- **不支持持久终端会话。** 终端工具会返回明确的"not supported by dsh-remote-development"错误，而不是让 agent 自行尝试；远程命令请使用 bash 工具。持久 shell 工具仍仅限本地：指向远程工作区的持久工具会以同样错误拒绝。
- **PTC 模式下远程会话按 native 呈现。** `run_code` 在会话目录所属机器上执行程序，并需要与它之间的控制管道；锚点会话两者都没有（路由 subprocess provider 不提供 control 管道），因此 `mode: ptc` 部署否则只会给出一个必然失败的工具。插件因此让远程会话按 native 呈现，文件与 shell 工具保持可直接调用。若某个 agent preset 已为该作用域声明了展示模式则无法覆盖——此时改为以明确的模型可见理由拒绝 `run_code`。真正的远程程序执行器（远端 Node 加跨 SSH 的控制通道）留待后续，代价是放弃本插件「零远端依赖」的特性。
- **远程会话不支持 `@` 文件引用。** 远程会话中输入 `@` 会给出单条明确的"暂不支持"候选，而不是静默失败；引用源接口已预留到后续阶段。
- **没有镜像或同步层。** 锚点目录只保存元数据，不保存文件副本；每次读写都经 SSH，受 `maxFileBytes` 限制。
- **文件树标记依赖 in-box 的 `data-files-*` 钩子。** 着色目标是文件树的数据属性，它们不是声明过的公开契约；dsh 若重命名这些属性，着色会静默消失（纯展示层，不影响其他功能）。工作区行的标记还依赖工作区标题匹配：重命名工作区、或 dsh 更改侧边栏 `aria-label` 文案，会让行标记失效（文件树标记不受影响）。
- **路径别名依赖展示结构。** 远程路径改写针对树根头部的 span 形状与 hover 卡片的 portal 形状，两者都未声明；dsh 若更改任一形状，本地锚点路径会静默恢复显示（纯展示层——导航、寻址与复制操作不受影响，仍使用真实的本地目录）。
- **SSH 走纯 JS 而非原生加密。** 打包的 `ssh2` 不会加载可选原生加速件，大文件 SFTP 传输的吞吐低于原生构建版本。
- **搜索依赖远程 ripgrep。** 远程机器上必须存在 `rg` 二进制（可用 `remoteRipgrep` 配置）；否则搜索工具在远程路径上失败。
- **不发布 npm。** 从 GitHub 或本地检出安装，见[安装](#安装)。
- **内建目录选择流是被覆盖而非替换。** 两个目录流注册以不同优先级共存（本插件使用 -1，最低者优先渲染）；卸载本插件后槽位交还给内建选择器。
- **「本机」页签跟随宿主组合的 picker 能力。** 宿主在启动时解析一次目录选择器后端：WSL 缺少 zenity/kdialog、经 SSH 启动、绑定非回环地址或无显示会话的 Linux 都会组合出 `browse` 后端（只有 `list`/`createDirectory` 原语，没有 OS 选择器）。插件的「本机」页签据此分流——`native` 打开 OS 选择器，`browse` 改用宿主的网页目录浏览器；在这类组合下 `pick` 会以 `directory-picker/unavailable` 失败，因此页签不调用它。
- **删除机器后其工作区被有意搁置。** 锚点在机器删除后仍然存在，所有工具面对它都会以同样的「机器已失配」错误拒绝（fs、bash、subprocess，提示词的 `cwd` 变量回退为本地句柄），而不是换一台机器或在本机执行。

-----

<a id="开发说明"></a>
## 开发说明

插件目录是自包含的 pnpm workspace（`packages: [- .]`、`storeDir: .pnpm-store`），阻断 pnpm 向上探测 harness 仓库的 workspace。dsh 框架包声明为 `peerDependencies`（`>=0.1.7-alpha.1`，由宿主 profile 提供），并在 `devDependencies` 中精确锁同版本用于本地类型与构建；依赖图内不存在相对 `link:` 依赖，因此该目录可在任意位置独立构建。

命令：`pnpm run build`（tsdown，双半）、`pnpm run typecheck`、`pnpm run test`（node:test 经 tsx；无需 SSH 服务器——连接池接受注入的 client 工厂，SFTP 表面使用假件）。

`ssh2` 位于 `devDependencies`，因为它是构建输入而非运行时依赖：`pnpm run build` 会把它打进 `lib/index.js`。任何源码改动都要连同重新构建的 `lib/` 一起提交，否则 GitHub 安装拿到的是旧代码。

<a id="第三方代码"></a>
### 第三方代码

`lib/index.js` 内含 `ssh2`（MIT）、`asn1`（MIT）、`safer-buffer`（MIT）、`tweetnacl`（Unlicense）、`bcrypt-pbkdf`（BSD-3-Clause）的打包副本，许可证全文见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

打包把安全更新的责任移到了本仓库：`ssh2` 的安全公告不再经用户自己的 `pnpm update` 到达他们。修补方式是 `pnpm update ssh2 && pnpm run build`，然后把结果提交到这里。
