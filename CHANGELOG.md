# Changelog

## 1.10.10 - 2027-01-01

修复「代码已更新但 dsh 仍按旧版本运行、用户误以为修复没生效」的可观测性问题（1.10.5~1.10.9 每次发布都要口头提醒重启 dsh，面板本身没有任何提示）：

- `lib/dashboard.js`：`collectOverview` 新增 `diskVersion` 参数与 `versionOutdated` 判定；`/api/ping` 与 `/api/overview` 返回 `diskVersion`（每次读取磁盘 `package.json`，反映最新代码）；版本滞后时在提示区**首条**写明「插件代码已更新到 vX，但当前 dsh 进程加载的仍是 vY：插件在 dsh 启动时加载、不会热更新，请重启 dsh 后再验证新版本行为」，面板徽章同步变为 `vY（磁盘 vX，重启 dsh 生效）`。
- 不改变任何编排/启停行为：纯展示层，重启 dsh 后运行版本与磁盘版本一致，`versionOutdated` 自动为 false、提示消失。
- 测试新增 3 条断言（ping 返回磁盘版本、版本一致时未过期、版本滞后时提示重启 dsh）；`selftest 178/178`、`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.10.9 - 2027-01-01

修复用户反馈「本地模型推理变慢（约 11.7 tok/s）」：查 Strata 引擎日志（`C:\Users\QQ\AppData\Local\Strata\launch\ud-q4_k_xl-256k.engine.log`）与插件 state/面板：

- 15:00 起 Strata 生成仅 11.7 tok/s：`decode expert cache hit rate: 0.0% (0 hits / 266805 lookups)`、`resident RAM: 12.18 GiB of experts in RAM, 0 exchanged with the VRAM tier, 273069 blob reads from the file`（专家大量从磁盘 GGUF 读）；正常应为 ~99.6% 命中（12-31 日志）。
- 根因是**编排收尾没有释放步骤能力**：14:52:58–14:54:42 的 s2 委托（comfyui，`i2i_delegate_run.sh` 内 `comfyui_console.ps1 start` 启动常驻 ComfyUI）结束时，插件只「重启被停的 local_llm」（stops/restarts 均正常），没有停掉 ComfyUI（8188 仍在监听，占约 4.5GB 内存 + 显存）；两者同组 gpu 却并存（1234 与 8188 同时开）→ local_llm 重启时可用内存紧张，expert RAM 池只分到 12.18 GiB → 0% 命中、读磁盘专家，速度掉到约 1/5。
- 修复：
  - **`lib/engine.js` 恢复阶段先释放步骤能力**：`restoreList` 非空（要重启被停能力）且 `delegate.stopStepCapBeforeRestore !== false` 时，在重启前对 `job.capability`（本任务步骤能力）——若与 restore 能力同组、当前仍在运行（端口探测）、配置了 `stopCommand` 且未声明 `keepAfterTask: true`——执行 stopCommand 并等端口关闭，记录 `job.released`；未释放成功写 warning。释放显存/内存后再重启本地模型。
  - 本机 dsh profile 给 `comfyui` 补 `stopCommand`（`comfyui_console.ps1 stop`，只停 ComfyUI）；下次 s2 完成会先停 ComfyUI 再重启 local_llm。
  - `cordis.patch.yml` 注释补充 `stopStepCapBeforeRestore` / `keepAfterTask` 说明。
- 测试：新增 1.10.9 回归（local_llm 运行中被停让位→任务运行 svc_step 拉起 7788→结束时断言先执行 svc_step.stopCommand（released.ok=true）、再重启 svc_local healthy）；`selftest 175/175`、`selfcheck 25/25`、`e2e-dsh 7/7`。
- 现场：已手动停掉旧 Strata（12.18GiB 池）与残留 ComfyUI，待内存空闲后重启 Strata 让 expert RAM 池恢复（约 40s 就绪）；当前 dsh 进程仍是 1.10.8，需重启加载 1.10.9 后同类任务结束才会自动释放 ComfyUI。


## 1.10.8 - 2027-01-01

修复用户反馈：面板显示「步骤 s2 退出码 1（runCommand 退出码 1）」且**失败后会话没有继续**。查 `wf-mycma8zk-tess` / `job-mycmayi7-bh6`（s2，comfyui，runCommand `["bash",".../i2i_delegate_run.sh"]`）：

1. **bash 解析命中了 WSL 启动器**（失败根因，插件 bug）：`job.run.log` 只有 `wsl: … <3>WSL (12 - Relay) ERROR: CreateProcessCommon:818: execvpe(/bin/bash) failed: No such file or directory`——不是脚本缺失。`_cmdArray` 解析 `'bash'` 时用 `_whichSync('bash')` 取 PATH 里第一个 bash，命中 dsh 进程 PATH 中的 `WindowsApps\bash.exe`（WSL 启动器，本机未装 WSL 发行版），而本机 Git Bash 在 `D:\Program Files\Git\bin\bash.exe`（旧逻辑只查 `C:\Program Files`、`LOCALAPPDATA\Programs`，查不到即回退）。
2. **失败结束默认静默**（1.10.3 起为防自动重试）：失败后不唤醒会话，AI 不知道失败 → 用户感觉「失败了也没有继续」。

修复/优化：

- **`lib/engine.js` bash 解析**：新增 `_isWslBash`（识别 `WindowsApps\bash.exe`、`Windows\System32|SysWOW64\bash.exe`）；`_cmdArray('bash')` 顺序改为 `LRC_BASH_PATH` → 插件配置 `bashPath` →（win32）PATH 中非 WSL 的 `bash.exe` → 由 PATH 的 `git.exe` 推断 Git 根目录 → `Program Files / ProgramFiles(x86) / LOCALAPPDATA\Programs / scoop / 各磁盘 Program Files\Git` → `_whichSync` 非 WSL bash；`_checkCommand` 若解析到 WSL 启动器会给出明确提示（配置 `bashPath`/`LRC_BASH_PATH` 或改 python/powershell）。本机 profile 已配置 `bashPath: D:/Program Files/Git/bin/bash.exe`。
- **失败默认也唤醒会话**：通知默认 `wakeOnFinish:'always'`（成功/失败都 steer 唤醒）；失败通知含退出码、失败原因/失败类型/建议/日志路径，文案指示：「先定位根因；属命令/路径/环境等可明确修复问题且用户此前已要求跑通该流程时，修复后 `lrc_update_workflow` 标 pending 并重新 `lrc_delegate` 重试一次（同一失败不要反复自动重试）；根因不明/已重试过/用户要求等待时汇报并等待。可显式 `wakeOnFinish:'success'`（仅成功唤醒、失败静默，1.10.3 旧默认）或 `'never'`/false（全静默）；`injectOnFinish:true` 只注入不唤醒。
- 系统提示规则 8/10 同步更新（失败默认唤醒；首次失败在修好明确根因后可重试一次）；默认配置模板 `cordis.patch.yml` 注释更新并加 `bashPath` 说明。
- 测试：新增 1.10.8 断言——`_cmdArray` 跳过 PATH 中伪造的 WindowsApps bash、解析到非 WSL bash、规则 8 含失败默认唤醒、默认失败 wake（文案含「重试一次/不要反复自动重试」）、显式 `wakeOnFinish:'success'` 失败静默；`selftest 174/174`、`selfcheck 25/25`、`e2e-dsh 7/7`。
- 现场：插件已按 restore 重启 local_llm（`1234` healthy）；ComfyUI `8188` 未监听（s2 尚未跑成功）。重启 dsh 加载 1.10.8 后，在会话里让 AI 将 s2 标 pending 重新 `lrc_delegate` 即可用 Git Bash 跑 `i2i_delegate_run.sh`；不重启也可让 AI 把 s2 的 runCommand 换成 python/powershell 包装立即重试。


## 1.10.7 - 2027-01-01

修复用户反馈：14:12 正在做的 i2i 出图任务**没有调用本地资源调度台编排**，且会话中途停止（`400 invalid_request_error: the picture reader is not running`）。查会话日志 turn 215/216 与自写脚本：

- AI 全程用 `ops_bash` 直接跑 `lora训练学习/_tools/run_i2i_test.sh`：`comfyui_console.ps1 start|to-llm` 起停 ComfyUI/Strata + `curl /unload?wait=1` 卸载 Strata 显存 → 跑图 → `to-llm` 重启模型引擎，**完全没有调用 `lrc_*` 调度台**（无 lrc_plan_workflow / lrc_delegate / 租约；面板仍是上个 v11 工作流 done）。
- turn 215 step 48 `read_image(char_00001_.png)` 后，下一次模型请求（带图）正好撞上后台脚本 /unload / to-llm 重启 Strata 的空窗（读图组件被卸载）→ 400 `the picture reader is not running` → 本轮失败（会话停止）。14:12:46 engine 已由 to-llm 重启（strata-vision tower 加载）、14:13:04 后台任务结束注入触发 turn 216 → 会话已自动继续（14:14 在修 SaveImageAdvanced 的 `format` 校验）。

修复/加固：

- **系统提示新增规则 7.3（`lib/index.js`，通用措辞不绑定软件）**：需要切换本地资源占用（停/启某能力腾显存或内存、或运行占用 GPU 的步骤）时**只能**用 `lrc_plan_workflow` + `lrc_delegate` 委托；**禁止**在 `ops_bash` / 自写脚本 / 后台任务里直接调用各能力自带的控制台/切换脚本、HTTP 卸载端点、启停脚本等手工改变资源状态（即使脚本里附带“跑完切回模型”）；需要跑图/采样/训练等占用资源的脚本时，把脚本本身作为对应能力步骤的 `runCommand` 交给 lrc_delegate（插件停/启本地模型、等 Agent 空闲后再跑），不要把“先卸载模型再跑、跑完重启模型”的切换逻辑写进自写脚本。
- 测试：新增 7.3 规则存在性与通用性断言（policy 仍不含特定软件名）；`selftest 170/170`、`selfcheck 25/25`、`e2e-dsh 7/7`。
- 提示：1.10.5 / 1.10.6 / 1.10.7 都需重启 dsh 才加载（当前 dsh 仍是 1.10.4）；等会话当前回合结束/空闲后再重启。也可在会话里明确要求把 i2i 流程改用 lrc 编排（能力 comfyui 步骤 `runCommand = python i2i_api_run.py`）。


## 1.10.6 - 2027-01-01

修复用户反馈「再次失败、还是没修复好」：2027-01-01 11:28–11:44 会话连续两次 `ECONNREFUSED`（本轮运行失败 + 后台任务状态更新触发的下一轮又失败）。查会话日志（`session-a5337ec4` turn 203 + 各进程/日志）：s4 拼表成功（27 份，`ab_000800..006000.jpg`）后，AI 想补齐缺的 3 档 B 图（200/400/600 步，`cmp_v11_ab.py regen`），未走调度台、用 `ops_bash` 直接跑补采 → 加载 Krea2 时 `OSError: 页面文件太小，无法完成操作 (os error 1455)`（Strata 本地模型常驻约 46.84 GiB commit + ai-toolkit 加载模型争 commit memory，不是显存 OOM）；随后 AI 自行起后台脚本 `stop_strata.ps1 → regen → start_strata.ps1`，Strata 被停后它自己的本地模型请求立刻 `ECONNREFUSED` ×5，本轮失败；后台任务状态更新注入又触发新一轮模型请求再次失败；后台补采三档（每档约 40+ 分钟）期间 Strata 一直关着。

修复/加固：

- **系统提示规则 7.1 强化（`lib/index.js`）**：明确**无论什么理由**（释放显存/内存、页面文件不足 / os error 1455、排查故障、验证脚本、加速加载等），都不在会话里手工执行 stopCommand/startCommand、`stop_*.ps1 / start_*.ps1` 之类的启停脚本、或任何会停止/重启本会话依赖服务的命令（包括通过 bash / ops_bash 起后台脚本）；需要该服务让位（1455 / 显存内存不足）时改用 `lrc_delegate` 委托插件在安全时机停让位能力、跑完自动重启；已误停则先用该能力声明的 `startCommand` 恢复正常再继续。
- **被停能力重启后仍未就绪 → 成功通知降级为 `inject`（`lib/engine.js`）**：任务结束恢复阶段 (`restoreCaps`) 若最后一次重启结果 `healthy===false`，不再用 steer 唤醒会话（模型服务没就绪时 steer 必然让会话请求 `ECONNREFUSED`），降级为非唤醒式 `inject` 并写 warning「被停能力 X 重启后未就绪，已将结束通知改为非唤醒式注入」。
- **测试**：新增 1.10.6 回归（`svc_local` 的 `startCommand` 永远 exit 1 → job succeeded、`wakeMode='inject'`、steered=0 / injected=1、warning 含「非唤醒式注入」）；`selftest 169/169`、`selfcheck 25/25`。
- **现场处置（已做）**：11:56 终止该后台补采进程树（显存 11.8G→740M）；因 WorkBuddy 工具沙箱下 Strata 自带 Python 写临时目录被拒（PermissionError），改用系统 Python 3.13 加载同一套 Strata 控制组件启动（`strata.py launch` 同参数，40s 就绪，127.0.0.1:1234，模型 loaded，面板 local_llm healthy）；已拼好的 27 份对照表完整保留。面板仍 waiting（s4 任务成功待标 done）：在 dsh 会话发一条消息即可继续；若不再补 3 档，让 AI 直接 `lrc_update_workflow` 把 s4 标 done 收尾。


## 1.10.5 - 2026-12-31

修复用户反馈「点恢复后并没有恢复」：面板仍显示 `进度 1/6000 步（0%），约 254.05 秒/步，预计 13:24 完成`，而日志 `job-mybhjsk4-uqm.run.log` 实际已按 1.10.4 原生续跑成功：

```
#### IMPORTANT RESUMING FROM output\shihan_krea2_v11_main\shihan_krea2_v11_main_000000600.safetensors ####
Found step 600 in metadata, starting from there
Loading optimizer state from output\shihan_krea2_v11_main\optimizer.pt
shihan_krea2_v11_main:  10%|█         | 600/6000 [00:00<?, ?it/s]
```

（GPU 100%、显存 11.8G，正在执行第 601 步；`600/6000 [00:00<?, ?it/s]` 是 tqdm 恢复首步刚初始化、尚未完成第一次速率采样的进度行。）

**根因**：tqdm 恢复首步的进度行里耗时 `<`、ETA、速率全是 `?`（`[00:00<?, ?it/s]`），`readJobActivity` / `parseLastProgress` 的解析正则要求 `[0-9:]+<[0-9:]+,\s*[0-9.]+\s*(s/it|it/s|s/step)`，匹配不上这一行 → 倒序扫描越过它，命中日志里上一次从头跑留下的旧行 `1/6000 [04:14<423:21:04, 254.05s/it]` → 面板误显示 1/6000（0%）、旧速率 254.05 秒/步和错误的预计完成时间 13:24。任务本身没有重头跑。

修复：

- **`lib/dashboard.js`、`lib/resume.js` 进度解析**：耗时/ETA 允许 `?`、速率允许 `?`（`[0-9:?]+`、`([0-9.]+|\?)`）；`?` 速率解析为 `secPerIt:null`、`etaSec:null`、`pending:true`，不沿用旧行、不伪造 0；倒序取最后一条匹配，恢复首步显示 `600/6000（10%）`。首步完成后出现正常进度行即自动切回秒/步与预计完成时间。
- **面板 headline**：无速率/ETA 时显示「正在执行当前步，等待首个速率采样刷新」（不再出现 `约 null 秒/步`）。
- **`lib/workflow.js`**：失败根因提取的 tqdm 噪声识别同步支持 `?` 速率，避免把这类进度行误当错误行。
- **测试**：新增 `parseLastProgress` 对 `600/6000 [00:00<?, ?it/s]` 的回归；新增面板概览端到端回归（旧 `1/6000 … 254.05s/it` 行在前 + 新 `600/6000 [00:00<?, ?it/s]` 行在后 → progress 600/6000、pct 10、headline 不含 254.05/null）；`selftest 168/168`、`selfcheck 25/25`。
- 面板服务在 dsh 进程内，重启 dsh 后才加载 1.10.5；**训练运行期间请勿重启 dsh**——首个 601 步进度行出现后旧版解析也会正常显示 601/6000。


## 1.10.4 - 2026-12-31

修复用户反馈：暂停 LoRA 训练后让 AI 继续，结果**从头重跑**且该轮会话 `ECONNREFUSED` 处理失败。查 D:/tmp/dsh 会话日志与 ai-toolkit 源码，两个插件问题叠加：

1. **暂停时找不到 ai-toolkit 检查点**（根因）：s3 用 `python run.py <config.yaml>` 启动 ai-toolkit，权重/优化器/步数在 YAML 配置与 `output/<name>/` 目录（`shihan_krea2_v11_main_000000600.safetensors` + `optimizer.pt`，元数据 `training_info.step=600`），而 `discoverCheckpoint` 只认 musubi 的 `--output_dir/--output_name/--resume` 命令行参数 → 暂停时报告“未找到可用检查点，恢复会从头重跑”（实际有 200/400/600 步检查点与 optimizer），AI 信以为真把旧输出目录改名为 `shihan_krea2_v11_main_oldprompt` 后从 0 恢复。
2. **`lrc_resume_task` 在调用回合立刻启动任务**：`resumePausedJob` 直接 `_runJob`，没有像 `lrc_delegate` 那样等 Agent idle + 安静窗口；AI 在 21:38 的回合里调用恢复后，插件立刻停掉 Strata 跑训练 → 该回合在 21:40:59 报 `Connection error: AggregateError (ECONNREFUSED)`。
3. 另：AI 调 `lrc_resume_task` 前调用的 `job_kill` 不认识插件暂停的 job（无影响）。

修复：

- **`lib/resume.js` 增加「配置文件驱动训练器」适配（ai-toolkit 风格 `run.py <config.yaml>`）**：
  - `readAiToolkitConfig()` 只读解析 YAML 中 `config.name` / `process[].training_folder` / `train.steps` / `save_every` / `sample_every`；支持 `_000000600.safetensors` 9 位步数命名与 `training_info:{step,epoch}` 元数据（兼容原 `ss_steps/ss_epoch`）；`readAiToolkitConfig` / 检查点发现 / 续跑规划均可在绝对或相对 config 路径下工作。
  - `buildResumePlan` 新增 `strategy:'native'`（ai-toolkit 原生续跑）：**命令不变、输出目录不变**，启动时 ai-toolkit 自动加载最新检查点 + `optimizer.pt`，从 `training_info.step` 继续到 `train.steps`；`progressBase=0`（ai-toolkit 进度条本身是绝对步数），额外返回 `resumedFrom`/`resumedFromStep` 用于文案。musubi 的 state/weights 策略保持不变。
- **`lib/engine.js` 恢复流程**：
  - `resumePausedJob`：暂停记录里检查点为空/未识别时（旧版本暂停的 job 或暂停后才把备份检查点放回输出目录），恢复前重新 `discoverCheckpoint` 一次并用新结果规划；通过 `cwd` 传给 `buildResumePlan`。
  - **恢复的任务改为等本轮结束 + 所有在线 Agent 空闲 + `delegate.settleMs` 安静窗口后再真正启动**（复用 `_armAfterTurn`/`_afterTurnTick`），不再在 `lrc_resume_task` 调用回合立刻停让位能力 → 避免本会话模型 `ECONNREFUSED`；面板/无会话上下文的恢复同样延迟 `fallbackMs` 后启动。
  - `resumePlan`/返回值新增 `resumedFromStep`；面板进度提示「第 N 次恢复续跑（从第 600/6000 步继续，续跑方式 native）」；`lrc_resume_task` 文案显示原生续跑说明。
- **测试**：新增 ai-toolkit 配置解析/检查点发现/原生续跑规划回归；新增「Agent running 时 lrc_resume_task 保持 queued、不执行命令，idle 后才启动成功」回归；`selftest 166/166`、`selfcheck 25/25`、`e2e-dsh 7/7`。
- **本次事故现场处置（已做）**：暂停了 21:40 从 0 重跑的任务 `job-mybhjsk4-uqm`（只跑到第 1 步）；把 `_oldprompt` 里的第 600 步检查点 `shihan_krea2_v11_main_000000600.safetensors` 与 `optimizer.pt` 复制回 `output/shihan_krea2_v11_main/`（保留原备份，`config.yaml` 已是补了「10岁」的新 prompt）。重启 dsh 加载 1.10.4 后，恢复该暂停 s3 将从第 600 步（约 600/6000）原生续跑并自动加载优化器；第 600 步预览会在恢复时按新 prompt 重新采样，200/400 步旧预览需另行按保存的检查点重采。


## 1.10.3 - 2026-12-31

修复 1.10.2 矫枉过正导致的“s2 成功后整条工作流直接中断”：`job-mybenb2c-qju`（wf-mybci03h s2 零 LoRA 基模 A 图）18:39:00 成功（exit 0 / 1555s），但因 1.10.2 任务结束完全静默，会话 AI 没被唤醒去把 s2 标 done / 委托 s3，工作流停在 s2 running、s3 pending；同时面板红字误报“疑似会话中断：步骤 s2 停在 running，但没有任何租约或委托任务”。

- **通知策略按结果区分（默认，1.10.3）**：
  - **成功结束**：默认 `steer` 唤醒会话（`wakeMode='wake'`），让 AI 核对结果、`lrc_update_workflow` 标 done，并在用户已明确授权（如“开始吧/跑完整流程”）时继续下一步（s3）；若用户未授权后续或要求先审核，通知文案要求只汇报并等待。
  - **失败结束**：默认静默（不唤醒、不 inject），结果/失败原因只写状态/工作流/面板，避免 16:37 那样被自动唤醒后擅自复位重试失败步骤；用户下次发消息时按规则先 `lrc_status` 查看再汇报。
  - 覆盖项：`delegate.injectOnFinish:true`（只 inject 不唤醒）、`delegate.wakeOnFinish: 'success'(默认) | 'always' | 'never' | true | false`。
- **面板误报修复**：`activeOrphans` 排除“步骤 running 但对应 job 已 succeeded”的情况（之前 orphan 分支排在 succeeded-job 预判之前，误显示红色“可能中断了”）；现在显示琥珀色「等待继续：步骤 sX … 委托任务已成功结束（job），但步骤仍为 running」，提示成功结束默认会自动唤醒、未继续则发消息让 AI 查 `lrc_status` 后继续。
- **系统提示**：规则 8 改为“成功默认唤醒继续已授权流程；失败默认静默不自动重试”；规则 10 明确用户已说“开始/跑完/自动继续”时可沿已编排步骤推进，但用户询问/要求审核/等待/停手时不得抢跑，失败重试需用户确认。
- 测试：默认成功 wake / 默认失败 silent / `wakeOnFinish:false` 成功也静默 / `injectOnFinish:true` 只 inject；面板 21b 用例补上真实 `_orphanRunningSteps` 返回 running 步骤（此前 fake 返回空导致未覆盖分支）；`selftest 164/164`、`selfcheck 25/25`、`e2e-dsh 7/7`。
- 当前处置：s2 产物已成功；dsh 仍 1.10.1 且当前无运行中任务/租约，可重启加载 1.10.3，然后在会话里让 AI 核对并标记 s2 done、继续 s3（s3 成功后会自动唤醒继续 s4）。


## 1.10.2 - 2026-12-31

修复 1.10.1 的“又复现”：任务结束改为 `agent.inject` 后虽然不再自动开启新一轮模型请求，但 dsh 仍会把注入的 user 消息在**用户下次发消息时显示成对话气泡**（会话日志：job 17:23:23 结束，注入消息直到 18:10:40 用户发「开始」时才以 user/message 出现在历史里，紧挨在「开始」上方），用户看起来仍然像“插件自动发了消息”。

- **任务结束默认完全静默**：`_runJob` 终态默认不再调用 `steer/followup`，也不再 `inject`；结果只写入 state（job 状态/exitCode/rootCause、failed 时自动更新 step+boundaries、succeeded 保持 step running）与状态面板，不会往对话里插任何气泡。`job.wakeMode = 'silent'`、`wakeOk = null`。
- 显式通知改为两个 opt-in 配置：`delegate.injectOnFinish: true`（仅 `agent.inject` 追加上下文，不自动开新一轮；会在下次对话显示为用户气泡）、`delegate.wakeOnFinish: true`（`steer/followup` 自动唤醒，旧行为）；默认都为 false。资源冲突/挂起恢复的 `_wake` 仍用 steer 自动继续（属会话挂起后的恢复）。
- **系统提示规则 8 更新**：委托任务结束默认不发消息；每次用户发来新消息时，若本会话之前有委托/恢复任务在运行或不确定是否结束，**先调用 `lrc_status` 查看结果并主动向用户汇报**，等用户明确指示后再更新步骤/继续/重试。
- 测试更新：默认静默（无 inject、无 steer）、`injectOnFinish:true` 才 inject 且不 steer、`wakeOnFinish:true` 才 steer；相关注入断言改为显式开启该选项。`selftest 163/163`、`selfcheck 25/25`、`e2e-dsh 7/7`。


## 1.10.1 - 2026-12-31

修复用户反馈「没让它继续自动编排工作流，却还是自动触发了」：查 dsh 会话日志（session-a5337ec4，16:29–16:40）确认——不是插件自身在编排，而是**会话侧 AI 在收到插件“委托任务已结束”通知后自行复位重试**；插件侧的两处设计放大了该行为：

- 证据：16:29 用户发「确认」→ AI 于 16:30:49 `lrc_plan_workflow`（wf-mybb0rsa）并 `lrc_delegate` s1（job-mybb0xfh-ft2）；16:32:54 任务失败（exit 3221225477 = 0xC0000005 access violation），插件用 `steer` 注入「委托任务已结束」并直接把会话唤醒成新一轮 turn；16:34 用户说「先给我审核一下」，AI 做审核图；**16:37:39 AI 自行**调用 `lrc_update_workflow` 把 s1 复位 pending（备注“疑瞬时故障，复位重试”）并再次 `lrc_delegate`（job-mybb9k07-6n0）；16:39 用户问「给我完整地址」时任务仍在跑（Strata 被停让位 → 模型请求重试 5/5），16:39:27 任务再次失败，插件再注入失败通知即截图中的气泡。
- **任务结束默认改为非唤醒式通知**：`_runJob` 终态默认不再用 `steer/followup` 自动开启新一轮模型请求，而是 `agent.inject()` 只把结果追加到会话上下文（`delegate.wakeOnFinish: false` 默认；显式 `true` 恢复旧自动唤醒；`notifyOnFinish: false` 完全不通知）。资源冲突/挂起恢复的 `_wake` 仍用 steer（会话被挂起后的继续）。
- **通知文案去掉“下一步/重新编排”指令**：`_jobWakeText` 明确标注“系统通知、不是用户指令”，并要求向用户汇报、等待明确指示；不再写“调用 lrc_update_workflow 通过闸门…或标 failed 重新编排”。
- **系统提示与工具说明增加用户确认约束**：新增规则 10——plan/acquire/delegate/resume/update(pending 重试)/重新编排都必须基于用户当前明确指令；用户说审核/等待/停手时不得擅自复位重试或继续下一步；任务结束通知只是汇报触发点，不是用户许可。`lrc_delegate`/`lrc_update_workflow` 描述同步。
- 测试：原“唤醒”断言改为“inject 通知且不 steer”；新增「通知文案含不是用户指令/不要自动重试」与「显式 `wakeOnFinish: true` 才 steer 自动唤醒」回归；`selftest` 162/162、`selfcheck` 25/25、`e2e-dsh` 7/7。
- 附：两次任务失败本身是 ai-toolkit 在加载/量化 Krea2 模型阶段崩溃（exit 3221225477 / 0xC0000005），与插件调度无关，需另查模型/量化配置。


## 1.10.0 - 2026-12-31

修复用户反馈：开了新会话发消息时，对话里自动出现一条「【本地资源调度台已就绪】…」用户气泡（插件 `agent/inject` 注入的可见消息，打扰在 dsh 里的其它工作）；并要求**任务编排按会话 id 相互独立、互不干扰**。

- **默认不再向新会话注入可见消息**：`injectCapabilitySummary` 默认改为 `false`（仅显式 `true` 才向 `startup` 会话注入）。已登记能力、使用规则与面板 URL 本来就在系统提示节 `policyText` 里（模型可见、不进对话历史），能力摘要不再需要以用户气泡出现。
- **会话隔离（编排/任务按会话 id 独立）**：
  - 工作流记录 `rootSessionId`；子智能体与其根会话共享同一任务作用域（同一用户任务），其它会话之间完全隔离。
  - `lrc_plan_workflow` 始终绑定调用方会话（忽略显式 `sessionId` 覆盖）；`lrc_status` 只显示本会话的工作流/任务/挂起/租约，其它会话只显示占用概况（不暴露目标、job、workflow 细节）；`lrc_update_workflow` / `lrc_delegate` / `lrc_acquire(workflowId)` 对其它会话的 workflowId 返回 `wrong_session` 并拒绝。
  - `lrc_pause_task` / `lrc_resume_task` / `lrc_resume_session` 只作用于调用方会话自己的任务/挂起记录（无参数时不再选到其它会话的 paused job）；显式传其它会话的 jobId/workflowId 返回 `wrong_session`。
  - `lrc_release` 只能释放本会话（含子智能体）持有的租约，不能跨会话释放；租约与等待队列仍全局互斥串行（资源协调不受影响）。
  - 占位符会话（`current`/`unknown`）只在仅有一个在线 Agent 时才认领，避免多会话时错绑；`resolveSessionId` 改为调用方 Agent 优先。
- 系统提示新增规则 1.1（会话隔离）；工具描述与返回文案补充 `wrong_session`/`no_workflow` 说明。
- 自测更新 + 新增：新会话默认不注入、显式开启才注入；工作流按会话绑定、status 隔离、跨会话 update/delegate/acquire 拒绝、跨会话 release 拒绝、跨会话 pause/resume 拒绝、子智能体与根会话共享作用域；`selftest` 160/160、`selfcheck` 25/25、`e2e-dsh` 7/7。


## 1.9.3 - 2026-12-29

修复第二次真实事故（21:11）：`job-my8pqhal-gc2`（wf-my8m437z s3，出画廊 HTML）**exit 0 / 2.6s 成功**，但重启 `local_llm` 两次都报 `启动命令退出码 1`、`start.*.log` 为空、1234 未开放；每轮耗时约 6 分钟（两次尝试 × ~180s+180s），然后唤醒会话 → 模型请求 5 次 `ECONNREFUSED` 整轮失败。

- **根因 1（启动命令本身）**：17:53 dsh 侧把 `start_strata.ps1` 改成 `Start-Process -WindowStyle Hidden -FilePath SC117-启动.bat`（bat 结尾有 `pause`）。在插件 Node 非交互子进程里，这个 `Start-Process` 对中文名 `.bat` 会一直阻塞不返回；插件于是等到 `startTimeoutSec` 180s 强杀，PowerShell 被杀后 exit code 被当成 1。
- **根因 2（插件耗时/报错）**：超时被杀后 `exit` 事件把 `timedOut` 标记覆盖掉了，导致又白等 180s `readyTimeoutSec`，且警告显示“退出码 1”而不是“超时”。
- **根因 3（环境）**：验证时发现旧 bot/`SC117-启动.bat` 留下的 `Strata-local/runtime` 残留状态会让新启动器在 `runtime.stop` 卡 120s；用 Strata 自带 `runtime cleanup --profile`/清除残留 runtime json 后恢复。
- **修复**：
  - `_spawnStage` 超时后保留 `timedOut:true` 与 `error:'命令执行超时（Ns）'`（含被杀 `exit`/`close` 分支），restore 阶段不再多等一轮 `readyTimeoutSec`，警告明确区分超时/退出码/端口未开放；新增回归（150/150）。
  - 为本机新增并切换 profile `startCommand` → `C:/Users/QQ/.dsh/profiles/desktop/lrc_start_local_llm.ps1`：直接 `Start-Process` Strata 自带 `strata.py launch`（带 `STRATA_DATA_DIR/COMPONENTS_DIR` 环境变量，不走 `.bat`/`pause`）；已实测 `停 → 启动脚本 3.3s 返回 0 → 36s 就绪（端口 200）`，不再卡 180s。
  - 保持通用：插件不内置任何产品启停逻辑；任何 `startCommand` 超时/失败会明确标记并可重试。
- 当前状态：Strata 已用新方式恢复（1234 返回 200）；dsh 需重启加载 1.9.3 与新版 profile；`job-my8pqhal-gc2` 已成功，s3 仍 running 等待 AI 标记 done。


## 1.9.2 - 2026-12-29

- **面板概览修复（1.9.2）**：多个工作流并存时，历史工作流的旧 `paused` 任务会盖过最新工作流（例：最新 `wf-my8m437z` 的 s2 已由 `job-my8m56k4-aeq` 成功执行，但面板仍显示 1 小时前旧暂停任务并把「恢复任务」指向旧 job）。现在 `activeWorkflow` 不再优先取任意 paused 工作流，只有当前活动工作流本身有 paused 任务才显示暂停态；`controls.canResume/pausedJobId` 同步限定到该工作流。
- **成功未标 done 的提示**：步骤仍为 `running`、但对应委托任务已 `succeeded`（常见于唤醒后会话模型请求失败，AI 没来得及标记）时，面板给出 `waiting`：`等待继续：步骤 sX「…」的委托任务已成功结束（job），但步骤仍为 running`，并提示调用 `lrc_status` / `lrc_update_workflow` 标 done 后继续下一步（或重试会话消息）。
- 测试新增回归（149/149）：历史 paused 不盖过最新任务 + job 已 succeeded 未标 done 的判定。


## 1.9.1 - 2026-12-29

修复真实事故（19:41）：任务 `job-my8m56k4-aeq`（dfaces_mining，exit 0 / 824s）成功结束，但恢复阶段重启 `local_llm`（Strata）返回 code=1、`start.local_llm.log` 为空、端口 1234 未开放；插件仍唤醒会话，会话模型请求 5 次 `ECONNREFUSED` 后整轮失败，工作流 s2 停在 running。

- **根因**：`_spawnStage` 只等 `close` 事件（要求 stdout/stderr 管道全部关闭）。`start_strata.ps1` 通过 `SC117-启动.bat` 后台启动守护进程，Windows 下后台 cmd 孙进程会继承并一直持有 stdio 管道（且批处理结尾有 `pause`），主 PowerShell 5s 即退出但 `close` 永不触发 → 卡到 `startTimeoutSec`（180s）后被杀，被误判为 `startCommand` 失败（exit 1）；随后 `_waitHealthy` 再等 180s，会话唤醒时 Strata 未运行 → 本轮 `ECONNREFUSED`。
- **修复 `_spawnStage`**：主进程 `exit` 后最多等 600ms 让输出收尾，然后主动销毁 stdio 流并结束本阶段（记录 `stdioHeldByChild`）；超时杀进程树后 3s 仍未关闭也强制收尾并返回 `timedOut`。后台服务/守护进程再持有管道也不会拖死启动阶段（通用修复，适用于任意 startCommand）。
- **重启失败自动重试**：`delegate.restoreRetries`（默认 1，即最多 2 次；`restoreRetryDelaySec` 默认 2s）。重启后未就绪自动重跑 startCommand 并再次等待健康（每次记录 attempt，日志分文件 `...start.<cap>.tryN.log`）；仍失败才写警告并带明确原因（超时/退出码/端口未开放）。
- 测试新增两项回归：`1.9.1 主进程退出后不因后台孙进程持有 stdio 管道卡住`、`1.9.1 重启首次失败自动重试并最终就绪`；`selftest` 148/148。


## 1.9.0 - 2026-12-29

用户强调：本插件应保持**通用**——定位是 dsh 客户端里因本机性能/资源不足而做的妥协协调层，保障用户定义的任务稳定达成目标；检查并清除代码与文案里写死的具体软件/任务/本机配置。

- **能力登记通用化**（`lib/registry.js`）：内置模板不再含任何本机路径、Strata 文案、机型阈值（原 47000/9500、26000/8000、4000/5000 全部归零，改为按能力声明配置）；移除 `strata` 专用模板与中文关键词→固定能力的 `ALIASES` 映射（例如“训练”不再被强行映射到 `lora_training`）；任意自定义 id 原样保留并可用；仅保留 `local_llm`/`comfyui`/`lora_training` 三个可选示例模板（通用 label + 常见端口约定）。
- **移除固定流程模板**（`lib/workflow.js` / `tools.js`）：删除按目标关键词推断的 `inferCapabilities`/`stepBlueprint`（本地模型→出图→LoRA 等）。`lrc_plan_workflow` 必须由会话侧 AI 给出 `steps`；不传 steps 返回空工作流与“请动态编排”的边界，不再套固定模板。`steps` 新增 `resumeCommand` 模板字段。
- **策略/工具说明/面板文案通用化**：`policyText`、`injectionText`、全部 `lrc_*` 工具描述与返回提示、dashboard 的运行/暂停/阻塞/能力提示全部去掉 Strata/ComfyUI/LoRA/训练/游戏/musubi/1234 等写死内容，改为按“已登记能力/互斥组/让位能力”动态表述；系统提示明确“不限定具体软件、能力或任务类型”。
- **失败分类建议通用化**：`classifyFailure` 各类 advice 不再点名具体产品，改为通用处置步骤（仍识别 OOM/连接被拒/权限/路径/输入校验/参数/权重不匹配/中断等类别）。
- **引擎通用化**：`_cmdArray` 的 `bash` 解析不再写死 `D:/Program Files/Git/...`，改为 `LRC_BASH_PATH` → PATH → 系统环境变量推导；新增 `pause.builtinAdapters` 开关（false 关闭全部内置续跑适配器，通用任务用 `resumeCommand` 模板）；提示/消息文案去掉对特定产品与“训练/游戏”的假设。
- **默认配置模板通用化**（`cordis.patch.yml`）：删除本机路径 candidates（`D:/model/...`、`D:/Program Files...` 等）与项目阈值说明；完整说明通用字段（paths/ports/healthUrls/stopCommand/startCommand/runCommand/resumeCommand/requiredFreeRamMb/freedRamMb/sessionDependency/group 等），本机专属配置全部放 profile 的 `declaredCapabilities`。
- **本机 profile 迁移**：把原内置默认里的本机路径/端口/阈值（1234、`D:/model/Strata-*`、`D:/Program Files (x86)/comfyui`、47000/9500、26000/8000、4000/5000）显式写进当前 profile 的 `declaredCapabilities`，行为不变。
- **测试**：改为显式动态 steps 与显式能力路径/阈值；新增“不带 steps 返回动态编排边界”“自定义能力 id（`custom_video_tool`）可声明并编排”“策略文案不含特定软件名”等回归；e2e 用隔离临时能力目录与 18791 mock 端口（避开面板端口）；`selftest` 146/146、`selfcheck` 25/25、`e2e-dsh` 7/7。


## 1.8.3 - 2026-12-29

修复真实事故（10:03）：子智能体会话 `54857123` 在 `turn/end` 正式委托 `job-my82azla-4vv` 后立刻结束，插件 2ms 后就停掉 Strata；160ms 后 dsh 把「子智能体已完成」通知注入父会话并触发新一轮（模型请求），父会话 5 次重试全部 `ECONNREFUSED` → 整轮失败；任务结束唤醒又发往已结束的子智能体会话，报「Agent 不在线」，主会话拿不到 job 结果。

- **停模型前等安静窗口**：`delegate.settleMs`（默认 1500ms）——`turn/end`/`agent/status=idle` 不再立即停本地模型，而是等最后 Agent 活动静默满 settleMs。
- **全局 Agent 空闲检查**：不再只看委托会话；插件通过 `agent/status` 跟踪所有在线 Agent，`anyAgentBusy()` 发现任一会话 running（例如父会话被通知触发的新一轮）就延后 `busyPollMs` 复查，直到全部空闲（上限 `maxBusyWaitSec`，超时才带警告继续）。
- **唤醒回根会话**：记录 `rootSessionId / parentSessionId`（沿 session header 的 `origin=subagent`/`parentSession` 链向上追溯）；任务结束按「根会话 → 原会话 → 父会话」依次唤醒，记录 `wakeTarget`；子智能体已离线时父会话可正常收到结果继续 main 步骤。
- **失败分类**：新增 ComfyUI 工作流校验错误（`prompt_outputs_failed_validation` / `Value not in list` / `clip_name`）→ `config`，建议按可用 models 列表修正模型文件名（本次 smoke 另有一个独立失败原因：脚本里 `clip_name: Krea2\\qwen3vl_4b_bf16.safetensors` 不在 ComfyUI 可用列表）。
- 自测新增 5 项回归（子智能体委托记录根会话、安静窗口、父会话 running 不误停、恢复执行、优先唤醒父会话）与失败分类断言；`selftest` 145/145。


## 1.8.2 - 2026-12-29

- 修正 1.8.1 的打扰：用户明确要求「会话在需要使用插件时才自动唤起界面，不能在 dsh 启动时就弹——可能在 dsh 里做别的事」。现在 **`auto` 模式启动时永不弹浏览器**：
  - 若 state 中存在 `paused` 任务，只在后台**静默**起面板服务（`open:false`，不弹窗），用户需要时可手动打开 `http://127.0.0.1:8790/` 点「恢复任务」，本地模型离线也不影响；
  - 其余情况启动时面板不启动；`onStateChange` 仅在 **5 秒内调用过 `lrc_*` 工具** 或 **存在真正运行/排队中的任务、租约、等待会话** 时才允许懒启动/弹出界面——启动初始化探测、其它会话普通对话、仅存在暂停任务都不会弹窗；
  - `lrc_open_dashboard`（显式需要）仍会弹出一次并复用静默启动的服务；`enabled:true`（常开）是用户显式配置，保持启动即弹。
  - `selftest` 139/139。

## 1.8.1 - 2026-12-29

- 修复升级过渡：暂停任务后重启 dsh（加载新版）时 `dashboard.enabled: 'auto'` 仍不启动面板，而此时 Strata 已按暂停语义停止，若会话依赖本地模型就无法通过 AI 调 `lrc_open_dashboard` 点「恢复任务」。现在**启动时若 state 中存在 `paused` 任务，auto 模式也启动面板并弹出一次**（仍保持 1.6.1 规则：空闲/历史失败/残留运行工作流不启动）；`selftest` 136/136。
- 手动暂停运维记录：2026-12-29 09:53 将旧版（1.7.0 内存代码）运行的 `job-my7xqan5-in6` 手动安全暂停：关闭 dsh 与训练进程树、停 Strata、把进度 `1361/2016 步` 与最新权重检查点 `shihan-krea2-v5-000008.safetensors`（绝对第 1344 步/32 epoch）按 1.8.0 paused 结构写入 state（原 state 备份 `state.json.bak-before-manual-pause-*`）；GPU 显存占用 11572→590 MiB。

## 1.8.0 - 2026-12-29

用户需求：训练/其它长任务中途想看效果（或打游戏/启动 ComfyUI/本地模型），需要**暂停与恢复机制**——暂停记录状态和进度、自动停止任务并空出显存/内存；恢复时自动清理显存/内存后接着之前的进度继续。

### 新增

- **状态面板「暂停任务 / 恢复任务」按钮**：运行中显示「暂停任务（释放显存/内存）」，暂停时显示「恢复任务（清理后继续）」；新增 `POST /api/pause`、`POST /api/resume`（仅本机 127.0.0.1，GET 返回 405）；暂停态有独立判定 `verdict=paused`（青绿色横幅）、步骤卡片「已暂停」、进度保留、检查点与恢复说明；面板不再只是只读（仅新增暂停/恢复两个控制，其它仍只读）。
- **会话侧工具（共 13 个）**：`lrc_pause_task { jobId?, workflowId?, stepId?, reason? }`、`lrc_resume_task {...}`；系统提示新增规则 9；`lrc_status` 显示已暂停任务列表与恢复方式；暂停期间同一工作流 `lrc_delegate` 返回 `paused` 拒绝重复委托；`isActive()` 包含 paused job。
- **暂停（`ResourceConsole.pauseJob`）**：
  - 运行中：记录暂停原因；用 `taskkill /PID /T /F`（POSIX SIGTERM→SIGKILL）结束整个进程树（修复此前超时只 `child.kill()` 会留下 `bash -lc`/python 孙进程占显存的问题）；释放租约；**不重启**被停的让位能力（如 Strata），保持显存/内存空闲；不唤醒会话；
  - 记录进度快照：读 `<dataDir>/jobs/<jobId>.run.log` 尾部解析最后一条 tqdm（当前/总步数、耗时、ETA、loss、最后一行）；
  - 记录检查点：按本次 attempt 开始时间过滤（避免把上次残留/半截文件当检查点），扫描 `<output_dir>/<output_name>-...`：权重 `.safetensors`（读头部元数据 `ss_steps/ss_epoch`，校验头部+数据区长度，半截文件跳过）、accelerate state 目录（校验 `model.safetensors` 有效且各文件非空）；记录 `kind/path/steps/epoch/totalSteps/stepsPerEpoch`；
  - job/step/workflow 标 `paused`；排队中未启动的 job 也可暂停（不启动进程）。
- **恢复（`ResourceConsole.resumePausedJob`）**：
  - **自动清理显存/内存**：审计同组仍在运行的能力——有 `stopCommand` 用它（如 Strata），没有配置 `stopCommand`（如 ComfyUI）时按声明端口 `netstat -ano` 找 PID → `taskkill /T /F` 结束进程树并等端口关闭；清理后二次审计；再按能力阈值校验可用内存/显存（最多重试 4 次等待释放），不足则返回 `insufficient_resources` 并提示关闭游戏/其它程序，不硬启动；
  - **接着进度续跑（musubi-tuner 自动换算）**：
    - 权重检查点：加 `--network_weights <ckpt>`；state 检查点：加 `--resume <stateDir>`（含优化器/调度器状态）；
    - 移除 `--max_train_epochs`/原 `--max_train_steps`，追加 `--max_train_steps <剩余步数>`（`总步数 = 原 max_train_steps / 进度 total / max_train_epochs × stepsPerEpoch`；因 musubi-tuner 的 `--resume` 实际不跳过已完成步数，旧式 `--max_train_epochs 48 --resume state(24 epoch)` 会多训一倍）；
    - 也支持步骤/能力级 `resumeCommand` 模板（`{checkpoint}`/`{step}`/`{epoch}`/`{totalSteps}`/`{remainingSteps}`）；
    - 无检查点/非训练命令：明确降级为从头重跑该步骤并在界面/工具返回中标注；
  - 恢复同一 job 记录（保留 `progressBase/progressTotal/resumeCount/pauseHistory/resumePlan`），继续写同一个 run.log；面板进度/ETA 按「累计基准 + 本次本地进度」显示；恢复完成后按 `restoreCaps` 重新拉起之前停掉的会话模型（Strata）并唤醒会话；
  - 恢复前若有其它活动 job 或同组租约被占：返回 `busy`。
- **首次运行自动准备命令**：
  - 检测到 `--resume <state>` + `--max_train_epochs E` 时（musubi 多阶段续训常见写法），从 state/sibling 权重元数据推算已完成步数，自动改写为剩余 `--max_train_steps`（修正「续训到 N epoch」翻倍训练的问题），并记入 `job.commandNotes`；
  - 给 musubi 训练命令自动追加可暂停检查点参数 `--save_every_n_steps 20 --save_last_n_steps 1`（已有 `--save_every_n_steps` 不重复加；非训练命令如 H3 生成不动；`pause.autoCheckpoint=false` 可关闭，`pause.checkpointEverySteps`/`checkpointKeep`/`waitSec` 可调）。
- 新模块 `lib/resume.js`：命令参数解析（token 数组 / `bash -lc` 字符串）、safetensors 头部只读解析与完整性校验、检查点发现、`--resume` 预算修正、检查点参数追加、恢复计划、tqdm 解析。

### 验证

- `selftest` **135/135**（新增 23 项：检查点发现/半截跳过/state 优先、参数追加与 bash 语法校验、`--resume` 预算修正、weights/state/restart/custom 恢复规划、暂停全流程（进程树结束、日志停止增长、不重启 local_llm、进度+检查点记录、概览 paused/controls）、暂停期拒绝重复委托、恢复自动清理（stopCommand + 无 stopCommand 按端口杀真实占位进程）、续跑命令参数落地与成功唤醒、重开 local_llm、面板 POST/GET/HTML/内嵌脚本语法）、`selfcheck 25/25`、`e2e-dsh 7/7`。
- 注：测试均使用临时目录/随机端口/占位进程，不触碰正在运行的真实训练与 8790 面板。

### 边界（如实说明）

- 暂停不是 OS 级冻结：进程必须结束才能释放显存/内存，因此**恢复精度取决于检查点间隔**（默认自动补每 20 步一个权重检查点，约损失 ≤20 步；若命令带 `--save_state` 则优先 state 续跑，保留优化器状态；权重续跑会重置优化器状态与数据顺序）；没有检查点的任务或 H3 单次生成等非训练步骤恢复=从头重跑该步骤。
- 暂停期间租约已释放：如果此时别的会话占用了 GPU 组，恢复会返回 `busy`，需先释放。
- 用户在暂停期间启动的游戏/未声明程序不会被自动结束；恢复前内存/显存校验不足会明确报 `insufficient_resources` 并提示关闭后重试。
- 当前 dsh 进程若还在跑旧版（如 1.7.0 内存代码），需重启 dsh 才加载 1.8.0；训练运行中不要重启 dsh（会中断任务）。

## 1.7.0 - 2026-12-29

完整审计插件运行日志（state.json / jobs/*.log / dashboard.json / 40+ 历史任务日志）后修复的问题（训练期间线上代码仍在 1.6.1 内存中运行，本版本在下次重启 dsh 后加载）。

### 修复（`lib/dashboard.js`、`lib/workflow.js`、`lib/engine.js`、`lib/tools.js`）

- **面板看不到直接捕获输出的训练进度**：`readJobActivity` 原先只读 `job.cwd/logs/`；Krea2 训练的 `runCwd` 是 `musubi-tuner/`（无 `logs/`），`/api/overview` 一直返回 `progress.kind=step`、无进度/ETA/loss/日志新鲜度。新增回退：读 `<dataDir>/jobs/<jobId>.run.log` 尾部并解析 tqdm 行（实测真实日志解析为 `984/1036（95%）· 16.94 秒/步 · loss 0.0706 · 预计 00:55 完成`）。`cwd/logs` 存在但无进度时也会比较回退日志。
- **完成瞬间误报“上次执行失败”**：`collectOverview` 无运行中 job/租约时回落 `unfinished[0]`，最新工作流标 completed 后会落到历史 blocked 工作流并显示旧的 failed job；且 `done` 分支要求“所有历史工作流都完成”，实际不可达。改为优先运行中 job → 租约 → **最近更新的工作流（无论完成与否）**；最近工作流 completed → `verdict=done`（并提示另有 N 个历史未完成工作流）。
- **自动标 failed 的备注是残片**：旧实现取 `job.tail` 最后一行（600 字符内），tqdm 的 `\r` 长行 / `CalledProcessError` 命令清单会把真实异常挤掉 → `failureKind=unknown`。新增 `extractFailureCause()`：跳过进度条/Traceback 边框/包装层 `CalledProcessError`，提取真实异常行；子进程 tail 缓冲 1.6KB → 8KB。
- **失败分类扩展**：`classifyFailure` 新增 `config`（缺 `--sdpa`/`--task` 等必选参数）、`checkpoint_mismatch`（权重与加载器不匹配，如 fp8 TE vs bf16）、`interrupted`（会话/进程中断残留）；job 记录 `rootCause/failureKind/advice`，唤醒文本带失败原因与建议，步骤边界同步。
- **启动自愈（1.7.0）**：宿主异常退出后遗留的 `queued/running` job（新 job 记录 `ownerPid`，下次启动发现进程已不存在）→ 标 `failed/interrupted`、释放其租约、步骤标 failed；历史遗留的孤儿 `running` 步骤（无租约、无活动 job）→ 标 failed/interrupted，且**保留原 `updatedAt`** 不冒充最新活动（真实 state 副本验证：旧僵尸工作流被收敛，正在跑的 Krea2 job/租约 s6 原样保留）。
- **重复委托防护**：同一工作流已有排队/运行中 job 时 `lrc_delegate` 返回 `already_running` 并带 `jobId/stepId`，避免同一训练被启动两次。
- **`/api/ping` 的 `startedAt` 每次返回当前时间**：改为进程真实启动时间（与 `dashboard.json` 一致）。
- **复用面板不校验版本**：目标端口是旧版本面板时不再复用，自动另起端口（同版本仍按 1.6.4 复用）。
- **日志轮询效率**：`readLiveLogTail` / 活动日志解析改为 `openSync+fstat+readSync` 只读末尾 6–16KB，不再每 1.5s `readFileSync` 整个日志；前端实时日志不再重复拼接 `lastLine`。

### 验证

- `selftest` **112/112**（新增：根因提取/新分类、run.log 进度回退、完成态判定、ping startedAt、重复委托拒绝、失败根因写回、启动自愈两份、跨版本不复用）、`selfcheck 25/25`、`e2e-dsh 7/7`；用真实 state/日志副本只读验证进度解析与自愈，不触碰运行中的训练。
- 训练仍在运行时 dsh 进程内存为旧版（1.6.1）；**不要中途重启 dsh**，等训练完成并唤醒会话后再重启加载 1.7.0。

## 1.6.5 - 2026-12-28

用户反馈：面板「现在正在做什么」里的训练日志是**最新的在最下面**，浏览器每次刷新滚回顶部，看到的是旧进度。

### 改动（`lib/dashboard.js`）

- 新增前端 `logNewestFirst()`：按行倒序（最新在最上）、统一 `\r`/`\n`、去空行；运行中日志（取尾部 2400 字符）、最近失败、最近成功三处 `<pre class="log">` 全部改为最新在上。
- 右上 meta 标注「最新在上」；每次 1.5s 刷新后顶部即当前最新进度（不再需要滚到底部）。
- 不改变 API 数据结构（`/api/overview` 的 `liveTail`/`tail` 仍按时间顺序返回，其它消费者不受影响）。
- 修复：插入注释时的 `\r` 在模板字符串里变成真实回车导致内嵌脚本语法错误（已改为无转义文字，并用 `node --check` 校验内嵌脚本）。

### 验证

- `selftest` **99/99**（首页 HTML 断言包含 `logNewestFirst`）、`selfcheck 25/25`、`e2e-dsh 7/7`；用真实 state 副本预览截图确认 `955/1036` 最新行在顶部。

## 1.6.4 - 2026-12-28

用户反馈：控制台「根本打不开」，并且反复以 `http://127.0.0.1:<不同端口>` 弹出浏览器窗口。

### 原因

1. **端口漂移 + 重复开窗**：`reuseExisting` 默认 `false`——若目标端口（8790）上已有本插件旧实例的面板（旧 dsh 尚未退出/重启间隙），新实例会跳过 8790 顺延到 8791/8792…并弹浏览器；旧实例一退出这些新端口往往也失效 → 打不开 + 不同端口。
2. **测试/预览遗留**：早期 `selftest` 用例无守卫时会用 `port: 0` 起临时面板并真的 `explorer.exe` 弹随机端口（如 2405/4638/8791 等），测试进程结束即失效 → “打不开”的死标签页（历史浏览器记录里的 8791 等即来自此）。

### 修复

- `lib/dashboard.js`：`reuseExisting` 默认改为 **true**——目标端口已有本插件面板时复用（同一 URL、不再开新端口/新窗口）；多 dsh 进程需要各自状态时才显式设 `false`。
- `test/selftest.mjs` 顶部与 `test/e2e-dsh.mjs` 子进程环境统一 `LRC_NO_BROWSER_OPEN=1`：**任何测试都不会再拉系统浏览器**。
- 新增用例：端口已有本插件面板时默认复用（`reused:true`、端口不漂移）。

### 验证

- `selftest` **99/99**、`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.6.3 - 2026-12-28

问题（19:23）：最新 smoke 实际 **succeeded**（产出 `D:/工作/comfyui/_tmp/lora_verify/smoke.png`，s1 已标 done、下一步 s2），但面板顶部仍显示「工作流阻塞：步骤 s1 … 已失败 — PermissionError…」，看起来像最新任务又失败了。原因：`collectOverview` 的 `failedStep` / `blockedGate` / `orphans` 是**跨所有历史工作流**查找的，19:18 那次失败（`wf-my76n5zl-bq8g`）污染了最新工作流 `wf-my76pw5z-1pec` 的判定；`lastJob` 也只看全局最后一条 job（旧工作流失败时同样会误报）。另：能力未监听提示会列与当前工作流无关的能力。

### 修复（`lib/dashboard.js`）

- 活动工作流改为：运行中 job 所属 → 租约所属 → **最近更新的未完成工作流** → 最近的工作流。
- `failedStep`、`blockedGate`、`orphans`、失败 job（`lastWfJob`）判定全部限定在**当前活动工作流**内；旧失败/残留工作流不再影响顶部 verdict 与步骤展示。
- 能力未监听提示只列当前工作流待执行/运行/阻塞步骤还需要的能力。
- （顶栏 `overflow: hidden` 导致旧长文案被裁切的问题随本次判定修正一并消失。）

### 验证

- `selftest` **98/98**（新增 2 项：旧失败工作流不污染新任务 → verdict=waiting 且指向当前工作流；旧工作流残留 running 步骤不把新任务误判为 stalled），`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.6.2 - 2026-12-28

需求：在 dsh 客户端里主动用插件编排/调度任务时，要自动弹出「本地资源自动调度控制台」浏览器窗口；并且插件本身要有显式配置。

### 改动

- **`cordis.patch.yml` 显式配置**：把原来注释掉的 `dashboard:` 段打开为默认值——`enabled: auto`、`autoOpen: true`、`port: 8790`、`reuseExisting: false`、`activeWindowMin: 30`（代码默认与之一致；profile 不覆盖即生效）。
- **修复“静默启动后不弹”的漏洞**：此前若先调用过 `lrc_open_dashboard{open:false}`（例如做版本核对），面板已存在，`onStateChange` 直接 return，之后开始任务也不会弹浏览器。现在记录 `browserOpened`：任务状态变化且活跃时，若面板已静默启动且尚未弹过浏览器 → **补弹一次**；同一进程只弹一次，不重复。`console_.browserOpens` 计数供诊断/测试。
- `openInBrowser()` 支持 `LRC_NO_BROWSER_OPEN=1`（返回 true 但不真的拉浏览器），供单测/无头环境使用。

### 触发时机（默认配置）

1. 重启 dsh：不启动面板、不弹浏览器（1.6.1）。
2. 会话里开始编排/调度任务（`lrc_plan_workflow` / `lrc_acquire` / `lrc_delegate` / `lrc_update_workflow` 等状态变化，且 `isActive()` 为真）：自动启动 `http://127.0.0.1:8790/` 并用默认浏览器弹出一次；此前静默启动过的也会此时补弹。
3. 之后本进程不再重复弹；`lrc_open_dashboard{open:true}` 可手动再弹。

### 验证

- `selftest` **96/96**（新增 5 项：静默启动不弹、`lrc_plan_workflow` 补弹一次、不重复、autoOpen 默认 true 启动不弹、首次编排启动面板并弹浏览器），`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.6.1 - 2026-12-28

用户反馈：重启 dsh 后（还没执行任何命令）状态面板又自动打开并弹了浏览器。原因：18:49 那次失败的 workflow `wf-my75n0un-al98`（s1 残留 `running`、s2/s3 `pending`）留在 `state.json` 里，`auto` 模式启动时调用 `isActive()` 把它当成“未完成工作流” → 启动面板。

### 修复

- `auto` 模式**启动时一律不启动面板**（`index.js`：仅 `enabled: true` 启动即起；`auto` 的 `dashboardReady=null`），不再依据历史 state 决定开机是否弹面板；只在**本进程内**发生状态变化（`onStateChange`）且 `isActive()` 为真时懒启动。
- `isActive()` 收紧（`engine.js`）：运行/排队 job、租约、等待队列、挂起会话仍算活动；工作流只在 **`status === 'ready'` 且 `nextStepId` 指向 `status === 'pending'` 的步骤**、并且 `updatedAt` 在 `dashboard.activeWindowMin`（默认 30 分钟；0 = 不按时间过滤）内才算活动——残留在 `running` 却没有 job/租约的步骤、失败的 workflow、陈旧未完成工作流一律不算。

### 验证

- `selftest` **91/91**（新增/改写：启动时不因历史活动任务自动启动、状态变化后懒启动、陈旧/残留工作流不算活动且保存状态也不启动、近期 ready 工作流算活动），`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.6.0 - 2026-12-28

真实故障（18:49，用户截图「本轮运行失败 Connection error.: AggregateError (ECONNREFUSED)」）：那边 AI 调 `lrc_delegate` 委托 smoke 出图，插件停掉 Strata 时本会话模型请求被打断 → 重试 5/5 失败、整轮中断；且 40 秒后 smoke 命令自身也失败（`ValueError: MiniMax-H3 generation requires --task`）。

### 根因（两个叠加）

1. **3 秒兜底早于「本轮真正结束」**：`_armAfterTurn` 用固定 `fallbackMs=3000` 触发停模型，而模型在 `lrc_delegate` 返回后还要再发一次请求生成最终回复（Agent 仍 `running`）；这次请求途中 Strata 被停 → `ECONNREFUSED`，会话本轮直接失败、收不到唤醒。
2. **`sessionId` 被写成占位符 `"current"`**：本轮 workflow/job 的 sessionId 是 `current`（历史都是真实 `session-…`）。后果：`turn/end` 的 `session.id` 永远对不上（委托只能靠 3s 兜底）、唤醒时 `ctx.agents.get('current')` 找不到 Agent（`wakeOk=false`）。

### 修复

- **等 Agent 空闲再停模型**：`index.js` 监听 `agent/status`（`idle` → `console_.notifyAgentIdle(agent.id)`）并提供 `console_.agentStatus()`；`engine.js` 的 `_afterTurnTick` 到点后若 Agent 仍 `running` 则每 `delegate.busyPollMs`（默认 1000ms）复查，直到 `idle` 才停模型/开跑；超过 `delegate.maxBusyWaitSec`（默认 180s）才强制放行并写 warning。`turn/end` 走同一检查。
- **sessionId 解析与占位符驳回**：`console_.resolveSessionId(candidate, exec)`：显式 sessionId 必须真实在线才采用 → 否则用工具执行的 `exec.agent.id` → 否则唯一在线 Agent；`"current"/"unknown"/…` 绝不写入 workflow/job。`tools.js` 全部改用该解析；`lrc_resume_session` 同样解析。旧数据在 `notifyAgentIdle` / `delegate` 接受时自愈为真实 id。唤醒对占位符 sessionId 且仅一个在线 Agent 时兜底送达。
- **委托失败自动把步骤标 `failed`**（`applyStepUpdate`，note 写「退出码 + 日志末行」，同时阻塞下游/闸门），不再让步骤停在 `running` 只留 job failed。
- policy 第 8 条：说明会等 Agent idle 才停模型、调用后不要继续调工具/发消息、不要传 `current` 之类 sessionId。

### 验证

- `selftest` **88/88**（新增 5 项：占位符 sessionId 纠正、Agent running 时到点不停模型、`agent/status=idle` 后才执行、唤醒送达、失败自动标步骤），`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.5.0 - 2026-12-28

反馈：重启 dsh 时状态面板也自动启动（并弹浏览器），不希望空闲重启也这样。根因是 1.3.0 起按用户“使用时自动弹出页面”的需求把默认设为 `dashboard.enabled: true` + `autoOpen: true`，于是每次 dsh 启动都起 8790 并打开浏览器。

### 改动

- **面板默认改为按需启动**：`dashboard.enabled` 三态——`'auto'`（**新默认**）：仅有“活动任务”时启动（运行/排队中的委托 job、被持有的租约、未完成工作流、等待队列或挂起会话；引擎新增 `ResourceConsole.isActive()`，并在 `_saveState()` 末尾触发 `onStateChange` 钩子懒启动）；`true` 总是启动（旧行为）；`false` 禁用。
- 空闲重启 dsh：**不启动服务、不弹浏览器**；一旦开始任务（`lrc_plan_workflow` / `lrc_acquire` / `lrc_delegate` 等状态变化）才启动面板并按 `dashboard.autoOpen`（默认 true）弹一次浏览器；面板启动后保留到 dsh 退出。
- 新工具 `lrc_open_dashboard`（第 11 个）：按需启动/获取面板 URL 并打开默认浏览器（`open:false` 只返回地址）；用户说“打开状态面板 / 看板 / 看进度”时调用；`dashboard.enabled: false` 时明确返回已禁用。
- `dashboard.autoOpen` 语义收窄为“面板启动时是否打开浏览器”（默认 true）；`reuseExisting` 等不变。

### 验证

- `selftest` **83/83**（新增 4 项：`isActive` 空状态 false、auto 空闲不启动、`lrc_open_dashboard` 按需启动、已有活动任务时 auto 自动启动）、`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.4.1 - 2026-12-28

用户反馈：dsh 重启后**每打开一个历史会话**都多了一条「【本地资源调度台已就绪】…」用户消息（12 月 25 日的无关旧会话里也出现）。排查：`agent/created` 事件不只用于新会话——payload 带 `source: SessionStartSource = 'startup' | 'resume' | 'clear' | 'compact'`，dsh 重启后恢复/打开旧会话是 `resume`、上下文压缩是 `compact`；插件旧代码只看 `agent` 不看 `source`，于是给每个被恢复的旧会话都 `agent.inject()` 了一条 user 消息（还会写进会话历史）。

### 修复

- `agent/created` 监听按 `payload.source` 分流：**仅 `'startup'`（或宿主未提供 source 的兼容情形）才注入能力摘要**；`resume` / `compact` / `clear` 只做能力登记探测，不再向会话写入消息。
- 系统提示节 `local-resource-console:policy` 末尾追加状态面板 URL（`console_.dashboard.url`）——系统提示不进会话历史，旧会话恢复后仍能看到面板地址与规则，不依赖注入消息。
- 新增配置 `injectCapabilitySummary: false` 可完全关闭新会话的摘要注入（能力清单与面板 URL 仍在系统提示里）。
- **测试隔离**：`selftest` 第 1 段（rig1）与 rig2 之前没注入 mock prober，`tcp` 走真实探测——Strata(1234) 恢复在线后，挂起/切换段 12 项断言因 `blocked_by_running` 连锁失败（之前 78/78 只是恰逢训练中 1234 关闭）。现给两者统一注入 `OFFLINE_PROBER`（端口/HTTP 恒不可用），`selftest` 不再依赖本机真实服务状态。
- 说明：已经写入旧会话历史的那条消息无法由插件撤回（是 user 消息记录），可在会话里忽略/删除；升级重启后打开旧会话不会再新增。

### 验证

- `selftest` **79/79**（新增 resume/compact 不注入断言；连跑 2 次稳定，Strata 在线状态下通过）、`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.4.0 - 2026-12-28

用户反馈：面板能看状态但**看不懂任务进行到哪、出没出问题**（顶部只写“执行步骤命令中（runCommand）· 步骤 s3”，训练进度在 `logs/s3_train.log` 里看不到）。重做界面 + 加通用“活动探测”。

### 新增（后端）

- `readJobActivity(job)`：对运行中委托任务只读探测 `job.cwd/logs/` 最新 `*.log` 尾部，解析 tqdm 进度行（`56/1000 [07:39<2:11:23, 8.35s/it, avr_loss=6.49, loss=…]` → 当前/总步数、秒/步、ETA、loss、日志年龄），并从 `logs/progress.txt` 取当前 stage；无 `logs/` 或格式不符时返回 null（回退 run.log）。
- `collectOverview` 新增 `progress`（`training`：current/total/pct/secPerIt/etaAt/loss/logAgeSec/lastLine；`step`：未解析到步数时的占位）与 `activeWorkflowGoal`；running 的 headline 改为口语化的一句话，如「第 3/3 步「s3 LoRA 网络训练」：进度 164/1000 步（16.4%），约 7.9 秒/步，预计 16:58 完成」；日志新鲜（≤60s）/停滞（>180s）给提示。
- `VERDICT_LABEL` / `JOB_STAGE_TEXT` 口语化：正常推进中 / 等待继续 / 可能中断了 / 出错了 / 卡住了 / 全部完成 / 空闲；`jobs[]` 增加 `cwd`、`activity`。
- 修复模板字符串转义坑：内嵌脚本里的 `\(` 与 `'\n'` 必须双写，否则 `shortTitle` 正则失效（标题被清空）与字符串换行语法错误。

### 新增（界面）

- 全新浅色卡片式 UI：彩色 Hero（状态徽章 + 一句话结论 + 目标 + **进度条**（当前步数/百分比/loss；速度/ETA/日志更新时间）+ 提示列表）。
- 「任务进度」步骤卡片（横向 3 卡：序号、状态色、能力/阶段、可折叠详情）+ 闸门进度条。
- 「现在正在做什么」实时日志（run.log 尾 + tqdm 进度行）、「执行记录」逐条（时间/结果徽标/步骤/退出码/耗时/失败原因）、「电脑资源」内存/显存/GPU 三条进度条、「本地应用」实时端口状态。
- `test/dashboard-preview.mjs` 复制 `jobs/` 一并进预览目录。

### 验证

- `selftest` **78/78**（新增训练进度解析 progress/headline 用例）、`selfcheck 25/25`、`e2e-dsh 7/7`；用真实 state 副本预览截图 `test-home/dashboard-v2.png`（156→164/1000 步、ETA 16:58、loss 5.6、步骤 1/2 已完成、3 进行中）。

## 1.3.1 - 2026-12-28

来自 14:47 现场（s3 正式训练 1000 步正在跑，约 8.2s/步、预计 ~2h20m）的三处小优化：

- **默认 `runTimeoutSec` 14400 → 28800（8h）**：1000 步 LoRA 训练 ~2~4 小时，原 4h 上限贴边，速一慢就会被插件误杀。长训练可在 steps/能力声明显式设更大值或 `0`（不超时）；policy 第 8 条已提示。
- **面板运行中任务实时日志**：`/api/overview` 对 `running` 的委托任务读取 `<dataDir>/jobs/<jobId>.run.log` 尾部 6KB（`liveTail`），页面显示训练进度行（`steps: 8/1000`、`avr_loss`），并显示「已运行 Nm」。
- **面板能力健康实时端口探测**：不再只信 registry 的旧探测快照（委托停掉 Strata 后 1234 已关，旧快照还显示“运行中”）。`/api/overview` 对已声明能力做 2 秒缓存的 TCP 探测（经 `console_.prober.tcp`，不写 registry）→ 页面正确显示 运行中 / 未监听。

测试：selftest 增至 77 项（新增运行中 job 的 liveTail 断言），selfcheck 25/25、e2e 7/7。

## 1.3.0 - 2026-12-28

需求：会话断线后只能翻聊天记录猜「任务还在不在跑」。新增**状态面板**（只读仪表盘），并把 1.2.2（对方添加的“停止感知资源预检”）保留。

### 新增：状态面板 `lib/dashboard.js`

- 插件 `apply()` 时在 `127.0.0.1:8790`（被占用自动 +1，最多 8 个端口）起本地 HTTP 服务，并用系统默认浏览器自动打开；页面每 1.5s 轮询 `/api/overview` 自动刷新。
- 顶部横幅给出结论：`running` 运行中（含 job 阶段：停让位/执行/重启/唤醒）、`waiting` 等待中、`stalled` 疑似中断（>10 分钟无进展 或 残留 running 步骤）、`failed` 已失败（最近委托失败，带退出码/错误）、`blocked` 已阻塞、`done` 已完成、`idle` 空闲。
- 页面区块：工作流与步骤（smoke/main、状态、note、边界、闸门进度条）、委托任务（stops/restarts/wakeOk/警告/日志末尾 900 字符）、租约/等待/挂起会话、能力健康（端口/位置）、RAM/GPU 实时条（GPU 可选采样 `nvidia-smi`）、时间信息。
- 辅助路由 `/api/ping`（`{ app, version, pid, port }`）、`/api/overview`（JSON）；`dataDir/dashboard.json` 记录 `{ url, port, pid, version, startedAt, heartbeatAt }`。
- 配置 `dashboard: { enabled, autoOpen, port, reuseExisting }`；`LRC_NO_DASHBOARD=1` 环境变量可整体关闭（单测/e2e 用）。
- 新会话注入的能力摘要附带面板 URL。
- `index.js` 挂接 `console_.dashboardReady`（测试可直接 await）、`ctx.on('dispose')` 关闭服务。

### 测试与文档

- `test/selftest.mjs` 75 项：新增概览判定（failed / idle / running）、真实起临时端口面板、`/api/ping`、`/` HTML、`/api/overview`、`dashboard.json`；单测默认 `LRC_NO_DASHBOARD=1`，仅面板段开启。
- `test/e2e-dsh.mjs` 的测试 profile 加 `dashboard: { enabled: false, autoOpen: false }`（避免 e2e 弹浏览器）。
- `test/dashboard-preview.mjs`：复制真实 `state.json/registry.json` 到临时目录起预览面板（不改源）。
- `selftest 75/75`（连跑 3 次稳定）、`selfcheck 25/25`、`e2e-dsh 7/7`。

## 1.2.2 - 2026-12-28

修复委托资源预检死结：**模型本身就是 local_llm（Strata）的会话永远无法委托**——`delegate()` 的资源预检发生在 `stopCommand` 执行之前，Strata 常驻（约 46.84 GiB 内存）时可用内存（约 10.9 GiB）必然低于 lora_training 要求（25.4 GiB），`dryRun` 与正式委托都返回 `insufficient_resources`；而委托的意义正是先停 Strata 再跑训练。

### 修复

- `delegate()` 资源预检移到运行态审计之后，并做**停止感知**：同组且配置了 `stopCommand` 的能力，其 `freedRamMb`/`freedVramMb`（停止即将释放的占用足迹）折算进可用量再比较；未配 `stopCommand` 的阻塞者不折算（确实不会释放，照旧拒绝）。
- `insufficient_resources` 的错误文本与 `have` 字段带上 `willFreeRamMb`/`willFreeVramMb` 折算明细；`lrc_delegate { dryRun: true }` 新增 `willStopFrees` 字段，让折算量可见、可核对。

### 新增

- `BUILTIN.local_llm` / `BUILTIN.strata` 内置模板新增 `freedRamMb: 47000` / `freedVramMb: 9500`（Strata expert arena 常驻足迹，按机型实测调整，声明里可覆盖）；预检对登记条目缺字段时回退读内置模板，不依赖 registry 重新登记。

## 1.2.1 - 2026-12-28

来自 13:49 的复现：那边 AI 写好 `stop_strata.ps1` 后**直接实跑验证**，把支撑本会话的 Strata(1234) 停掉 → 本轮模型请求 `ECONNREFUSED` 断线 → 训练再次没启动；同时对方环境 `selftest` 偶发/稳定报 61/62。

### 修复

- `statusText()`：`等待队列` 行不再被漂移提示（在线但无租约）的 `else` 吞掉——这正是对方机器上 61/62 的原因（本机 1234 在跑时漂移段触发，`等待队列` 字样缺失）。
- `_runJob()`：委托 job 的终态（`succeeded`/`failed`）改到「释放租约 → 重启被停能力 → 唤醒会话」全部完成后才写入；新增 `stage`（stopping/running/restoring/waking/done）；恢复阶段用 try/catch 兜底，异常也会落到终态。修复测试轮询到 `succeeded` 时 `restarts`/`wakeOk` 尚未写入的竞态。

### 新增

- `lrc_validate_commands`（第 10 个工具）：静态校验已声明能力的 `stopCommand`/`startCommand`/`runCommand`/`smokeCommand`——程序能否在 PATH/路径中解析、参数里的脚本文件（`.ps1/.sh/.py/.bat/.cmd/.js/.mjs`）是否存在；**不执行任何命令**。
- `lrc_delegate { dryRun: true }`：预演委托——走完全部前置校验（闸门、能力、资源、运行态审计）并做命令静态校验，返回 `willStop`、每条命令的解析问题、`missingStopCommand`/`missingStartCommand`、`runCheck`；不创建 job、不改租约、不执行命令。
- policy 7.1/7.2：明确禁止在会话里为“验证脚本”手工实跑 stop/start 命令；命令写进 `declaredCapabilities` 后先 `lrc_validate_commands`、再 `dryRun` 预演，正式委托由 `lrc_delegate` 在 `turn/end` 后执行。
- `lrc_status` 对“停在 running 但无租约/无任务/无终态 job”的步骤给出残留提示（疑似上次会话中断遗留，可 `lrc_update_workflow` 标回 pending）。

### 验证

- `selftest` **66/66**（连跑 6 次稳定）、`selfcheck` **25/25**、`e2e-dsh` **7/7**。

## 1.2.0 - 2026-12-28

来自 13:07 的真实事故复盘：**会话的模型本身就是 local_llm（Strata 1234）**；1.1.0 正确返回 `blocked_by_running` 后，那边 AI 按提示停了 Strata 两层 → 自己的模型请求 `ECONNREFUSED` 断线 → 本轮失败 → 无人继续执行。仅靠 policy 文字无法解决"停掉自己的模型"这个死结。

### 新增：后台委托执行（`lrc_delegate`，解决"停模型 = 断自己"）

- 能力声明新增 `stopCommand` / `startCommand`（如 Strata 及其 supervisor 的停/启命令）、`runCommand` / `runCwd` / `runEnv` / `runTimeoutSec`（该能力要执行的步骤命令）、`smokeCommand` / `smokeEnv`。
- 新工具 `lrc_delegate { workflowId, stepId? }`：本轮回复后，插件在**后台**完成「停同组仍在运行的能力（stopCommand）→ 授予租约 → 执行步骤 runCommand（或 smokeCommand）→ 释放 → 重启被停能力（startCommand，等端口就绪）→ 注入恢复消息唤醒本会话」。
- 触发时机：插件监听宿主 `session/event` 的 `turn/end`（`notifyTurnEnd`）后再启动——此时会话已结束本轮，停 1234 不会再打断模型请求；另有 `delegate.fallbackMs` 兜底。
- 严格边界：**插件只执行声明的命令**（不接受模型随口给的任意 shell）。未配 `runCommand` → `no_run_command`；阻塞能力未配 `stopCommand` → `needs_stop_command`；资源不足 → `insufficient_resources`。
- job 状态落 `state.json`（`jobs`），日志写 `<dataDir>/jobs/<jobId>.{stop.*,run,start.*}.log`；`lrc_status` 显示委托任务；完成后的唤醒消息带退出码、日志路径、stops/restarts。

### 新增：动态编排 + 最小量测试闸门（不再依赖固定模板）

- `lrc_plan_workflow` 新增 `steps` 参数：由会话侧 AI 按用户需求与已登记能力给出步骤 `[{ title, capability, phase: "smoke"|"main", runCommand?, runCwd?, runEnv?, dependsOn?, note? }]`；返回可行性、边界、闸门状态与下一步，AI 据此调整后再提交（**动态编排**；不传 `steps` 时才退化为内置规则式）。
- **最小量测试闸门**：默认要求至少一个 `phase:"smoke"` 步骤（最小参数/最小样本/单步），其余 `phase:"main"`（默认）。`smoke` 全部 `done` 前：`nextStep` 只放行 smoke 步骤，`lrc_acquire` / `lrc_delegate` 对 main 步骤返回 `smoke_required`；smoke 步骤失败则闸门 `blocked`。无 smoke 步骤 → `gate.status = missing_smoke` 并在 boundaries 提示补 smoke；`skipSmoke: true` 才显式跳过。
- 步骤级 `runCommand`/`runCwd`/`runEnv` 覆盖能力默认；smoke 步骤优先用步骤命令 → `cap.smokeCommand`（叠加 `cap.smokeEnv`）→ `cap.runCommand`。
- 闸门状态 `wf.gate = { required, status, done, total }` 在 plan / update / status 中同步；`lrc_update_workflow` 标记 smoke `done` 即 `passed`（wake 消息提示 AI 核对最小量结果后再标 done）。
- 系统提示节更新为 9 条（动态编排 + smoke 先行 + delegate）；`blocked_by_running` 文本指向 `lrc_delegate`。

### 测试

- selftest 45 → **62** 项：delegate 闭环（stop→run→start、释放租约、唤醒、日志/命令记录；缺 runCommand 拒绝）、动态编排（smoke+main、缺 smoke、skipSmoke）、闸门（未过拒绝 main、smoke done 解锁、smoke 用 smokeCommand）。
- selfcheck 25/25、e2e 7/7 不变；`docs/AI_INSTALL_AUTOMATION.md` 验收数字同步 62/62。

## 1.1.0 - 2026-12-28

来自 2026-12-28 上午真实失败：LoRA 训练 `s2_text` 加载 25 GiB 文本编码器时 `numpy._core._exceptions._ArrayMemoryError: Unable to allocate 125. MiB`；原因是 1234 的 Strata 被杀后又被 `serve.server` supervisor 几秒内拉起，GPU/内存被重新占用；同时 dsh 会话依赖 1234，停掉后会话 `Connection error: AggregateError (ECONNREFUSED)`。更早 01:30 的失败是 `HF_HOME` 指向不存在的 `D:/ai/.cache/huggingface`（`PermissionError [WinError 5]`）。

### 新增（预检与运行态审计）

- **`lrc_acquire` 授予前运行态审计**（`strictGroupAudit` 默认开）：不看租约表，直接探测同组其它已声明能力（TCP/健康 URL）；仍在运行 → 返回 `blocked_by_running`（含 `blockers[]`、`supervisorHint`、`boundary`）并**拒绝授予**。
- **`lrc_acquire` 资源预检**：可用物理内存（`os.freemem()`）低于能力要求（`lora_training` 默认 26000 MiB；`probeGpu: true` 时另查 `nvidia-smi` 显存）→ 返回 `insufficient_resources`（带 `need`/`have`/`boundary`）；声明里 `requiredFreeRamMb: 0` 可关闭。
- **`lrc_release` 释放后复检**：能力端口仍开放 → `stillRunning` 警告（附 supervisor 提示）；释放 `local_llm`/`strata` 时提醒「本会话模型可能是它，停掉会断线，先 `lrc_suspend_session`」。
- **`lrc_status` 实时刷新**：先 `refreshHealth()` 再输出，新增「⚠ 在线但未被租约持有」漂移段（supervisor 自动拉起/外部启动）。
- **`lrc_update_workflow` 失败自动归类**：`oom` / `connection` / `permission` / `missing_path` / `unknown`，把处置建议写进 `boundaries`，返回 `failureKind` / `advice`。
- `registry.js`：`probe` 新增 `portOpen`；内置 `requiredFreeRamMb` / `requiredFreeVramMb` / `supervisorHint`。
- 系统提示节（`local-resource-console:policy`）新增第 5–7 条：`blocked_by_running` 不得绕过、`insufficient_resources` 不得硬跑、本地模型会话不要先杀 1234。
- 测试：selftest 35 → **45** 项（审计/预检/复检/失败分类/漂移），`__prober`/`__resourcesProvider` 可注入保证确定性；e2e 仍 7/7。

## 1.0.0 - 2026-12-28

首个可运行版本（独立目录，零第三方依赖）。

### 新增

- **dsh 插件形态**：`package.json`（`type: module`、`dsh.bundle.patch`）+ `cordis.patch.yml`（`insert local-resource-console` + 配置示例与默认探测候选）。
- **能力声明与登记**：`config.declaredCapabilities` 与工具 `lrc_declare_capabilities`；自动探测路径存在性、入口文件、TCP 端口与 HTTP 健康（`/v1/models`、`/system_stats`），写入 `registry.json`。
- **会话侧工具（8 个）**：`lrc_declare_capabilities`、`lrc_status`、`lrc_plan_workflow`、`lrc_acquire`、`lrc_release`、`lrc_update_workflow`、`lrc_suspend_session`、`lrc_resume_session`。
- **互斥租约与等待队列**：`group: gpu` 内同一时刻仅一个能力持有；冲突时挂起会话、保存检查点并排队，释放时把资源授予等待者。
- **会话挂起/恢复**：`agent.steer()`（回退 `followup()`）注入恢复消息；记录 `wakeOk/wakeError`；`lrc_resume_session` 手动兜底；支持显式 `lrc_suspend_session`。
- **工作流**：按目标关键词生成步骤/依赖/可行性；`done/failed/skipped/pending` 更新后重算下一步、阻塞链与 `boundaries`。
- **宿主接入**：`ctx.systemPrompt.section()` 注册策略节；`agent/created` 时注入已登记能力摘要；`ctx.agents.get()` 唤醒。
- **测试**：`test/selfcheck.mjs`（结构）、`test/selftest.mjs`（mock 宿主 35 项）、`test/e2e-dsh.mjs`（真实 dsh + 独立 DSH_HOME + mock LLM，7 项）、`test/mock-llm.mjs`。

### 修复 / 实测记录

- Cordis 要求声明注入：`ctx.systemPrompt` 未在 `inject` 中声明会在插件 apply 时直接报 `cannot get property "systemPrompt" without inject` → `inject = ['tools', 'agents', 'systemPrompt']`。
- 真实 dsh 0.1.5-rc.1 上验证：`dsh plugin --profile headless add .` 安装成功，`--dump-config` 出现 `# == dsh-local-resource-console` 层；headless 会话中 mock LLM 成功调用 `lrc_status` 并收到工具结果。
- 定位并修复：`lrc_update_workflow` 将步骤标 `failed` 时未把该步自身写进 `boundaries`；`lrc_release` 释放后原会话状态未从 `granted` 复位；`lrc_resume_session` 无参时无法唯一确定挂起会话（优先 `suspended` 再 `granted`）。

### 已知边界

- 不自行启停引擎或杀进程（只登记/互斥/协调/挂起恢复）。
- 互斥按组而非显存字节；工作流识别为规则式；宿主 Agent 不在线时无法注入恢复消息（需手动 `lrc_resume_session`）。
