# DSH Keep Awake

在 DeepSeek Harness 跑任务时，阻止 Windows 11 进入睡眠。

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的宿主插件：只要还有智能体在运行任务，就让系统保持唤醒；全部任务结束后自动释放，恢复你原来的电源策略。

## 为什么需要

Windows 默认在一段时间无操作后进入睡眠，正在运行的长任务会被打断（网络断开、计时器停滞、模型调用失败）。把系统睡眠改成「从不」是全局设置，平时又不想一直不休眠。这个插件只在 DSH 真的有任务在跑时才持有防休眠请求。

## 功能

- 有智能体处于运行状态（包括子代理，以及等待审批或用户回答的回合）时，向 Windows 申请「系统必须保持唤醒」。
- 所有智能体空闲满宽限期（默认 60 秒）后自动释放请求。
- 默认只保持系统唤醒，**不**阻止关闭屏幕；屏幕仍按原电源设置关闭。
- 插件停用、卸载时立即释放。
- DSH 宿主异常退出时，辅助进程会检测到父进程消失并自行退出，不会让电脑一直无法睡眠。
- 不修改电源计划、不修改注册表、不申请管理员权限。

## 安装

需要 DeepSeek Harness **0.4.0-rc.1+**（0.4.x）和 Windows。

1. 克隆或下载本仓库：

   ```bash
   git clone https://github.com/hiwujie/dsh-keep-awake.git
   ```

2. 打开 DSH → **设置 → 插件 → 添加插件**，选择仓库目录（包含 `package.json` 的那个目录）。
3. 插件列表中会出现 **「任务运行时防休眠」**，确认它处于启用状态即可，无需重启。

> 插件会出现在所有会话的插件列表里；在插件页停用它，就会立刻释放防休眠请求。

## 配置

默认配置随插件一起安装。需要调整时，可在插件的配置行中修改：

| 键 | 默认值 | 说明 |
|---|---|---|
| `idleReleaseSeconds` | `60` | 最后一个智能体空闲后，继续保持唤醒的秒数。范围 0–3600，`0` 表示立即释放 |
| `keepDisplayOn` | `false` | 设为 `true` 时同时阻止关闭屏幕 |

示例：

```yaml
- id: keep-awake
  name: dsh-keep-awake
  config:
    idleReleaseSeconds: 300
    keepDisplayOn: false
```

## 工作原理

Windows 宿主进程里没有原生的电源接口，因此插件在第一个智能体进入 `running` 时启动一个隐藏的 PowerShell 辅助进程：

1. 辅助进程调用 `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`，并在调用线程上保持该请求。
2. 插件通过 `agent/status` 事件跟踪所有存活智能体的状态；全部变为 `idle` 并超过宽限期后，终止辅助进程，请求随之释放。
3. 辅助进程每 3 秒检查一次父进程（DSH 宿主）是否仍在运行；父进程消失后它会退出并清除请求。

插件不写入任何会话数据，也不向模型注入内容。

## 限制

- 只在 Windows 上生效；其他系统上插件加载后不做任何事。
- 只跟踪智能体状态。不由智能体回合驱动的后台作业、常驻终端不会单独触发保持唤醒。
- 合盖、按电源键等硬件动作仍由 Windows 电源设置决定。跑长任务时如需合盖继续，请另外把「合盖时」设为「不采取任何操作」（接通电源时）。
- 任务运行期间屏幕仍可能按原设置关闭（这是有意的）；关闭屏幕不会中断任务。

## 开发与测试

```bash
npm test
```

测试会用一个模拟的 Cordis 上下文驱动真实插件，并真实拉起 PowerShell 辅助进程，验证「运行 → 持有」「空闲宽限 → 释放」「新任务 → 重新持有」「卸载 → 清理」。测试仅在 Windows 上执行，其他平台会跳过。

## English

A DeepSeek Harness host plugin that keeps Windows 11 awake while any agent is running. It holds `SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)` through a hidden PowerShell helper and releases it after all agents have been idle for a grace period (60 s by default). The screen may still turn off. Windows only.

Install: clone this repository, then in DSH open **Settings → Plugins → Add plugin** and pick the repository directory. Configure `idleReleaseSeconds` and `keepDisplayOn` in the plugin's config row.

## License

[GPL-3.0-only](LICENSE)
