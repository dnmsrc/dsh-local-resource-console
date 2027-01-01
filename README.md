# dsh-local-resource-console · 本地资源自动调度控制台

一个 **DeepSeek Harness（dsh）插件**：本机性能/资源有限时的妥协与协调层——当 dsh 会话里的任务要使用本地资源（显存/内存/独占应用等）时，把步骤串行化、让位、暂停/恢复，保障用户制定的任务稳定运行并达成目标。**不限定具体软件、能力或任务类型**：任何本地软件/服务/脚本都可用自定义能力 id 声明（内置的 `local_llm`/`comfyui`/`lora_training` 只是可选示例模板）。会话初始化时按声明自动探测应用位置并登记；之后由会话侧 AI 按任务依赖动态编排步骤、申请/释放互斥租约与协调这些能力。任务中途需要让出资源时，先把当前会话挂起并保存进度（会话上下文留在 dsh session，工作流检查点写入插件状态），等冲突任务完成后自动唤醒继续；也可暂停长任务释放资源、稍后从检查点或自定义 `resumeCommand` 继续。

> 独立目录、零第三方依赖（仅 Node 内置模块）、不改动宿主或其他项目文件。
> 实测环境：Windows 11 / Node 22 / dsh 0.1.5-rc.1（headless profile）。

---

## 快速开始（5 分钟）

**前提**：Node.js ≥ 20；已安装 DeepSeek Harness（命令行里 `dsh` 可用）；本机有想交给它调度的本地应用/服务/脚本（任意类型，按能力声明配置）。

1. **获取代码**
   ```bat
   git clone https://github.com/dnmsrc/dsh-local-resource-console.git
   cd dsh-local-resource-console
   ```

2. **安装进 dsh profile**（`link:` 方式，不复制文件；桌面端把 `headless` 换成 `desktop`）
   ```bat
   dsh plugin --profile headless add .
   dsh --profile headless --dump-config | findstr /C:"local-resource-console"
   ```

3. **声明你的本地能力**：编辑 `%USERPROFILE%\.dsh\profiles\headless\cordis.patch.yml`，加上（路径换成你自己的）：
   ```yaml
   - id: local-resource-console
     config:
       declaredCapabilities:
         - local_llm
         - comfyui
         - id: lora_training
           appPath: D:/path/to/your-lora-training
       autoProbe: true
       suspendOnConflict: true
   ```
   不想写 YAML 也可以：在会话里直接说“登记我的本地能力：Strata 1234、ComfyUI 8188、LoRA 训练目录 …”，AI 会调用 `lrc_declare_capabilities`。

4. **重启 dsh 并验证**：重启后插件会先探测并登记能力；在新会话里让 AI 调一次 `lrc_status` 核对登记结果。
   状态面板默认**按需启动**（`dashboard.enabled: 'auto'`）：**重启 dsh 时一律不弹浏览器**（即使 `state.json` 里还有上次失败/放弃的未完成工作流或残留步骤；有 `paused` 任务时也只静默起面板服务、不弹窗，可手动打开 `http://127.0.0.1:8790/`）；只有**会话真正使用插件**（5 秒内调用过 `lrc_*` 工具或存在真正运行/排队中的任务）且任务活跃时，才自动启动 `http://127.0.0.1:8790/` 并打开一次浏览器；其它会话普通对话、启动初始化都不会打扰。想随时看，在会话里说「打开状态面板」（AI 调 `lrc_open_dashboard`）或直接访问 8790；想常开：profile 配 `dashboard: { enabled: true }`。

5. **开始使用**——直接用自然语言提需求即可，例如：
   - 例：让本地模型服务先出方案、再用某个出图/处理引擎执行（由 AI 动态编排 steps）
   - 例：长任务分 smoke 最小量试跑 + main 正式执行，期间需要切换/让出资源
   - “看看本地资源调度台现在的状态”
   会话侧 AI 会按系统提示调用 `lrc_plan_workflow`（动态编排：先 `smoke` 最小量、再 `main` 正式）→ `lrc_acquire` / `lrc_delegate` → `lrc_update_workflow` → `lrc_release`；需要停掉会话自己依赖的本地模型让位时，用后台委托执行（`lrc_delegate`）避免会话断线。细节见下文「会话侧工具」「典型流程」「状态面板」。

6. **（可选）自测**：零依赖，不占 GPU、不碰真实引擎：
   ```bat
   node test\selfcheck.mjs    :: 25/25
   node test\selftest.mjs     :: 178/178
   node test\e2e-dsh.mjs      :: 7/7（真实 dsh + 独立 DSH_HOME 沙箱 + mock LLM）
   ```

> 文档中的 `C://path//to//...`、`C:/comfyui/...` 等为示例路径，请替换为你本机的实际位置。暂时没有声明任何能力也能用：后续会话里再声明即可。


---

## 功能一览

| 需求 | 插件实现 |
| --- | --- |
| 会话初始化接收用户声明的本地能力 | 插件配置 `declaredCapabilities`（会话启动即登记）+ 工具 `lrc_declare_capabilities`（会话中声明） |
| 自动探测应用位置并登记 | 路径存在性 / 入口文件 / TCP 端口 / HTTP 健康检查 → 写入插件登记表 `registry.json` |
| 会话侧 AI 主动调用、切换、协调 | 13 个 `lrc_*` 工具 + 系统提示节（含能力清单与面板 URL，不进对话历史）；GPU 互斥组租约；**编排/任务按会话 id 隔离** |
| 让出资源时挂起会话、保留上下文与进度 | `lrc_acquire` 冲突 → `suspended` + 检查点 + 等待队列；显式 `lrc_suspend_session` |
| 冲突任务完成后恢复并继续 | `lrc_release` 把租约授予等待者并通过 `agent.steer()` 注入恢复消息唤醒；`lrc_resume_session` 可手动兜底 |
| 动态编排 + 动态调整可执行工作流（**不做固定模板**） | `lrc_plan_workflow { goal, steps }`：会话侧 AI 按用户需求与已登记能力提交步骤（`phase: smoke` 最小量 + `main` 正式）；`lrc_update_workflow` 标记后重算下一步/阻塞/闸门 |
| 对暂不可行的部分标明边界 | 未声明能力 / 已声明但未探测到应用 / 步骤失败 / 依赖阻塞 → `boundaries` 与每步 `boundary` |
| **1.10.10**：多轮「修复代码已推送但仍按旧逻辑运行」的困惑：插件在 dsh 启动时加载、不会热更新，而面板只显示运行版本，用户无法判断是否需重启 dsh | `/api/ping` 与 `/api/overview` 同时返回磁盘版本 `diskVersion` 与 `versionOutdated`；版本滞后时面板徽章显示「v运行版本（磁盘 v新版本，重启 dsh 生效）」并在提示区首条明确写出需重启 dsh；`selftest 178/178` |\n| **1.10.9**：本地模型推理从约 60 掉到 11.7 tok/s（`expert cache hit 0%`、`resident RAM 仅 12.18GiB`、大量从磁盘 GGUF 读专家）：s2 的 `i2i_delegate_run.sh` 起了常驻 ComfyUI，任务结束后未停，与重启后的 local_llm 同组并存（8188 与 1234 同时开）挤占内存/显存 | 恢复阶段先释放步骤能力：`restoreList` 非空时，步骤能力同组、仍在运行、有 `stopCommand` 且无 `keepAfterTask:true` → 先执行 stopCommand 并等端口关闭（记 `job.released`，失败写 warning）再重启被停能力；本机 profile 给 comfyui 补 `stopCommand=comfyui_console.ps1 stop`；`selftest 178/178` |
| **1.10.8**：s2 委托 `["bash",".../i2i_delegate_run.sh"]` 退出码 1，日志只有 `WSL ... execvpe(/bin/bash) failed`（`bash` 被解析到 dsh PATH 中的 WindowsApps WSL 启动器，不是脚本缺失）；且失败后默认静默不唤醒，会话不继续 | `_cmdArray` 解析 `bash` 跳过 WSL 启动器（WindowsApps/System32），顺序：`LRC_BASH_PATH` → 插件 `config.bashPath` → PATH 非 WSL bash → `git.exe` 推断 → 常见 Git 位置/各盘 Program Files\Git；`_checkCommand` 对 WSL 启动器给出明确提示；**失败默认也 steer 唤醒会话**（`wakeOnFinish:'always'` 新默认），失败文案附根因/建议/日志并要求先诊断、仅首次可修复时重试一次、否则汇报等待；`selftest 174/174` |
| **1.10.7**：i2i 出图任务全程用 `ops_bash` 跑自写脚本（`comfyui_console.ps1 start|to-llm` + `curl /unload` 卸显存→跑图→`to-llm` 重启模型），没调用调度台编排；`read_image` 后下一次带图模型请求撞上模型被卸载/重启窗口 → `400 the picture reader is not running` 本轮失败 | 系统提示新增规则 7.3（通用措辞）：切换资源占用只能用 `lrc_plan_workflow` + `lrc_delegate`；禁止在 ops_bash / 自写脚本 / 后台任务里调控制台/切换脚本、HTTP 卸载端点、启停脚本；占用资源的脚本本身作为能力步骤 `runCommand` 交给 lrc_delegate；`selftest 170/170` |
| **1.10.6**：s4 拼表成功（27 份）后 AI 绕过调度台补采缺的 3 档 B 图 → 加载模型报页面文件不足 `os error 1455`（Strata 常驻 46.84GiB + ai-toolkit 加载争 commit memory）→ AI 自行用脚本 `stop_strata.ps1 → 补采 → start_strata.ps1` 停掉 Strata → 自己的本地模型请求 `ECONNREFUSED` ×5，本轮及随后后台通知触发的新轮连续失败 | 规则 7.1 强化：**无论理由**（1455/显存内存不足/排查/验证）禁止在会话 / `ops_bash` 里手工启停本会话依赖服务及启停脚本，改走 `lrc_delegate` 由插件停/启，误停先用 `startCommand` 恢复；任务结束恢复阶段被停能力仍不健康（`healthy:false`）时成功通知降级 `inject`（不 steer，避免必定的 ECONNREFUSED）；`selftest 169/169` |
| **1.10.5**：恢复续跑后（日志已 `Found step 600` + `Loading optimizer state` 并跑到 `600/6000 [00:00<?, ?it/s]`）面板仍显示旧进度 `1/6000（0%）约 254.05 秒/步` | 进度解析正则放宽 `?` 耗时/ETA/速率（`600/6000 [00:00<?, ?it/s]` 为恢复首步正常行）：`?` 速率 → `secPerIt:null/etaSec:null/pending:true`，不越过最新行匹配旧进度；面板 headline 显示「正在执行当前步，等待首个速率采样刷新」；`parseLastProgress`、失败根因噪声识别同步支持；`selftest 168/168` |
| **1.10.4**：暂停 ai-toolkit 训练后恢复却从头重跑（`run.py config.yaml` 的检查点/optimizer 在 YAML 派生输出目录，插件只认 musubi 命令行参数 → 误报“未找到检查点”）；`lrc_resume_task` 在调用回合立刻停 Strata 导致同轮模型请求 ECONNREFUSED | `resume.js` 支持 ai-toolkit YAML 配置（name/training_folder/steps/save_every/sample_every）+ `_000000600`/`training_info` 元数据 → `strategy:'native'` 原生续跑（命令/目录不变，自动加载检查点+optimizer，进度条绝对步数 progressBase=0、resumedFromStep 记录起点）；恢复前若暂停记录无检查点会重新发现；`resumePausedJob` 改为等本轮结束+所有 Agent 空闲+settleMs 后才启动；`selftest 166/166` |
| **1.10.3**：1.10.2 改为完全静默后，s2（A 图）18:39 成功但会话没被唤醒去标 done/接 s3，工作流停在 running；面板还误报红色「疑似会话中断」 | 成功结束默认 `steer` 唤醒继续用户已授权的流程（s3→s4），失败结束仍静默不自动重试；`injectOnFinish`/`wakeOnFinish` 可覆盖（默认 `wakeOnFinish:'success'`）；面板 `activeOrphans` 排除“job 已 succeeded 的待标 done 步骤”，显示琥珀「等待继续」而非红色中断 |
| **1.10.2**：1.10.1 用 `agent.inject` 通知后，dsh 仍把注入消息在用户下一次发消息时显示为对话气泡（17:23 任务结束，18:10 用户发「开始」时气泡紧挨在其上，看起来仍像插件自动发消息） | 任务结束默认**完全静默**（既不 steer 也不 inject；结果只写 state/工作流/面板，`wakeMode:'silent'`）；显式 `delegate.injectOnFinish:true` 才注入上下文、`delegate.wakeOnFinish:true` 才自动唤醒；系统提示规则 8 改为：用户每次发新消息时若本会话之前有任务在跑/不确定结果，先 `lrc_status` 查看并向用户汇报，等明确指示再推进 |
| **1.10.1**：用户没要求继续，工作流却“自动又触发了”（实际是会话 AI 收到任务结束 `steer` 唤醒及“调用 lrc_update_workflow / 重新编排”文案后自行复位重试；同时插件自动 steer 又触发了新一轮模型请求） | 任务结束默认改为**非唤醒式通知**（`agent.inject` 只追加到会话上下文，不自动开启新一轮；`delegate.wakeOnFinish: false` 默认，`true` 才用 steer；`notifyOnFinish:false` 不通知；资源冲突/挂起恢复仍 steer 唤醒）；`_jobWakeText` 去掉“下一步/通过闸门/重新编排”指令，明确“系统通知、不是用户指令，请汇报并等待”；系统提示新增规则 10：plan/acquire/delegate/resume/update(pending 重试)/重新编排都必须基于用户当前明确指令，用户说审核/等待/停手时不得擅自重试或继续下一步 |
| **1.10.0**：新会话自动出现一条「本地资源调度台已就绪」用户气泡（插件注入的可见消息，打扰在 dsh 里的其它工作）；多个会话共用一套工作流/任务，可能看到/改到/暂停/恢复别的会话的编排 | 默认不再注入可见消息（`injectCapabilitySummary` 默认 `false`，仅显式 `true` 才向 `startup` 会话注入；能力清单与面板 URL 仍在系统提示节）；**会话隔离**：工作流记录 `rootSessionId`（子智能体与根会话共享、其它会话互不可见），`lrc_status` 只显示本会话编排/任务/挂起，`lrc_update_workflow`/`lrc_delegate`/`lrc_acquire(workflowId)`/`lrc_pause_task`/`lrc_resume_task`/`lrc_resume_session` 跨会话操作返回 `wrong_session`，`lrc_release` 只能释放本会话租约；资源租约仍全局互斥串行 |
| **1.9.3**：`startCommand` 启动后台脚本（批处理/守护进程）在主进程被杀后仍卡超时，且超时被杀被误报“退出码 1”，每轮多等 180s；`runtime` 残留状态使启动器卡 120s | `_spawnStage` 超时保留 `timedOut` + 明确超时错误（exit/close 分支同步）；restore 警告区分超时/退出码/端口；本机 `startCommand` 改为直接 `strata.py launch` 的启动脚本（不走带 `pause` 的 bat），实测 36s 就绪；清理残留 runtime 状态后恢复正常 |
| **1.9.2**：多工作流并存时历史 paused 任务盖住最新任务（面板显示旧暂停、恢复按钮指向旧 job）；任务已成功但 AI 没标 done 时面板显示“卡住/无进展” | `activeWorkflow` 不再优先任意 paused 工作流；暂停态/恢复按钮只认当前活动工作流；步骤 `running` 且对应 job `succeeded` → `waiting` + 提示 `lrc_status`/`lrc_update_workflow done` 继续 |
| **1.9.1**（真实事故修复）：任务成功结束但 `startCommand` 通过批处理启动后台服务，孙进程持有 stdout 管道导致插件卡到 180s 超时被误判重启失败（exit 1）；插件仍唤醒会话 → 模型请求 ECONNREFUSED ×5 整轮失败 | `_spawnStage` 改为主进程 `exit` 后最多 600ms 收尾（记录 `stdioHeldByChild` 并销毁流），超时杀树后 3s 强制收尾；`delegate.restoreRetries`（默认 1）重启未就绪自动重试一次并分开日志；警告写明超时/退出码/端口原因 |
| **1.9.0**（通用化改造）：内置能力模板写死本机路径/端口默认/项目阈值；不带 steps 时按中文关键词套固定流程（本地模型→出图→LoRA）；策略/工具说明/面板提示写死 Strata、ComfyUI、LoRA、训练/游戏、musubi；`_cmdArray` 写死 Git Bash 路径 | 清除全部机器专属默认（路径/阈值/supervisor 文案归零，示例模板仅保留通用端口约定，能力 id 可任意自定义，测试含 `custom_video_tool` 自定义能力）；移除固定流程模板：`lrc_plan_workflow` 不带 steps 返回空工作流+动态编排边界；系统提示/tool 描述/面板提示全部改为通用文案并按已登记能力动态显示；`_cmdArray` 按 `LRC_BASH_PATH`→PATH→系统环境变量解析 bash；`pause.builtinAdapters` 可关闭内置适配器，通用续跑用能力/步骤 `resumeCommand` 模板；本机路径/端口/阈值全部迁到 profile 的 `declaredCapabilities`（插件默认 `cordis.patch.yml` 成为无本机信息的通用模板） |
| **1.8.3**（真实事故修复）：子智能体委托后本轮立刻结束，插件 2ms 后就停 Strata；160ms 后 dsh 把「子智能体已完成」通知注入父会话触发新一轮模型请求 → 5 次重试全部 `ECONNREFUSED` 整轮失败；任务结束唤醒又发往已离线的子智能体报「Agent 不在线」，主会话拿不到结果 | 停本地模型前加**安静窗口** `delegate.settleMs`（默认 1500ms）；`agent/status` 全局跟踪所有在线 Agent，`anyAgentBusy()` 任一 running 就延后 `busyPollMs` 复查（`maxBusyWaitSec` 上限）；记录 `rootSessionId/parentSessionId`，唤醒按「根会话→原会话→父会话」依次尝试并记录 `wakeTarget`；ComfyUI 校验错误（`prompt_outputs_failed_validation`/`Value not in list`）归为 `config` 并提示按可用 models 列表修正模型文件名 |
| **1.8.2**：启动 dsh 时自动弹面板打扰其它工作；有 paused 任务时 1.8.1 也弹窗 | `auto` 启动永不弹浏览器（有 paused 任务仅静默起服务）；`onStateChange` 仅在 5 秒内调用过 `lrc_*` 工具或存在真正运行/排队中任务/租约时才唤起界面 |
| **1.8.0**：训练/长任务中途想看效果（或打游戏/用 ComfyUI/本地模型），但 GPU/内存被占着；暂停后进度丢失或需要真正续跑 | 状态面板「暂停任务/恢复任务」按钮（`POST /api/pause|resume`）+ 工具 `lrc_pause_task`/`lrc_resume_task`：暂停记录 tqdm 进度与最新检查点（权重/state，校验半截文件）、结束整个进程树并释放租约，**不重启**被停的本地模型（显存/内存保持空闲）；恢复先自动清理同组占用（有 `stopCommand` 用，否则按声明端口结束进程树）并校验内存/显存，再按检查点续跑——musubi 权重用 `--network_weights`、state 用 `--resume`，并自动换算剩余 `--max_train_steps`（同时修正旧式 `--max_train_epochs + --resume` 会多训一倍的问题；默认自动补 `--save_every_n_steps 20 --save_last_n_steps 1`）；无检查点/非训练命令明确降级为从头重跑该步骤 |
| **1.7.0**（审计运行日志后修复）：面板对直接捕获输出的训练（`runCwd` 无 `logs/`）不显示进度；最新工作流完成后被历史失败工作流误报“上次失败”；失败备注是 tqdm/命令清单残片导致分类 unknown；宿主异常退出后 running job/租约永久残留；重复委托可启动两次训练 | 进度解析回退读 `<dataDir>/jobs/<jobId>.run.log`（进度条/ETA/loss/日志新鲜度）；无活动 job/租约时按“最近更新工作流”判定，最新 completed → `done`；`extractFailureCause` 提取真实异常行 + 新分类 `config`/`checkpoint_mismatch`/`interrupted`（job 存 `rootCause/failureKind/advice`）；启动自愈把已退出进程遗留 job 标 failed/interrupted 并释放租约、孤儿 running 步骤标 failed（保留原 `updatedAt`）；同一工作流已有活动 job 时 `already_running` 拒绝重复委托；`/api/ping` `startedAt` 固定；旧版本面板不复用；日志轮询只读末尾字节 |
| **1.6.5**：“现在正在做什么”日志框最新进度在底部，需向下滚动才看得到 | 日志框改为**最新在上**（倒序、统一换行、去空行；刷新时滚动回顶部即当前进度）；meta 标注“最新在上”；运行中/失败/成功三种日志都生效 |
| **1.6.4**：端口被旧实例占着时默认顺延到 8791/8792 并弹新窗口（页面可能因旧实例退出而打不开）；测试/预览脚本在无守卫时也可能弹出随机端口 | 目标端口已有本插件面板时**默认复用**（`reuseExisting` 默认改为 true，不再漂移端口/开新窗）；`selftest`/`e2e-dsh` 全局设置 `LRC_NO_BROWSER_OPEN=1`，任何测试都不会再拉系统浏览器 |
| **1.6.3**：旧失败/残留工作流把最新任务的面板判定带偏（显示“工作流阻塞/上次失败”，实际新任务正常） | 概览判定只针对当前活动工作流（运行中 job/租约所属 → 最近更新的未完成工作流）：`failedStep`/`blockedGate`/`orphans`/`lastJob` 判定均限定在该工作流内；能力未监听提示只列当前工作流还需用到的能力 |
| **1.6.2**：先 `lrc_open_dashboard{open:false}` 静默启动后，开始编排任务时浏览器不弹；插件默认配置里 dashboard 段是注释 | 插件 `cordis.patch.yml` 显式写入 `dashboard: { enabled: auto, autoOpen: true, port: 8790, activeWindowMin: 30 }`；**静默启动过也会在任务真正开始时补弹一次浏览器**（每进程只弹一次，不重复）；`LRC_NO_BROWSER_OPEN=1` 供测试禁弹 |
| **1.6.1**：重启 dsh 时面板又自动打开（旧失败工作流被当成“活动任务”） | `auto` 模式**启动时一律不启动面板**；仅本进程内状态变化且“近期活跃工作流（`ready` + 下一步 `pending`）”/有 job/租约/等待/挂起会话才懒启动；陈旧/残留工作流不算活动（`dashboard.activeWindowMin` 默认 30 分钟） |
| **1.6.0**：委托在 3 秒兜底时就停掉 Strata，模型仍在生成最终回复 → 本会话 `ECONNREFUSED` 整轮失败；模型传 `sessionId: "current"` 导致 `turn/end` 对不上、完成后唤醒失败 | 等待会话 Agent 真正空闲（`agent/status` = idle / `agent.status`）才停本地模型（`delegate.busyPollMs`/`maxBusyWaitSec`）；sessionId 由宿主解析并拒绝占位符；委托失败自动把步骤标 `failed`（不残留 `running`） |
| **1.3.0 / 1.4.0 / 1.5.0**：任务断了看不出来、看不出进度（会话静默，只能翻日志） | 插件内置**状态面板** `http://127.0.0.1:8790/` 只读仪表盘（顶部一句话+进度条、步骤卡片、实时日志、资源条）；默认按需启动（`dashboard.enabled: 'auto'`）：重启不启动不弹窗，本进程开始任务才启动；随时可用 `lrc_open_dashboard` 按需打开；`enabled: true` 常开 / `false` 禁用 |
| **1.2.1**：在会话里手工实跑 stop 脚本验证 → 会话当场 `ECONNREFUSED` 断线 | 新增 `lrc_validate_commands`（静态校验程序/脚本是否存在，**不执行**）与 `lrc_delegate { dryRun: true }`（预演将停能力/将执行命令，不建任务不改租约）；policy 7.1 禁止在会话里手工实跑 stop/start |
| **1.2.1**：selftest 偶发 61/62、委托结束时 restarts/唤醒尚未写入 | `statusText()` 等待队列行不再被漂移提示的 else 吞掉；委托 job 的终态改到「重启 + 唤醒」全部完成后才写 |
| **1.2.0**：停掉本会话依赖的模型会让会话断线 | `lrc_delegate { workflowId }`：本轮结束后插件后台完成「停让位（stopCommand）→ 授租约 → 跑步骤 runCommand → 释放 → 重启（startCommand）→ 唤醒会话」；等宿主 `turn/end` 后才停，不打断当时的模型请求 |
| **1.2.0**：先最小量测试、通过后才正式 | `steps` 的 `phase: "smoke" \| "main"`：smoke 全部 done 前 main 步骤被闸门拒绝（`smoke_required`）；无 smoke 步骤 → `missing_smoke` 边界；`skipSmoke:true` 才显式跳过 |
| **1.1.0**：租约表说空了、实际进程又被 supervisor 拉起 | `lrc_acquire` / `lrc_release` 做**运行态审计**：同组其它已声明能力仍在监听（如 1234 被 `serve.server` 重新拉起）→ `blocked_by_running` 拒绝授予；释放后仍在线 → `stillRunning` 警告 + 连同 supervisor 停止的提示；`lrc_status` 刷新健康并提示「在线但无租约」的漂移 |
| **1.1.0**：训练跑到中途才 OOM | `lrc_acquire` 做**资源预检**：可用内存/显存低于能力要求（LoRA 训练默认 26 GiB 空闲内存、8 GiB 显存）→ `insufficient_resources`（带 `need`/`have`）；`lrc_update_workflow` 对失败自动归类（`oom` / `connection` / `permission` / `missing_path`）并写入建议边界 |

## 安装

> 要让另一个 AI 自动「沙盒验证 → 安装到 profile → 核对」：把 [`docs/AI_INSTALL_AUTOMATION.md`](docs/AI_INSTALL_AUTOMATION.md) 的「任务正文」整段发给它即可。

### 方式 A：安装进 profile（推荐）

```bat
cd C:\path\to\dsh-local-resource-console
dsh plugin --profile <你的profile，如 headless> add .
```

`dsh plugin add` 会以 `link:` 方式记录依赖，并把 `dsh-local-resource-console` 追加进该 profile 的 `dsh.profile.bundles`。查看合成后的配置：

```bat
dsh --profile <profile> --dump-config | findstr /C:"local-resource-console"
```

### 方式 C：从 GitHub 获取并维护（协作 AI / 多机推荐）

仓库：<https://github.com/dnmsrc/dsh-local-resource-console>（公开仓库，HTTPS 直接 clone，无需登录）

```bat
git clone https://github.com/dnmsrc/dsh-local-resource-console C:\path\to\dsh-local-resource-console
cd C:\path\to\dsh-local-resource-console
dsh plugin --profile headless add .
dsh plugin --profile desktop add .
```

- **更新**：`git pull` → 重启 dsh（link 安装，重启加载新代码）→ `curl http://127.0.0.1:8790/api/ping` 核对 `version`。
- **发版流程**：改版本号与 CHANGELOG → `node test/selfcheck.mjs` 25/25、`node test/selftest.mjs` 178/178、`node test/e2e-dsh.mjs` 7/7 → `git add -A && git commit && git tag vX.Y.Z` → `git push --follow-tags`。
- 版本以 git tag 标记（`git tag -l`）；`test-home/`、`node_modules/` 已在 `.gitignore`（其中含指向本机 `~/.dsh` 的目录联接，切勿入库）。

### 方式 B：不安装，临时用 `--patch`

```bat
dsh --profile headless --patch C:\path\to\dsh-local-resource-console\cordis.patch.yml ...
```

> 注意：同一 profile 中不要既把本包放进 `bundles`，又用**别的 id** 再 insert 一次（会重复挂载导致工具重名告警）。要改配置，请用相同的 id `local-resource-console` 在 profile 的 `cordis.patch.yml` 写覆盖行。

### 配置（profile 的 `cordis.patch.yml` 或本包 `cordis.patch.yml`）

```yaml
- id: local-resource-console
  config:
    declaredCapabilities:
      - local_llm
      - comfyui
      - id: lora_training
        appPath: C:/comfyui/lora-training
    autoProbe: true
    autoRegister: true
    suspendOnConflict: true
    probeTimeoutMs: 1200
    resumePrompt: '【本地资源调度台】资源已释放，请从上次挂起的进度继续执行。'
```

| 配置项 | 默认 | 说明 |
| --- | --- | --- |
| `declaredCapabilities` | `[]` | 用户声明的本地能力。每项可为能力 id 字符串，或 `{ id, appPath?, port?, command?, label? }`。留空则等待会话中 `lrc_declare_capabilities` 声明 |
| `candidates` | 内置默认 | 覆盖探测候选：`{ <id>: { paths: [...], ports: [...], healthUrls: [...], bins: [...] } }` |
| `autoProbe` | `true` | 声明时是否实际探测（false = 只登记声明不探测） |
| `autoRegister` | `true` | 探测结果是否自动写入登记表 |
| `suspendOnConflict` | `true` | 资源被占时挂起会话并排队（false = 只返回 busy，不挂起） |
| `injectCapabilitySummary` | `false` | 是否向新会话（`source: 'startup'`）用 `agent.inject()` 注入一条「已就绪 + 已登记能力 + 面板 URL」**可见用户消息**（默认关闭：会显示为对话气泡，打扰其它工作；能力清单与面板 URL 已在系统提示节里，模型同样可见） |
| `strictGroupAudit` | `true` | 授予前审计同组其它能力是否仍在真实运行（端口开放/健康）→ `blocked_by_running`；false 关闭 |
| `probeGpu` | `false` | 为 true 时资源预检额外调用 `nvidia-smi` 取空闲显存；默认只查物理内存（快、不依赖驱动） |
| `probeTimeoutMs` | `1200` | 端口/HTTP 探测超时 |
| `resumePrompt` | 见上 | 自动唤醒时注入消息的前缀 |
| `delegate` | `{}` | 委托执行参数：`{ fallbackMs: 3000, settleMs: 1500, busyPollMs: 1000, maxBusyWaitSec: 180, stopWaitSec: 20, stopTimeoutSec: 120, startTimeoutSec: 180, readyTimeoutSec: 180, runTimeoutSec: 28800 }`（本轮结束/任一在线 Agent idle 后先等安静窗口 `settleMs`，期间若有任何在线 Agent `running` 就每 `busyPollMs` 复查，全部空闲才停让位能力、才开跑；超过 `maxBusyWaitSec` 才带警告放行。`runTimeoutSec` 默认 8h，`0` = 不超时） |
| `pause` | `{ builtinAdapters: true, autoCheckpoint: true, checkpointEverySteps: 20, checkpointKeep: 1, waitSec: 30 }` | 暂停/恢复参数：`builtinAdapters:false` 关闭全部内置适配器（如 musubi-tuner 命令的 `--resume` 预算修正与自动追加 `--save_every_n_steps/--save_last_n_steps`；该适配器仅在识别到对应框架的命令时生效）；其它程序可用能力/步骤上的 `resumeCommand` 模板接入自定义续跑；`waitSec` 暂停时等待任务退出的上限（秒） |
| `dataDir` | `$DSH_HOME/data/dsh-local-resource-console` | 登记表、状态、工作流、检查点保存目录 |
| `dashboard` | `{ enabled: 'auto', autoOpen: true, port: 8790, reuseExisting: true, activeWindowMin: 30 }` | 状态面板：`enabled: 'auto'`（默认）：**启动时永不弹窗**（有 `paused` 任务只静默起服务、不弹浏览器）；会话真正使用插件（5 秒内调用过 `lrc_*` 工具或存在运行/排队中的任务/租约）且任务活跃时**自动启动并用默认浏览器弹出控制台**；若此前已用 `lrc_open_dashboard{open:false}` 静默启动，也会在任务开始时补弹一次（每进程一次）。1.8.2 起：启动时永不弹窗；有 paused 任务只静默起服务（`open:false`）；`onStateChange` 只在“5 秒内调用过 `lrc_*` 工具”或“存在真正运行/排队中的任务/租约”时才唤起界面。`true` 总是启动（启动即弹）；`false` 禁用（`lrc_open_dashboard` 也被拒）；`autoOpen=false` 只起服务不弹浏览器；`port` 首选端口（被占用自动 +1）；`reuseExisting` 默认 **true**：目标端口已有本插件面板则复用它（不另起端口/不弹新窗；多 dsh 进程各看自己状态才设 false）；`activeWindowMin` 未完成工作流“近期活跃”窗口（默认 30 分钟，0 = 不按时间过滤） |

能力声明/`declaredCapabilities` 中可用字段（均为通用字段，id 可任意自定义）：`id`、`label`、`kind`、`group`、`appPath`/`paths`/`bins`、`ports`、`healthUrls`、`requiredFreeRamMb` / `requiredFreeVramMb`（资源预检阈值，MB，**默认 0 不拦**，按机器与任务配置）、`freedRamMb` / `freedVramMb`（`stopCommand` 预计释放量，供 delegate 停止感知预检折算）、`supervisorHint`、`sessionDependency`、`stopCommand` / `startCommand`（delegate 停让位 / 恢复用）、`runCommand` / `runCwd` / `runEnv` / `runTimeoutSec`（该能力步骤的执行命令）、`smokeCommand` / `smokeEnv`（最小量测试命令）、`resumeCommand`（自定义恢复命令模板，支持 `{checkpoint}`/`{step}`/`{epoch}`/`{totalSteps}`/`{remainingSteps}`）。命令写成字符串数组或空格分隔字符串，**不经 shell**；`bash` 依次按 `LRC_BASH_PATH`、PATH、系统环境变量（ProgramFiles 等）解析。
内存按 `os.freemem()` 只算物理内存；显存预检需 `probeGpu: true` 或注入采样。**插件默认不含任何本机路径/阈值**——请写在 profile 的 `declaredCapabilities`。

### 可选示例模板与自定义能力

插件不限定软件：任何能力都可直接用自定义 id 声明（例如 `{ id: "my_tool", appPath: "...", ports: [9000], ... }`），未声明 `paths/ports` 时需在 profile 里给出应用位置/端口或健康检查 URL。

内置只保留 3 个**可选示例模板**（仅提供通用 label/kind 与常见端口约定，不含任何本机路径、阈值或项目文案；不声明也能用）：

| 示例 id | 通用说明 | 默认探测（仅约定，需你在声明/profile 提供路径） |
|---|---|---|
| `local_llm` | 本地模型服务（OpenAI 兼容端点） | 端口 1234、`GET /v1/models` |
| `comfyui` | 图像/工作流引擎 | 端口 8188、`GET /system_stats` |
| `lora_training` | 训练脚本 | 无默认路径/端口，由声明提供 |

> 探测只做 `exists` / 目录存在性 / TCP 连接 / HTTP 健康检查，**不读取素材、训练集、权重或脚本内容**。

---

## 会话侧工具（13 个）

| 工具 | 作用 | 关键参数 | 主要返回 |
| --- | --- | --- | --- |
| `lrc_declare_capabilities` | 用户主动声明能力 → 探测 → 登记 | `capabilities: [...]` | 每项 ✓/✗、位置、端口、证据 |
| `lrc_status` | 能力登记 / 租约 / 等待队列 / 挂起会话 / 工作流（含闸门）/ 委托任务 job | – | 文本快照 |
| `lrc_open_dashboard` | 按需启动/获取状态面板地址并打开默认浏览器（1.5.0） | `open?: boolean` | `{ ok, url, port, reused, opened }` |
| `lrc_plan_workflow` | 提交/校验**动态编排**的工作流（`steps` 由会话侧 AI 给出；不传 steps 不套固定模板，返回空工作流与动态编排边界），返回可行性、边界、闸门与下一步 | `goal`、`steps?`、`skipSmoke?` | `workflowId`、`nextStepId`、`gate`、`boundaries` |
| `lrc_acquire` | 申请独占能力（GPU 互斥组）；受最小量测试闸门约束 | `capability`、`workflowId`、`stepId`、`waitMs?` | `granted` / `suspended` / `blocked_by_running` / `insufficient_resources` / `smoke_required` / `unavailable` |
| `lrc_validate_commands` | **静态**校验已声明能力的 stop/start/run/smoke 命令（程序能否解析、脚本文件是否存在）；不执行任何命令 | `capabilities?` | `capabilities[].checks/ok/issues` |
| `lrc_delegate` | 委托插件后台执行步骤（停让位→运行→重启→唤醒；解决停本地模型断线）；`dryRun:true` 只预演 | `workflowId`、`stepId?`、`dryRun?` | `accepted`+`jobId` / `dry_run` / `smoke_required` / `no_run_command` / `needs_stop_command` |
| `lrc_release` | 释放租约并派发给等待者、自动唤醒 | `capability` 或 `sessionId` | `released`、`grants[].woken` |
| `lrc_update_workflow` | 更新步骤并动态调整后续计划 | `workflowId`、`stepId`、`status: done\|failed\|skipped\|pending`、`note?` | 新状态、下一步、边界 |
| `lrc_suspend_session` | 显式挂起并保存检查点 | `reason?`、`workflowId?`、`stepId?` | `checkpoint` |
| `lrc_resume_session` | 手动恢复挂起会话（阻塞解除时唤醒） | `sessionId?` / `workflowId?` | `resumed` / `still_blocked` |
| `lrc_pause_task` | 暂停正在执行/排队的委托任务：记录进度与最新检查点、结束进程树并释放显存/内存（不重启被停的本地模型）（1.8.0） | `jobId?`、`workflowId?`、`stepId?`、`reason?` | `paused` + `progress/checkpoint`（或 `already_paused`/`no_running_job`） |
| `lrc_resume_task` | 恢复已暂停任务：自动清理同组占用显存/内存的应用、校验资源后从最近检查点/state 续跑（1.8.0） | `jobId?`、`workflowId?`、`stepId?`、`reason?` | `resumed` + `strategy`(`state`/`weights`/`restart`/`custom`)/`progressBase`/`cleaned`（或 `insufficient_resources`/`cleanup_failed`/`busy`） |

工具的输出是**规范 JSON 值**（`{ text, data }`），`render` 把 `text` 给模型；`data` 给程序化调用（PTC / 诊断）使用。

## 典型流程

### 1. 本地模型想主题 → ComfyUI 出图

```
用户：用本地模型想一个主题再用 ComfyUI 出图
AI：先 lrc_declare_capabilities（若尚未声明）→ lrc_plan_workflow { goal }
    → lrc_acquire { capability: "local_llm", workflowId, stepId: "s1" } → granted
    → 执行（由会话或外部工具完成），lrc_update_workflow s1=done
    → lrc_release { capability: "local_llm" }  ← 让出 GPU
    → lrc_acquire { capability: "comfyui", workflowId, stepId: "s2" } → granted
    → 执行，lrc_update_workflow s2=done → lrc_release
```

### 2. 资源冲突：挂起 → 自动恢复

```
会话 A 持有 local_llm（1234 运行中）
会话 B：lrc_acquire { capability: "comfyui", workflowId: "wf-B", stepId: "s1" }
  → 返回 suspended（GPU 互斥组被 A 占用）；B 的检查点写入 state.json（工作流/当前步骤/已完成）
  → B 加入等待队列
会话 A：lrc_release { capability: "local_llm" }
  → 插件把租约授予 B，并向 B 的 Agent 注入恢复消息：
    「【本地资源调度台】资源已释放，请从上次挂起的进度继续执行。…继续步骤 s1 …」
  → B 被唤醒继续执行（若 B 的 Agent 不在线，则记录 wakeOk=false，恢复后调用 lrc_resume_session 手动续跑）
```

### 3. 工作流失败与边界

```
lrc_update_workflow { workflowId, stepId: "s2", status: "failed", note: "ComfyUI 显存不足" }
  → s2 标 failed；依赖它的下游标 blocked；workflow.boundaries 写入
    「步骤 s2「…」：执行失败 — ComfyUI 显存不足」「步骤 s3「…」：依赖步骤 s2 失败，已阻塞」
  → 修正后可 lrc_update_workflow { status: "pending" } 重试（下游复位）
```

不可行边界示例（缺能力 / 缺应用）：

```
步骤 s1「LoRA 训练（独占 GPU）」：能力 lora_training 已声明但未探测到应用位置：检查 appPath / 安装目录 / 端口，再重新探测
步骤 s2「ComfyUI 出图 / 高清修复（独占 GPU）」：未声明能力 comfyui：请用户声明（lrc_declare_capabilities）或将其加入插件配置 declaredCapabilities
```

### 4. 运行态审计与资源预检（1.1.0，覆盖 2026-12-28 真实事故）

**事故**：LoRA 训练（`train_only`，real）在 `s2_text` 加载 25 GiB 文本编码器时失败（`numpy._core._exceptions._ArrayMemoryError: Unable to allocate 125. MiB`）。此前 1234 的 Strata 被杀后又被 `serve.server`（supervisor）几秒内拉起，GPU/内存被重新占用导致 OOM；同时 dsh 会话本身依赖 1234，停掉后会话模型请求 `ECONNREFUSED`（本轮运行失败）。另一次 01:30 的失败是 `HF_HOME` 指向不存在的 `D:/ai/.cache/huggingface`（`PermissionError [WinError 5]`）。

**1.1.0 加的四道防线**（都在 `lib/engine.js` / `lib/workflow.js`）：

1. **授予前运行态审计**（`lrc_acquire`，`strictGroupAudit` 默认开）：不看租约表，直接探测同组其它**已声明**能力（端口 TCP / 健康 URL）。若 `local_llm` 的 1234 还在监听（ supervisor 复活）→ 返回 `blocked_by_running` 并列出 blockers + `supervisorHint`，**拒绝授予**，不会让你在租约空表上误以为资源已释放。
2. **资源预检**：可用 `os.freemem()` 小于能力要求（`lora_training` 默认 26000 MiB；`probeGpu: true` 时再查 `nvidia-smi` 显存）→ 返回 `insufficient_resources`，带 `need` / `have` 与边界。避免训练跑到第二步才 OOM。
3. **释放后复检**：`lrc_release` 后重新探测刚释放的能力；端口仍开放 → `stillRunning` 警告 + 「连同 supervisor 一起停」（`supervisorHint`）。释放 `local_llm`/`strata` 时额外提醒「若当前会话的模型就是 local_llm，停掉会让本会话断线——先 `lrc_suspend_session` 并在不依赖本地模型的会话/用户侧继续」。
4. **失败自动归类**：`lrc_update_workflow` 的 `failed` 按 `note` 归类为 `oom` / `connection` / `permission` / `missing_path`（或 `unknown`），把处置建议写进 `boundaries`（例如 OOM → 「确认同组其它能力（如 Strata 及其 supervisor）已真正停止…」）。
   另：`lrc_status` 每次先 `refreshHealth()` 实时探测，并显示「⚠ 在线但未被租约持有」的漂移（supervisor 自动拉起 / 外部启动），顶部系统提示节也写入 `blocked_by_running` / `insufficient_resources` / 「本地模型会话断线」三条规则。

对应返回值一览（`lrc_acquire` 新增两种 `status`）：

| status | 含义 | data 关键字段 |
| --- | --- | --- |
| `blocked_by_running` | 同组其它已声明能力仍在真实运行（端口开放），拒绝授予 | `blockers[{capability, port, evidence, supervisorHint}]`、`boundary` |
| `insufficient_resources` | 可用内存/显存低于该能力要求 | `need{ramMb, vramMb}`、`have{freeRamMb, gpuFreeMb}`、`boundary` |

### 5. 动态编排（不做固定模板）+ 最小量测试闸门（1.2.0）

会话侧 AI 根据用户需求与已登记能力自行拆解步骤，提交给 `lrc_plan_workflow`，**不是套固定模板**：

```
lrc_plan_workflow {
  goal: "角色 LoRA 复跑",
  steps: [
    { title: "冒烟：STEPS=2 试跑", capability: "lora_training", phase: "smoke",
      runCommand: ["bash", "run_local.sh"], runCwd: "C:/comfyui/lora-training",
      runEnv: { STEPS: "2", OUT_NAME: "lora-smoke" } },
    { title: "正式训练 STEPS=1000", capability: "lora_training", phase: "main",
      runCommand: ["bash", "run_local.sh"], runCwd: "C:/comfyui/lora-training",
      runEnv: { STEPS: "1000" } }
  ]
}
```

- 返回 `gate: { required, status, done, total }` 与 `nextStepId`；边界会指出未声明能力 / 未探测到应用 / 缺 smoke 步骤 / 依赖问题，AI 按此调整 `steps` 重新提交即可（每次生成新 `workflowId`）。
- **闸门**：默认必须至少有一个 `phase:"smoke"` 最小量测试步骤。smoke 全部 `done` 前：`nextStep` 只放行 smoke，`lrc_acquire` / `lrc_delegate` 对 main 步骤返回 `smoke_required`；smoke 标 `failed` → 闸门 `blocked`；无 smoke → `missing_smoke`；只有 `skipSmoke: true` 才跳过。
- 步骤级 `runCommand`/`runCwd`/`runEnv` 覆盖能力默认；smoke 步骤取命令的顺序：步骤 `runCommand` → 能力 `smokeCommand` → 能力 `runCommand`（并叠加 `smokeEnv` + 步骤 `runEnv`）。
- 最小量测试建议：训练用 `STEPS=2` 且 `OUT_NAME` 带 smoke 后缀（不污染正式产物）；出图用低步数/单张；推理用短 prompt。

### 6. 委托执行 `lrc_delegate`（解决"停掉本会话的模型 = 断线"）

当会话的模型本身就是 `local_llm`（Strata 1234）时，停它会让本会话 `ECONNREFUSED`（1.1.0 的 `blocked_by_running` 只能拦、不能替你执行）。`lrc_delegate` 把整个"让位 + 执行 + 恢复"交给插件在后台完成：

0. **先预演（可选但强烈建议）**：`lrc_delegate { workflowId, dryRun: true }` 只做前置检查与命令静态校验，返回将停让位的能力、将执行的命令、`missingStopCommand`/`missingStartCommand` 与每条命令的解析问题——不创建任务、不改租约、不执行任何命令；`lrc_validate_commands` 则只检查已声明能力的命令能否解析。**绝不要为了验证脚本在会话里手工实跑 stop/start 命令**（会立刻让本会话 `ECONNREFUSED`）。
1. 调用 `lrc_delegate { workflowId }` → 立即返回 `accepted` + `jobId`，提示"本轮回复后结束，不要再调工具"；
2. **等 Agent 真正空闲才动手**（1.6.0）：插件监听 `agent/status`（`idle` 即本轮与排队轮次都结束、没有在途模型请求）与 `session/event` 的 `turn/end`；`delegate.fallbackMs`（默认 3s）到点后若 Agent 仍 `running`（模型还在生成最终回复），不会停模型，而是每 `busyPollMs`（默认 1s）复查 `agent.status`，直到 `idle`（或超过 `maxBusyWaitSec` 默认 180s 强制放行）。开始后：
   停同组仍在运行的能力（`stopCommand`）→ 等端口关闭 → 授租约 → 跑步骤 `runCommand`（或 `smokeCommand`）→ 释放 → `startCommand` 重启被停能力并等就绪 → `agent.steer` 注入「委托任务已结束」恢复消息；
3. 唤醒消息带 jobId / 退出码 / 日志路径（`<dataDir>/jobs/<jobId>.run.log`）/ stops / restarts，并提示：smoke 步骤核对后 `lrc_update_workflow done` 解锁 main，main 完成后 `lrc_update_workflow`（租约已随任务结束自动释放，无需再 `lrc_release`）。
   - **会话标识**：`lrc_*` 的 `sessionId` 由宿主解析（`exec.agent.id`，忽略 `"current"`/`"unknown"` 之类占位符；显式传入的 `sessionId` 只有在真实在线时才采用）。
   - **失败自愈**：委托 job 失败时自动把步骤标 `failed`（note 写「退出码 + 日志末行」）并阻塞下游，不再残留 `running`；重试用 `lrc_update_workflow { status: "pending" }`。
4. 边界：只执行声明里的 `runCommand`/`stopCommand`/`startCommand`（**不执行模型随口给的 shell**）；未配 `runCommand` → `no_run_command`；阻塞能力未配 `stopCommand` → `needs_stop_command`；无 `startCommand` 时不会自动恢复引擎（唤醒会失败并记录 `wakeOk=false`）；超时由各 `...TimeoutSec` 控制。

### 7. 状态面板（dashboard；1.3.0 引入，1.4.0 重做界面，1.5.0 改按需启动）——「任务断没断、进行到哪」一眼可见

状态面板在 `http://127.0.0.1:8790/`（被占用自动 +1；除 1.8.0 新增的暂停/恢复两个控制外，其余只读），页面每 1.5s 自动刷新。**默认 `enabled: 'auto'`**：**重启 dsh 时一律不启动面板、不弹浏览器**（不看历史 state，18:49 失败遗留那种“s1 停在 running、s2/s3 pending”的陈旧工作流不算活动）；只有**本进程内**发生任务状态变化（`lrc_plan_workflow` / `lrc_acquire` / `lrc_delegate` / `lrc_update_workflow` 等）且处于活动状态（运行/排队 job、租约、等待队列、挂起会话，或 30 分钟内有更新且 `ready`、下一步 `pending` 的工作流）才启动并打开一次浏览器；会话里也可随时说「打开状态面板」让 AI 调 `lrc_open_dashboard`。按「先结论、再进度、后细节」排布：

1. **顶部结论横幅**（颜色随状态）：左上角状态点 + 一句话说清现在在做什么，例如「**第 3/3 步「s3 LoRA 网络训练」：进度 164/1000 步（16.4%），约 7.9 秒/步，预计 16:58 完成**」；下方是当前步骤进度条、`loss`、日志更新时间；再下面是「进度正常 / 留意」类提示。
2. **任务进度（步骤卡片）**：横向卡片（① 冒烟测试 已完成 → ② 文本编码缓存 已完成 → ③ 正式训练 进行中），每张卡有状态色、序号、能力与阶段、可折叠「详情」（原 note）；底部显示「最小量测试闸门：已通过（1/1）」。
3. **现在正在做什么**：运行中任务的实时日志（`<dataDir>/jobs/<jobId>.run.log` 尾部 + 训练进度行）。
4. **执行记录**：最近委托逐条（时间 / 成功·失败·进行中徽标 / 步骤 / 退出码与耗时 / 失败原因）。
5. **电脑资源**：内存、显存、GPU 利用率三条进度条；**本地应用**：各能力实时端口状态（运行中 / 未监听）。
6. 判定文案：`running` 正常推进中、`paused` 已暂停（1.8.0）、`waiting` 等待继续、`stalled` 可能中断了、`failed` 出错了、`blocked` 卡住了、`done` 全部完成、`idle` 空闲。
7. **暂停 / 恢复按钮（1.8.0）**：运行中顶部显示「暂停任务（释放占用资源）」，点击后结束任务进程树并释放租约、记录进度与检查点（**不重启**被停的本地模型），面板转入「已暂停」并显示检查点与恢复说明；点击「恢复任务（清理后继续）」会先自动清理同组占用显存/内存的应用（有 `stopCommand` 用；ComfyUI 等未配 `stopCommand` 的按声明端口找 PID 结束进程树）并校验内存/显存，再从检查点续跑（见下）。

**训练进度怎么来的（通用活动探测，只读）**：对运行中的委托任务，读取工作目录 `job.cwd` 下 `logs/` 的最新 `*.log` 尾部，解析 tqdm 进度行（`56/1000 [07:39<2:11:23, 8.35s/it, avr_loss=6.49]` → 当前/总步数、速度、ETA、loss），并从 `logs/progress.txt` 取当前阶段；同时记录日志多久前更新（>3 分钟会在提示里标「留意」）。目录不存在或解析不到进度时回退读取插件捕获的 `<dataDir>/jobs/<jobId>.run.log` 尾部并解析 tqdm 行（1.7.0 起真正解析进进度条/ETA/loss；此前仅当 cwd/logs 存在才解析），同时按该日志 mtime 判断新鲜度。

- 配置（`cordis.patch.yml` 已显式写出默认值）：`dashboard.enabled: 'auto'`（默认，按需）| `true`（常开）| `false`（禁用，`lrc_open_dashboard` 也返回「已禁用」）；`dashboard.autoOpen: false` 不自动弹浏览器（只起服务）；`dashboard.port` 改首选端口；`dashboard.reuseExisting` 默认 **true**：目标端口已有本插件面板则复用（不再顺延端口/重复弹窗；多 dsh 进程要各自状态时才设 false）；`dashboard.activeWindowMin` 活跃窗口（默认 30 分钟）。面板启动后到 dsh 退出前一直保留（不因任务结束自动关）。
- **什么时候会主动弹出浏览器（1.6.2，1.8.2 收紧）**：仅当会话正在使用插件——5 秒内调用过任意 `lrc_*` 工具（编排/调度/更新/暂停/恢复/显式 `lrc_open_dashboard` 等）或存在真正运行/排队中的任务/租约——且任务活跃时才弹一次；启动初始化、其它会话普通对话、仅存在 paused 任务、陈旧/残留工作流都**不弹窗**（有 paused 任务时启动只静默起服务，不弹窗）；此前用 `lrc_open_dashboard{open:false}` 静默起过面板也会在此时补弹；同一进程不重复弹。无头/测试环境可设 `LRC_NO_BROWSER_OPEN=1` 禁止拉浏览器。
- **暂停/恢复机制（1.8.0）**：暂停时无法冻结进程（GPU 进程不结束就不会释放显存），所以暂停 = 记录 tqdm 进度 + 发现最近检查点（权重 `.safetensors` 读头部 `ss_steps/ss_epoch` 并校验完整性；accelerate state 目录校验 `model.safetensors`）→ 结束整个进程树 → 释放租约、保留 `restoreCaps`（如 Strata）但不重启 → job/step/workflow 标 `paused`。恢复 = 清理同组占用（`stopCommand` 或按声明端口 `taskkill /T /F`）→ 内存/显存校验（最多重试等待释放，不足报 `insufficient_resources`）→ 生成恢复命令：权重检查点加 `--network_weights`，state 检查点加 `--resume`，移除 `--max_train_epochs` 并换算剩余 `--max_train_steps`（musubi `--resume` 不跳过已完成步数）；无检查点/非训练命令=从头重跑该步骤并明确提示；续跑完成后恢复 `restoreCaps`（如 Strata）并唤醒会话；面板进度按 `progressBase + 本次本地进度` 显示。**恢复精度取决于检查点间隔**：musubi-tuner 默认自动补 `--save_every_n_steps 20 --save_last_n_steps 1`（约 ≤20 步回退）；带 `--save_state` 时优先 state 续跑（保留优化器），权重续跑会重置优化器状态与数据顺序。**ai-toolkit（`run.py <config.yaml>`）1.10.4 起原生续跑**：插件只读解析 YAML 的 `config.name`/`training_folder`/`steps`，从 `output/<name>/` 发现 `_000000600.safetensors` + `optimizer.pt`（`training_info.step`），恢复时保持命令与目录不变，由 ai-toolkit 自己加载最新检查点和优化器从该步继续（暂停点与检查点之间未保存的步数仍会回退到最近检查点）。
- 预览（不改源数据）：`node test/dashboard-preview.mjs 8795` 把真实 `state.json/registry.json/jobs/` 复制到临时目录起面板，适合任务进行中随时看。
- 进程退出后面板 URL 即不可用（由插件进程提供）；想长期回看历史读 `state.json`。CI/端到端用 `LRC_NO_DASHBOARD=1` 或 `dashboard: { enabled: false }`。

## 数据文件（`dataDir`）

| 文件 | 内容 |
| --- | --- |
| `registry.json` | 已声明能力：`declared`、`appPath`、`port`、`healthUrl`、`probe: { found, healthy, evidence[], checkedAt }`、`updatedAt` |
| `state.json` | `leases`（互斥组 → 持有者）、`waiters`（等待队列）、`workflows`（步骤/状态/边界）、`sessions`（挂起状态与检查点、唤醒结果）、`jobs`（委托任务） |
| `dashboard.json` | 1.3.0 状态面板元信息：`{ url, port, pid, version, startedAt, heartbeatAt }`（由当前进程每 30s 更新） |

默认位置：`$DSH_HOME/data/dsh-local-resource-console/`（未设置 `DSH_HOME` 时是 `~/.dsh/data/dsh-local-resource-console/`）。

## 会话生命周期接入

- **初始化**：插件 `apply()` 启动时异步执行 `declareFromConfig()`（探测并登记 `declaredCapabilities`）。
- **新会话**：监听 `agent/created` → 只做能力探测/登记，**默认不再向会话注入任何可见消息**（1.10.0：此前每条新会话都会以用户气泡出现一条「本地资源调度台已就绪」摘要，会打扰在 dsh 里的其它工作）。能力清单、使用规则与面板 URL 由系统提示节 `policyText` 提供（`ctx.systemPrompt.section()`，不进对话历史，模型可见）。确有需要时显式配置 `injectCapabilitySummary: true`：仅在 `payload.source === 'startup'`（真正的新会话）用 `agent.inject()` 注入一次；`resume`/`compact` 等不会注入。
- **模型知道要用调度台**：通过 `ctx.systemPrompt.section()` 注册 `local-resource-console:policy`（动态列出已登记能力、使用规则、**会话隔离规则**与**状态面板 URL**——系统提示不进会话历史，所以新/旧会话里模型都能看到，而不必塞一条用户消息），外加每个工具的 `description`。
- **会话隔离（1.10.0）**：工作流绑定创建它的会话（记录 `rootSessionId`；子智能体与其根会话属于同一任务作用域，其它会话完全隔离）。`lrc_status` 只显示本会话的工作流/任务/挂起/租约，其它会话只显示占用概况；`lrc_update_workflow`/`lrc_delegate`/`lrc_acquire(workflowId)`/`lrc_pause_task`/`lrc_resume_task`/`lrc_resume_session` 对其它会话的对象返回 `wrong_session`；`lrc_release` 只能释放本会话持有的租约。资源租约/等待队列仍全局互斥串行。
- **恢复唤醒**：`ctx.agents.get(sessionId)` → 依次尝试 `agent.steer(message)`、`agent.followup(message)`；消息带 `id / role: 'user' / content:[{type:'text',text}] / source:{kind:'user'}`。

## 测试

```bat
cd C:\path\to\dsh-local-resource-console
node test/selfcheck.mjs     :: 结构自检（文件、manifest、导出）
node test/selftest.mjs      :: mock 宿主全流程单测（178 项：声明/探测/登记、工作流与边界、互斥、挂起/唤醒、动态调整；1.1.0 运行态审计、资源预检、释放复检、失败分类、status 漂移；1.2.0 delegate 闭环、动态编排、smoke 闸门；1.2.1 delegate dryRun 预演、命令静态校验、残留 running 步骤提示、status 等待队列行修复；1.3.0 状态面板；1.3.1 liveTail/实时端口；1.4.0 训练进度解析；1.4.1 仅 startup 注入/旧会话不打扰、离线 prober 隔离；1.5.0 面板按需启动；1.6.0 等 Agent idle 再停模型、sessionId 占位符纠正、委托失败自动标 failed；1.6.1 启动不自动开面板、陈旧工作流不算活动；1.6.2 任务开始时主动弹浏览器、静默启动后补弹且不重复；1.6.3 概览只按当前活动工作流判定、旧失败/残留不污染；1.6.4 端口已有面板默认复用、测试全程禁弹浏览器；1.7.0 根因提取与新分类、run.log 进度回退、完成态判定、ping startedAt、重复委托拒绝、失败根因写回、启动自愈、跨版本不复用；1.8.0 暂停/恢复：检查点发现与校验、参数追加、--resume 预算修正、续跑规划、暂停全流程/概览 paused/控制端点、恢复自动清理（stopCommand 与端口结束进程树）、续跑落地与重开 local_llm；1.8.1 启动时已有 paused 任务也启动面板；1.8.2 收紧为启动永不弹窗（paused 仅静默起服务）且仅会话真正调用 lrc_* 工具/有运行中任务时才唤起界面；1.8.3 子智能体委托安静窗口、全局 Agent 空闲检查、唤醒优先根会话、ComfyUI 校验错误分类；1.10.1 任务结束默认非唤醒式通知；1.10.2 默认完全静默；1.10.3 成功结束默认 steer 唤醒继续、失败结束静默不自动重试；1.9.0 通用化：无固定流程模板、自定义能力 id 可声明/编排、内置模板无本机路径/阈值、策略/文案不含特定软件名；1.9.1 _spawnStage 不再被后台孙进程持有 stdio 拖死（600ms 收尾）、重启失败自动重试 restoreRetries；1.9.2 面板活动工作流不再被历史 paused 盖住，步骤 job 已成功但未标 done 时给出 waiting 提示；1.9.3 超时强杀保留 timedOut 标记/明确超时错误，避免多等一轮且不误报退出码；1.10.0 默认不再向新会话注入可见消息、编排/任务按会话 id 隔离（status 只显示本会话、跨会话 update/delegate/acquire 返回 wrong_session、跨会话 release/pause/resume 拒绝、子智能体与根会话共享作用域）；1.10.1 任务结束默认非唤醒式 inject 通知（不自动开启新一轮）、通知文案去指令化、系统提示加“用户当前明确指令”约束；1.10.2 任务结束默认完全静默；1.10.3 成功结束默认 steer 唤醒继续已授权流程、失败结束静默不自动重试，面板不再把“job 成功待标 done”误报为中断；1.10.4 ai-toolkit 配置驱动原生续跑（检查点/optimizer 元数据发现）、恢复前重新发现检查点、恢复任务延迟到 Agent 空闲后启动；1.10.5 恢复首步 `600/6000 [00:00<?, ?it/s]`（`?` 速率/ETA）解析不回退旧进度行、不编造速率/ETA；1.10.6 被停能力重启后仍未就绪时成功通知降级 `inject`（不 steer 避免 ECONNREFUSED）、规则 7.1 强化禁止任何理由手工启停会话依赖服务（含 os error 1455 改走 `lrc_delegate`）；1.10.7 规则 7.3 禁止用控制台/切换脚本、HTTP 卸载端点或后台脚本手工改变资源占用（改走 lrc_delegate）；1.10.8 bash 解析跳过 WSL 启动器（WindowsApps/System32 bash.exe）并支持插件 `config.bashPath`，失败结束默认也 steer 唤醒会话（失败文案附根因/建议/日志，仅首次可修复时重试一次，否则汇报等待）；1.10.9 恢复被停能力前先执行步骤能力的 `stopCommand` 释放其占用的显存/内存（`keepAfterTask:true` 可保留常驻））
node test/e2e-dsh.mjs       :: 真实 dsh + 独立 DSH_HOME 沙箱 + mock LLM（不占 GPU、不碰 ~/.dsh）
node test/mock-llm.mjs 8791 :: 只起 mock LLM 供手工调试
```

`test/e2e-dsh.mjs` 做了什么：
1. 在 `test-home/` 下准备独立 `DSH_HOME` 的 headless profile（复制 `~/.dsh/profiles/headless` 的配置文本，`@deepseek-ai` 包目录只做 junction 引用；`dsh plugin --profile headless add .` 安装本插件），**不修改 `~/.dsh`**；
2. 在 `8791` 起一个 OpenAI 兼容 mock LLM（首轮返回 `lrc_status` 工具调用，收到结果后返回最终文本）；
3. 以 `DSH_HOME=test-home` 运行 `dsh --profile headless --patch test/e2e-mock.patch.yml "请查询本地资源调度台状态并汇报"`；
4. 断言：会话 exit 0、输出 `MOCK_FINAL: 已调用 lrc_status 并收到结果`、日志无加载/重复注册告警、`test-home/data/.../registry.json` 已由初始化探测写入 `local_llm` 与 `comfyui` 的应用位置。

> 实测结果（1.10.10，2027-01-01）：selfcheck **25/25**；selftest **178/178**；e2e-dsh **7/7**（使用隔离的 test-home 与自建临时能力目录，不依赖本机任何应用路径）。

## 边界与已知限制（如实）

1. **不接管进程生命周期**：插件只做「能力登记 + 互斥租约 + 工作流 + 挂起恢复」，只执行你在能力声明里配置的 `stopCommand`/`startCommand`/`runCommand`/`smokeCommand`，不会凭空启停任何软件或杀无关用户进程。
2. **互斥粒度是「组」不是显存字节**：同一 `group: gpu` 的能力互斥；不按显存占用做精确预算（`vramMb` 仅登记展示）。1.1.0 的预检只比较「空闲内存/显存 vs 能力要求」，不对显存做分配级控制；默认只查物理内存（`probeGpu: true` 才查 `nvidia-smi` 显存）。审计只看端口/健康是否开放，不枚举进程；停 supervisor（如 `serve.server`）仍需会话侧执行。
3. **唤醒依赖宿主 Agent 在线**：`agent.steer/followup` 对已关闭/未加载的会话会失败（记录 `wakeOk=false`）；重开会话后用 `lrc_resume_session` 恢复。若会话的本地模型（1234）已被关闭，`steer` 消息会留在会话收件箱，待模型恢复后处理。
4. **注入消息的 `source.kind` 用 `'user'`**：避免未声明的 source kind 被宿主 UI/校验拒绝；消息文本带「本地资源调度台」标记。
5. **工作流由会话侧 AI 动态编排**：插件不内置固定流程/固定软件模板，也不按目标关键词推断软件；`lrc_plan_workflow` 需要 AI 给出 `steps`（缺省时返回空工作流与动态编排边界）。
6. **dsh 版本**：在 0.1.5-rc.1 上实测；`inject = ['tools','agents','systemPrompt']` 是必需的（Cordis 未注入访问 `ctx.systemPrompt` 会直接报错）。若宿主升级后 API 变更，先看 `--dump-config` 与启动日志。
7. **不计费/不联网**：所有探测都面向 `127.0.0.1` 与本地路径。
8. **委托执行（1.2.0/1.2.1/1.6.0）的边界**：job 的终态（`succeeded`/`failed`）在重启与唤醒都完成后才写入，`succeeded` 时 `restarts`/`wakeOk` 已就绪；命令校验只做静态解析（程序在 PATH/路径中、脚本文件存在），不校验脚本内容与权限；只执行能力/步骤声明里的命令（`stopCommand`/`startCommand`/`runCommand`/`smokeCommand`），agent 无法让插件执行任意 shell；`runCommand` 运行在插件的 dsh 进程下（`windowsHide`、无 shell、日志落 `jobs/`），超时由 `runTimeoutSec` 控制；`stopCommand`/`startCommand` 需按本机实际填，插件不内置任何具体软件的启停脚本。1.6.0 起 `lrc_delegate` 用 `agent/status`（idle）+ `agent.status` 轮询判断会话是否仍有在途模型请求，`idle` 才停模型；若宿主不提供这两者（`agent.status` 缺省），退回旧行为（`fallbackMs` 后开始）——调用后仍应立即结束本轮、不要再发消息或调工具。
9. **状态面板的边界**：除 1.8.0 新增的「暂停任务 / 恢复任务」两个控制（`POST /api/pause|resume`，仅 127.0.0.1）外只读；暂停会结束委托任务进程树并释放租约（恢复精度受检查点间隔限制，详见「暂停/恢复机制」）；页面依赖本 dsh 进程存活，进程退出后 URL 失效；GPU 采样是可选的 `nvidia-smi` 调用（无 NVIDIA 卡/驱动时该项留空）；判定是规则式的（依据 job/lease/workflow 状态与时间阈值），只用于提示「断没断」，最终处置仍由会话里的 lrc_* 工具完成；默认 `enabled: 'auto'`：重启不启动不弹窗、仅本进程开始任务时启动（`enabled: true` 常开；`autoOpen: false` 启动时不弹浏览器；`activeWindowMin` 控制“近期”）。

## 目录结构

```
dsh-local-resource-console/
  package.json          manifest（dsh.bundle.patch 指向 cordis.patch.yml）
  cordis.patch.yml      bundle 层：insert local-resource-console + 示例配置/默认探测候选
  lib/
    index.js            插件入口：apply(ctx, config)；工具注册、系统提示、agent/created 注入、唤醒实现
    engine.js           ResourceConsole：声明/探测/登记、租约与等待队列、挂起/恢复、状态文本、运行态审计与资源预检
    registry.js         能力内置定义（含 requiredFreeRamMb / requiredFreeVramMb / supervisorHint）、别名归一、探测、登记合并
    workflow.js         目标 → 能力依赖 → 步骤/可行性/边界；更新与重排；失败归类 classifyFailure
    resume.js           1.8.0 检查点发现/校验、--resume 预算修正、检查点参数追加、恢复命令规划（token 数组 + bash -lc 字符串）
    tools.js            13 个 lrc_* 工具定义（原始 JSON Schema，零依赖）
    dashboard.js        1.3.0 状态面板（1.8.0 增加暂停/恢复按钮与 POST /api/pause|resume）：本地 HTTP 仪表盘（/、/api/overview、/api/ping）、概览判定、自动打开浏览器
    store.js            JSON 原子读写与 dataDir 解析
  docs/
    AI_INSTALL_AUTOMATION.md  给另一个 AI 的「沙盒验证 → 安装 → 核对」任务正文
  test/
    selfcheck.mjs       结构自检
    selftest.mjs        mock 宿主全流程自测（178 项）
    dashboard-preview.mjs  用真实 state 副本起预览面板（不修改源数据）
    e2e-dsh.mjs         真实 dsh + 独立 DSH_HOME + mock LLM 端到端
    mock-llm.mjs        OpenAI 兼容 mock LLM（可独立运行）
    e2e-mock.patch.yml  把 headless 默认模型指向 mock LLM 的 provider patch
  test-home/            e2e 生成的独立 DSH_HOME（含已安装本插件的 headless profile、registry.json、日志）
  CHANGELOG.md
  LICENSE
```

## 与既有 `local GPU orchestrator` 的关系

`C:/path/to/local-gpu-orchestrator`（既有可视调度台）是完整的**独立程序**（HTTP API + 前端 + SQLite + 真实引擎启停）；本插件是运行在 dsh 会话内的**轻量协调层**，专注「会话侧声明→登记→调用→互斥/挂起恢复→工作流」，不依赖也不修改前者。两者可并存：插件负责会话内决策与互斥，重型执行可交给既有调度台或会话内工具。
