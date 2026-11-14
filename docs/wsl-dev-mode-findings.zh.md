# Windows + WSL 开发模式：来自「高德语音包制作」会话的问题取证

> 样本：`session-97c5537c-35f2-431c-8434-fb82fea79c55`（标题「高德语音包制作」，工作区 `D:\code\rea`）。
> 方式：只读。会话文件是 append-only 的 zstd 帧序列，逐帧解压到 `%TEMP%` 后做统计；没有写回、没有重建、没有改动 session 目录里的任何文件。
> 目的：为 dsh-remote-development 增加 Windows + WSL 开发模式提供事实依据，而不是先入为主地设计功能。

## 1. 结论

这台机器上的 WSL 并不是「另一个工作区」，而是被 agent 当作一个**只能通过 PowerShell 转发的黑盒命令**来用。由此产生的问题按代价排序：

| # | 问题 | 一句话 |
| --- | --- | --- |
| P1 | 没有 WSL 传输层 | `pwsh` → `wsl.exe` → `bash` 三层外壳叠加，每条命令被解析三次、转义三次 |
| P2 | 编码 | `wsl.exe` 自己的诊断是 UTF-16LE，PowerShell 5.1 按本地代码页解码并包成 `NativeCommandError`；中文 Windows 上 `Get-Content` 默认 GBK |
| P3 | 落盘再读是唯一可靠通道 | PowerShell `>` 写 UTF-16，read 工具判为 binary；于是「bash 写文件 → read 读文件」变成固定套路 |
| P4 | 引号/转义 | 双层 `bash -c` + PowerShell 双引号，"写脚本"成为逃生舱 |
| P5 | 沙箱 | workspace-write 下子进程是 Low IL，`wsl.exe` 直接被拒（`Wsl/E_ACCESSDENIED`），要用 WSL 只能整场切 danger-full-access |
| P6 | 文件工具到不了 WSL | `read`/`write`/`edit`/`glob` 只能寻址 Windows 路径，WSL 内文件只能靠 bash `cat` 出来 |
| P7 | 工具可见性与模型预期错位 | Windows 本地会话隐藏 `bash`，模型 4 次调用得到 `unknown tool "bash"` |
| P8 | 无持久 shell | 每次 `wsl.exe` 都是冷启动，venv/cd/export 要在每个脚本里重来 |

其中 P5 最严重：它为整场会话关掉了沙箱（`danger-full-access` + `approvals never`，持续约 48 小时），不是因为用户想这样，而是因为不这样就碰不到 WSL。

## 2. 样本规模

| 指标 | 数值 |
| --- | --- |
| 会话跨度 | 48.7 h，155 轮，3,985 次工具调用 |
| 其中 `pwsh` 调用 | 1,951 |
| 涉及 WSL 的 `pwsh` 调用 | **1,203（61.7%）** |
| 出现 WSL 的轮次 | 84 / 155 |
| WSL 使用跨度 | 39 h（turn 50 起，2026-11-12T12:01Z 至会话结束） |
| 单轮 WSL 调用峰值 | 86 |

WSL 不是零星试用，而是后半场的主要工作方式。

## 3. 问题明细

### P1 三层外壳：每条命令被解析三次

```text
pwsh 工具 → PowerShell 解析（第 1 层）
         → wsl.exe 参数解析（第 2 层）
         → bash -c 解析（第 3 层）
```

会话里 `bash -c` 出现 369 次、`bash -lc` 10 次；`wsl` 以 `--` 形式调用 470 次。每一层都要求调用方提前把引号、`$`、`\`、换行转义到下一层能看懂。模型只能靠试错逼近，失败表现为：

- `sed: -c: line 1: unexpected EOF while looking for matching '"'`（14 次）
- `bash: line 1: <名字>: command not found`（22 次 `not found`，多为引号断裂后剩下的片段被当成命令）

代价不只是失败重试：为了绕开转义，模型开始**写脚本**。`write`/`edit` 工具写下 124 个 `.sh`，100 个不同的脚本被真正执行，336 次 WSL 调用以「跑一个 `.sh`」的形式出现。到今天 `D:\code\rea\.tools\tmp\wsl\` 下还留着 **190 个 `.sh` 和 200 个 `.txt`**。

### P2 编码：UTF-16LE 诊断 + GBK 默认

`wsl.exe` 在检测到 Windows 侧配置了 localhost 代理时会打印一条 NAT 模式警告。这条警告是 UTF-16LE 写到 stderr 的，而 PowerShell 5.1 把原生 stderr 当本地代码页（中文 Windows 是 936/GBK）解码，再包装成 `NativeCommandError`，于是工具结果里出现：

```text
wsl.exe : w\u0000s\u0000l\u0000:\u0000 ... 检测到 localhost 代理 ... \u0000
+ CategoryInfo : NotSpecified: ( ... ) [], RemoteException
```

- 1,203 次 WSL 调用中，**285 次**结果里带着这种 NUL 交错的 UTF-16 噪声；
- 286 次结果含 NUL，319 次含 U+FFFD（替换字符）；
- 模型试过 61 次用 `Select-String -NotMatch`、`2>$null` 之类的手段过滤它——这是在给工具链的噪声擦屁股，不是在工作。

另一半是 GBK：`Get-Content` 读 UTF-8 文件、Python 的 `open()` 读无 BOM 文件，都会按 GBK 解，出现 `UnicodeDecodeError: 'gbk' codec can't decode` 或「璇�闊虫挱鎶」式乱码（4 次明确报错，更多是静默乱码）。

### P3 「落盘再读」是唯一稳的通道，但它本身有坑

模型在 turn 58 就自己总结出了规矩（原话）：

> The `wsl` output is mangled (UTF-16-ish via PowerShell). … To avoid encoding issues, redirect wsl output to a file and read it with the read tool. … But PowerShell `>` gives UTF-16. Better: have bash write the file directly: `wsl -e bash -lc "cmd > /mnt/d/.../out.txt 2>&1"` then read via read tool (UTF-8).

这个规矩在另一个会话（`eab5c1b4`）里已经被写进 prompt 成为长期约定：「PowerShell 里 wsl 的输出常常变成 UTF-16 乱码，所以总是让 bash 自己写文件到工作区再用 read 工具读」。

但「PowerShell 重定向」这一半仍然反复踩：

- 381 次 WSL 调用把 stdout 重定向到文件，398 次合并 `2>&1`；
- 第一次用 `> D:\...\evals.txt` 时，PS 5.1 写出 UTF-16LE，read 工具直接回 `Error: cannot read ...: binary file`；
- 改用 bash 写 `/mnt/d/...` 之后，又卡在引号上（见下节）。

也就是说：同一个「把输出拿回来」的动作，需要调用方同时知道 **PS 重定向的编码**、**read 工具的二进制判定**、**bash 重定向的路径**三件事，任何一件错就多一轮往返。

### P4 一个具体失败链：看 4 个文件的函数签名，用了 7 次工具调用

| seq | 调用 | 结果 |
| --- | --- | --- |
| 14496 | `pwsh`：`wsl -e bash -c "... for f in ...; do ... \\$f ..." > D:\...\evals.txt` | 写出 UTF-16 文件 |
| 14503 | `read evals.txt` | `Error: cannot read ...: binary file` |
| 14508 | `pwsh`：改成让 bash 写 `/mnt/d/...` | `sed: -c: line 1: unexpected EOF`（`$f` 被 PS 吃掉） |
| 14515 | `write peek_evals.sh` | 写下脚本 |
| 14520 | `pwsh`：`wsl -e bash -c "bash /mnt/.../peek_evals.sh"` | 成功 |
| 14527 | `read evals.txt` | 成功 |
| 14532 | `write peek_evals2.sh` | 下一个 peek 又重来 |

一件事（读 4 个文件的前 20 行 + grep 参数）花了 7 次调用、2 次失败。如果 `bash` 工具本身就落在 WSL 里，这是一次调用。

### P5 沙箱：workspace-write 下根本碰不到 WSL

本会话（workspace-write）实测：

```text
PS> wsl.exe -l -v
拒绝访问。
错误代码: Wsl/E_ACCESSDENIED

PS> whoami /groups | findstr Mandatory
Mandatory Label\Low Mandatory Level
```

`wsl.exe` 要经 RPC 访问 LxssManager，Low IL 令牌被拒；`\\wsl.localhost\...` 同样不可用。而目标会话在开场 20 分钟时就把权限切成 `danger-full-access`、审批策略切成 `never`，此后 48 小时都在无沙箱状态下工作——所有 WSL 调用都发生在这个状态下。

这不是「用户喜欢裸奔」，而是当前唯一可行的路径。一个插件级 WSL 传输层（像 SSH 路由那样在自己的进程里 spawn）可以绕开这个矛盾：命令不经过沙箱子进程，文件写入仍受插件自己的 remote 策略约束。

### P6 文件工具无法寻址 WSL

会话的 `read`(440) / `write`(520) / `edit`(436) 全部落在 Windows 路径上。WSL 里的东西（`/home/rookie/voice/GPT-SoVITS`、`/home/rookie/voice/singing`）只能通过 bash 命令间接读写：

- 改一个 Linux 侧脚本 = 写一个 `.sh`，里面用 `sed`/`python -c` 改；
- 看一个 Linux 侧文件 = `cat` 到 `/mnt/d/...` 再 read 回来；
- 666 次 WSL 调用里出现 `/mnt/d`，就是这种「借道 Windows 盘」的痕迹。

### P7 工具可见性错位：模型想用 `bash`，但没有

本地 Windows 会话只暴露 `pwsh`（插件把 bash 隐藏了）。会话里有 4 次调用 `bash`，全部返回：

```text
Error: unknown tool "bash"
```

其中两次（seq 13469、18682）命令文本就是 Linux 语法（`ls -la`、`2>/dev/null`、甚至 `wsl -e bash -c ...` 再套一层）。模型的心智模型是「我要在 Linux 里干活，应该用 bash」，但工具面板不给它这个机会，只能退回 `pwsh` 里套 `wsl`。

### P8 没有持久 shell：每次都重新搭环境

每个 `wsl.exe` 都是独立的登录会话。脚本里反复出现 `cd /home/rookie/voice/singing`、`/home/rookie/voice/GPT-SoVITS/.venv/bin/python`、`export PATH=...`。这意味着：

- 环境初始化成本被乘上调用次数；
- 「先 cd 再跑」不能跨调用保持，必须写进每个脚本；
- 154 次调用显式传了 `timeoutMs`，长任务只能 `nohup` + 轮询输出文件（`job_output` 262 次里相当一部分是在等 WSL 任务）。

## 4. 插件当前的可复用面与缺口

| 现有构件 | 现状 | WSL 需要什么 |
| --- | --- | --- |
| anchor（`anchors.ts`） | 本地目录 = 远端根的替身，元数据 host/port/user | 元数据加 `kind`/`distro`；anchor 仍是本地目录，路由键不变 |
| 路由分发（`world.ts`） | 按 anchor 命中 → machine → SSH pool | 多一种 transport：`wsl`，不走 SSH pool |
| shell（`shell-router.ts`） | anchor 工作目录 → `bash -c` over SSH exec | 同样的脚本拼装，改成 spawn `wsl.exe --cd <linux path> -- bash -c` |
| fs（`fs-router.ts` + `remote-io.ts`） | 只认 `SFTPWrapper` | 需要非 SFTP 的 fs 后端（native fs / UNC），或 refactor 出传输无关接口 |
| 工具可见性（`tool-visibility.ts`） | remote 会话给 bash，本地 Windows 给 pwsh | WSL 会话按 POSIX 处理：给 bash |
| prompt（`prompt.ts`） | 把模型可见 cwd 改成远端路径 | 改成 Linux 路径（`/mnt/d/...` 或 `/home/...`） |
| 目录选择器（`routes.ts` + client） | Remote 标签页浏览 SSH 机器目录 | 需要「本机 WSL」来源：列发行版、浏览目录 |
| 变更策略 | remote 写入限制在远端根 + `/tmp` | 复用同一套策略（WSL 根 = Linux 根） |

缺的核心只有两块：**不通 SSH 的 shell 传输**，和**不通 SFTP 的文件传输**。其余（anchor、路由、可见性、prompt、策略）都是现成的，加一个 `kind` 维度即可。

## 5. 候选方案

### 方案 A：WSL 作为一等「机器」，工作区落在 WSL

- 注册 `kind: wsl`（只填 distro，无 host/port/密码）；anchor 元数据记 `wsl + distro + linux root`；
- shell：插件进程直接 spawn `wsl.exe -d <distro> --cd <root> -- bash -c ...`，UTF-8 解码，进程组 kill；
- fs：Linux 路径 → 本地路径（`/mnt/<d>/...` → `D:\...`，其他 → `\\wsl.localhost\<distro>\...`），走 native fs，绕过 SFTP；
- 可见性/prompt：与 remote POSIX 会话一致（只有 bash，cwd 是 Linux 路径）。

优点：单一名空间（模型只看见 Linux 路径）；一次解决 P1–P8；离线可用；可以直接替代现在这台 `wsl`（SSH 192.168.218.253）的用法。
代价：fs 后端是新增量（native fs 适配）；`/mnt/*` 若走 9P 有性能风险，需要做 `/mnt/<drive>` 直通优化；Windows 专属工具要从 Linux 侧经 interop 调用。

### 方案 B：保留 Windows 工作区，只把 shell 换成 WSL

- Windows 会话里额外暴露一个 `bash`，其命令在 WSL 执行，cwd 由 `D:\x` 映射为 `/mnt/d/x`；
- 文件工具不变（继续原生 NTFS，最快）；可选地让 `read`/`write` 也接受 `/mnt/d/...` 别名；
- prompt 说明两套路径的映射。

优点：改动小（只动 `shell-router` 的一个分支 + 可见性 + prompt）；完全贴合这次会话的工作方式（Windows 文件 + Linux 计算）；不碰 fs 传输。
代价：双名空间（文件工具有 Windows 路径，shell 有 Linux 路径）；只能覆盖 `/mnt/<drive>` 下的仓库；`/home/...` 里的项目仍然只能靠脚本；没有「WSL 工作区」这个概念。

### 对照

| 维度 | A | B |
| --- | --- | --- |
| 消除三层外壳/编码/引号 | ✅ | ✅ |
| 免 danger-full-access | ✅ | ✅ |
| Linux 侧仓库（`~/voice`）可编辑 | ✅ | ❌ |
| Windows 专属工具链 | 需 interop | 原样 |
| 文件性能 | 好（`/mnt` 直通）/ 一般（9P） | 原生 |
| 改动面 | 大（fs 传输 + registry + picker + client） | 小 |
| 心智模型 | 单名空间 | 双名空间 |

### 建议

当前阶段的目标是「Windows 工作区 + WSL 共同开发」，因此实施的是 **B 的完整版**：`bash` 工具直接落在 WSL，`pwsh` 留在 Windows，两者共用同一个工作区。A（WSL 作为一等机器/工作区）仍是后续方向——Linux 侧仓库（`/home/...`）最终需要它。

选择 B 的理由：

- 这次会话的工作方式就是「文件在 `D:\`，计算在 WSL」，B 正好对齐；
- 现有 anchor / 路由 / 可见性 / prompt / 策略全部可复用，只需增加一条 WSL 执行分支；
- A 需要的 fs 传输层（SFTP 之外）是更大的工程，可以晚一步。

代价与边界：B 只覆盖 `/mnt/<drive>` 下的文件；`/home/...` 里的项目仍需 SSH 远程工作区（或未来的 A）。WSL 命令不受 Windows 沙箱约束，所以只在 `danger-full-access` 会话中放行。

## 6. 需要先验证的假设

这些在本会话的沙箱里无法验证（`wsl.exe` 被 Low IL 拒绝），实现前应先跑通：

1. 宿主进程（中完整性）spawn `wsl.exe` 是否稳定、退出码是否透传；
2. `\\wsl.localhost\<distro>\...` 从宿主的 Node 进程读写是否正常（含 rename/大文件）；
3. `WSL_UTF8=1` 是否能让 `wsl.exe` 自身的诊断变成 UTF-8（至少让警告可读、不再污染 stderr）；
4. `/mnt/<drive>` 直通（native `D:\`）与 9P 的吞吐/延迟差距，决定 fs 走哪条路；
5. `wsl.exe --cd` 对不存在目录、符号链接、`~` 的行为；
6. 发行版发现（`wsl -l -q`）在中文 Windows 下的编码与默认发行版语义。

## 7. 统计口径

- 「WSL 调用」= 工具参数文本中出现 `wsl` 的 `pwsh` 调用（排除 `web_fetch` 的 URL）；1,203 条，其中 1,202 条有结果。
- 「UTF-16 噪声」= 结果文本包含 `l\0o\0c\0a\0l\0h\0o\0s\0t` 或 NAT 警告特征；285 条。
- 「语法错」= 结果含 `unexpected EOF` / `syntax error` / `bash: -c: line`；14 条。
- 「脚本」= `write`/`edit` 的 `file_path` 以 `.sh` 结尾；124 条；被执行的不同 `/mnt/.../*.sh` 100 个。
- 「重定向到文件」= 参数含 `>` 或 `>>` 且后接非 `&` 字符；381 条；「合并 stderr」= 含 `2>&1`；398 条。
- 遗留物计数来自 `D:\code\rea\.tools\tmp\wsl\` 的只读枚举（190 个 `.sh`、200 个 `.txt`）。

## 8. 实施结果（本机实测）

### 8.1 落地的部件

| 部件 | 作用 |
| --- | --- |
| `src/wsl.ts` | 发行版探测、`X:\` ↔ `/mnt/<x>` 路径映射、以 `wsl.exe -e bash -c` 直接 spawn（`-e` 避开 WSL 自身的默认 shell、`WSL_UTF8=1`、脚本内 `cd`、PID 标记、进程组 kill、UTF-16 兜底解码、过滤 wsl.exe 自身的代理/终端噪声） |
| `DSH_SHELL_TOOL` 事实 | shell 接缝没有方言字段，插件注册一个受管环境 contributor，把工具名带进每次执行的 `dshEnv`；执行器据此区分 `bash` 与 `pwsh` |
| `DSH_*` 环境 | `bash` 调用的环境由受管快照重建：盘符路径改写成 `/mnt` 拼法，Windows 专有事实（`DSH_INSTALL_DIR`、`DSH_NODE_EXECUTABLE`）不导出，`wsl.exe` 的启动环境不带任何宿主 `DSH_*` |
| `RoutingPwshExecutor` | `bash` + 本地工作目录 → 映射进 WSL（符号标记跟随 spec，后台任务复制 spec 也不会丢）；`pwsh`、远程锚点、其他进程内调用保持原行为 |
| `RoutingFileSystem` | `/mnt/<drive>/...` 别名回 `X:\...`，`read`/`write`/`edit`/`grep` 可直接使用命令输出里的路径 |
| 可见性与提示词 | WSL 可用时 Windows 本机会话保留 `bash`；提示词说明两套路径，并明确「不要再套 `wsl.exe`、不要写脚本取输出」 |
| 沙箱边界 | read-only / workspace-write 下的 `bash` 明确拒绝并说明原因，只有 `danger-full-access` 真正执行 |

### 8.2 实测（Ubuntu，DSH 会话 danger-full-access）

| 检查 | 结果 |
| --- | --- |
| `wsl -l -v` + `WSL_UTF8=1` | UTF-8 表头，无 NUL |
| `--cd /mnt/d/code/rea` | `pwd` 正确，`LANG=C.UTF-8` |
| 退出码 | `exit 5` → 工具结果 `exitCode: 5` |
| stdin | `cat` 收到写入内容 |
| 进程组 | bash 的 `PID = PGID = SID`，`kill -- -PID` 有效 |
| 后台子进程 | kill 后 `sleep 300` 无残留 |
| stderr | 只剩命令自身的 `err`，wsl.exe 的 localhost 代理告警已被过滤 |
| 路由 | `bash` 的 workdir 变成 `/mnt/d/code/rea`；`pwsh` 保持 `D:\code\rea` |

测试：`test/wsl.test.ts` 14 项；全套 122 项通过（`pnpm test`）。

### 8.3 仍待做

- Web 设置分区的 WSL 开关与发行版选择（当前只有 cordis 配置 `wsl.enabled` / `wsl.distro`）。
- `/home/...` 等 Linux-only 路径的 UNC 映射与写策略。
- 原生 WSL 工作区（方案 A），用于仓库本身位于 Linux 文件系统的场景。
- 常驻 WSL shell/环境（目前每次命令仍是独立 `wsl.exe`，venv 需在命令里自行激活）。
