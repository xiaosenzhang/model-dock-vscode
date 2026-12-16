# 模型坞

把 **WorkBuddy 国内版 / WorkBuddy AI 国际版 / 千问办公** 的模型接进 VS Code 自带的 **Copilot Chat 模型选择器**。

登录通过各平台的官方设备授权流程完成，凭据仅保存在扩展自身的数据目录中；扩展可直接使用，无需额外运行本地服务。

- 版本：0.4.2
- 要求：VS Code **1.104+**

## 用法

### 1. 安装

在 VS Code 的扩展视图搜索 **模型坞** 安装，或：

```sh
code --install-extension Jason001.safe-model-dock-vscode
```

离线环境可安装 VSIX：扩展视图右上角 `…` → **从 VSIX 安装…** → 选文件 → 重新加载窗口。

### 2. 登录

1. 命令面板运行 **「模型坞：登录…」**，选渠道（WorkBuddy 国内版 / WorkBuddy AI 国际版 / 千问办公）。
2. 在通知里点 **「打开浏览器」** 完成平台授权，回来后点 **「我已登录」**，扩展轮询拿到令牌。
3. 登录成功后状态栏显示 **「模型坞 N」**。

### 3. 选模型

打开 Copilot Chat 的模型选择器，在 **模型坞** 分组里挑一个即可。模型名前带平台缩写：

| 缩写 | 渠道 | 模型 id 示例 |
| --- | --- | --- |
| `WB` | WorkBuddy 国内版 | `safe_workbuddy/deepseek-v4.1-flash` |
| `WBAI` | WorkBuddy AI 国际版 | `safe_workbuddy-global/deepseek-v4.1-flash` |
| `QW` | 千问办公 | `safe_qwenwork/deepseek-flash` |

免费模型在名字后带 ` · 免费`。

### 4. 常用命令

命令面板（`Cmd+Shift+P`）输入「模型坞」：

| 命令 | 作用 |
| --- | --- |
| 模型坞：登录… | 走设备授权登录某个渠道 |
| 刷新模型 | 重新拉上游模型目录 |
| 检查连接与模型 | 在输出面板打印登录态、目录、可用模型 |
| 选择显示的模型… | 勾选列表，只显示勾中的模型 |
| 恢复默认模型显示 | 清空勾选，回到默认精简规则 |
| 打开扩展设置 | 跳到本扩展的设置项 |
| 模型坞：退出登录 | 删除某个渠道的凭据 |

### 5. 显示哪些模型

默认**显示全部模型**（国际版、国内版、千问办公三组目录里的所有模型）。

想精简：关闭设置 `safeModelDock.showPaidModels`，国际版只显示免费模型、国内版只显示 `deepseek-v4.1-flash`、千问办公只显示 `DeepSeek-V4.1-Flash`。
想自己挑：运行「选择显示的模型…」，结果存进 `safeModelDock.enabledModels`（优先于上面的默认规则）。

## 常见问题

- **状态栏显示「未登录」**：重新运行「模型坞：登录…」。
- **模型没出现**：跑一次「检查连接与模型」；再「刷新模型」；模型选择器有缓存，必要时重新加载窗口。
- **401 / 鉴权失败**：令牌过期或被轮换，重新登录。
- **没有「模型坞」分组**：确认 VS Code ≥ 1.104、Copilot Chat 可用，然后重新加载窗口。

## 隐私

- 只与官方域名通信（`copilot.tencent.com` / `www.workbuddy.ai` / `gateway.qwenwork.cn`）加本机 `127.0.0.1` 回环 shim。
- 凭据只写 `<globalStorage>/workbuddy/`、`<globalStorage>/qwenwork/`（权限 0600），日志不打印令牌。
- 只使用公开的 `vscode.lm.registerLanguageModelChatProvider` API，不用 VS Code 私有 API。
- 不提供购买、充值或绕过计费的能力；收费与否则以上游为准。

## 从源码构建

```sh
npm install
npm run compile
npm test
npm run package
```

运行时无第三方 npm 依赖。WorkBuddy、千问办公 归各自所有者，本扩展与它们无隶属关系；`src/vendor/` 下的协议处理代码为 MIT 许可的第三方来源。
