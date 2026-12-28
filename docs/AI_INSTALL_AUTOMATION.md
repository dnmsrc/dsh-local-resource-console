# 给 AI 的自动化任务：沙盒验证并安装 dsh 插件「本地资源自动调度控制台」

> **用法**：把下面「任务正文」整段复制给另一个 AI（会执行 shell 的 Agent）。它应当先完成沙盒验证，全部通过后再安装到 `headless` profile 并汇报。

---

## 任务正文

【任务】在沙盒中验证并安装 dsh 插件 `dsh-local-resource-console`（本地资源自动调度控制台），完成后按本节末尾格式汇报。

- 插件目录：`C:\path\to\dsh-local-resource-console`
- 目标 profile：`headless`（不要把 desktop 也一起改；若要改 desktop，需用户另行确认）
- 所有命令在 PowerShell 中执行，先设置：`$env:DSH_HOME = "$env:USERPROFILE\.dsh"`
- 前置检查：`node --version` ≥ v20、`pnpm --version` 可用、`dsh --version` 可用（带 `DSH_HOME`）。任一不满足就停止并汇报。

### 红线（必须遵守）

1. 不修改 `C:\path\to\local-gpu-orchestrator`（老项目，另一个 AI 在用）。
2. 不启动/停止任何真实引擎（Strata 1234、ComfyUI 8188、训练脚本），不占 GPU，不跑训练。
3. 不读取、不修改 `C:\comfyui\lora-training` 与 `D:\model` 下的任何数据或配置。
4. 只允许修改 `headless` profile 的 `package.json` / `cordis.patch.yml` 和插件自己的数据目录 `%USERPROFILE%\.dsh\data\dsh-local-resource-console\`；改 profile 文件前必须先备份。
5. **不要递归删除 `test-home\`**：其中 `test-home\profiles\node_modules\@deepseek-ai` 是指向 `%USERPROFILE%\.dsh\profiles\node_modules\@deepseek-ai` 的目录联接（junction），递归删除可能伤到真实 dsh 安装。需要清理沙箱时只删 `test-home\profiles\headless`、`test-home\data`、`test-home\*.log`。
6. 任一步失败：停在原地，做回滚（恢复备份 / `dsh plugin --profile headless remove dsh-local-resource-console`），如实汇报失败原因，不要硬装。

### 第一步 · 沙盒验证（必须先做，全部通过才允许安装）

```powershell
Set-Location "C:\path\to\dsh-local-resource-console"
node test/selfcheck.mjs    # 期待末行 25/25 PASS
node test/selftest.mjs     # 期待末行 98/98 PASS
node test/e2e-dsh.mjs      # 期待末行 7/7 PASS
```

说明：

- `test/e2e-dsh.mjs` 自带独立沙箱：在 `test-home\` 准备独立 `DSH_HOME`（不碰 `~\.dsh`）、起 mock LLM（`127.0.0.1:8791`）、跑真实 `dsh --profile headless` 会话并断言模型成功调用 `lrc_status`、初始化探测登记了 `registry.json`。
- 若 `8791` 被占用，先查明并释放该端口（仅释放你自己的进程），或直接汇报端口冲突后停止。
- 三次输出末尾的 PASS 计数必须记入汇报；任一 FAIL → **停止，不进入第二步**，把 FAIL 行原文贴出来。

### 第二步 · 安装到 headless profile

```powershell
$env:DSH_HOME = "$env:USERPROFILE\.dsh"
$prof = "$env:DSH_HOME\profiles\headless"
Copy-Item "$prof\cordis.patch.yml" "$prof\cordis.patch.yml.bak-lrc-20261228" -Force
Copy-Item "$prof\package.json"      "$prof\package.json.bak-lrc-20261228"      -Force

dsh plugin --profile headless add "C:\path\to\dsh-local-resource-console"

# 验证（必须出现插件层）
dsh --profile headless --dump-config | Select-String "local-resource-console"
```

通过标准：输出里出现 `# == dsh-local-resource-console`、`- id: local-resource-console`、`name: dsh-local-resource-console`；且 `$prof\package.json` 的 `dsh.profile.bundles` 里 `dsh-local-resource-console` **只出现一次**。

### 第三步 · 声明本地能力（profile 覆盖配置）

编辑 `$prof\cordis.patch.yml`：若原文件是空数组 `[]`（或只有注释），整份替换为下面内容；若已有其它数组条目，则在数组末尾**追加**这一条（保持 YAML 合法、不要出现两个 `id: local-resource-console`）：

```yaml
- id: local-resource-console
  config:
    declaredCapabilities:
      - local_llm
      - comfyui
      - id: lora_training
        appPath: C:/comfyui/lora-training
    autoProbe: true
    suspendOnConflict: true
```

然后验证：

```powershell
dsh --profile headless --dump-config | Select-String "declaredCapabilities" -Context 0,6
```

通过标准：插件层 config 里能看到 `declaredCapabilities`（`local_llm`、`comfyui`、`lora_training`）。

### 第四步 · 安装后核对（不启动真实模型、不写真实会话）

```powershell
# 1) 与备份做 diff，确认只改了预期的内容
Compare-Object (Get-Content "$prof\package.json.bak-lrc-20261228") (Get-Content "$prof\package.json")
Compare-Object (Get-Content "$prof\cordis.patch.yml.bak-lrc-20261228") (Get-Content "$prof\cordis.patch.yml")

# 2) 确认没有把插件重复挂两次
Select-String -Path "$prof\cordis.patch.yml" -Pattern "local-resource-console"

# 3) 记录当前数据目录状态（首次真实会话后才会生成 registry.json）
Test-Path "$env:DSH_HOME\data\dsh-local-resource-console"
```

注意：不要为了让 `registry.json` 生成而启动真实会话或真实模型；真实 profile 的验证到此为止（沙盒已覆盖端到端）。

### 汇报格式（发给用户）

- 沙盒结果：`selfcheck __/25`、`selftest __/98`、`e2e __/7`（附末行原文）
- 安装结果：`bundles` 是否含 `dsh-local-resource-console`（一次）、`--dump-config` 是否出现 `# == dsh-local-resource-console`
- 配置结果：`cordis.patch.yml` 最终是哪种（替换 `[]` / 追加）与 `declaredCapabilities` 内容
- 备份路径：`cordis.patch.yml.bak-lrc-20261228`、`package.json.bak-lrc-20261228`
- 成功/失败结论；若失败，给出失败命令、原始报错、已做的回滚动作

### 给用户的后续使用提示（写进汇报末尾即可，不要代用户执行）

- 重启/新开 `headless` 会话后，插件会自动注入「本地资源调度台已就绪 + 已登记能力」；可用自然语言让 AI 调 `lrc_status` 查看状态、`lrc_plan_workflow` 规划、`lrc_acquire` / `lrc_release` 切换能力、`lrc_update_workflow` 更新进度。
- 插件不会自行启动/停止任何引擎；真正执行仍由会话里的 AI 或老调度台完成。
- 卸载：`dsh plugin --profile headless remove dsh-local-resource-console`，再用备份覆盖 `cordis.patch.yml` / `package.json`。

---

## 备注（给用户，不用发给 AI）

- 需要改装 desktop 时，把文中 `headless` 全部换成 `desktop`，并提醒用户重启桌面端；`desktop` 的 `cordis.patch.yml` 很长，**只能追加**条目，绝不能整份替换。
- 本文件与 `README.md` 的「安装」「测试」两节一致；测试命令均已在本机实测通过（25/25、98/98、7/7，v1.6.3）。
