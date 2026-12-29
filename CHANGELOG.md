# Changelog

## Unreleased（本地分支，基于 0.7.1，版本号保持不变以便继续接收上游更新）

- **Trae CN 支持个人账户登录**：「模型坞：登录…」把 Trae CN 拆成 **「个人账户」** 与 **「企业账户」** 两个入口，分别走 `www.trae.cn` 消费级授权页与企业控制台授权页；此前的行为等价于企业入口，保持不变。
  - 授权成功后仍由回调的 host 提示自动判定账户类型，模型目录、SOLO 对话、令牌设备绑定续期与用量逻辑复用既有实现。
  - 个人/企业共用同一渠道（模型选择器入口与本地凭据槽不变），一次只保留一份 Trae CN 凭据；跨账户类型切换登录会二次确认并替换本地凭据。
  - 插件使用自己生成的独立设备会话，登录不会覆盖、也不会退出本机官方 TRAE 客户端的登录状态。
  - 「检查连接与模型」会输出当前 Trae CN 是个人账户还是企业账户。
- README 补充 Trae CN 个人/企业账户登录说明。

## 0.7.1

- 更新扩展后若检测到版本变化，提示「重启扩展宿主」按钮，避免 vendor 声明变更后用户以为更新没生效。

## 0.7.0

- **模型选择器按平台拆分**：移除汇总入口，改为 4 个独立平台入口（WorkBuddy / WorkBuddy AI / 千问办公 / Trae CN），各带官方品牌图标，模型名保持干净。
- 声明 `capabilities.agentsWindow.supported: true`，默认支持在 Agents 窗口运行，无需手动配置 `extensions.supportAgentsWindow`。
- **模型显示规则简化**：默认显示全部模型；「选择显示的模型…」改为维护隐藏黑名单（`safeModelDock.hiddenModels`），上游新上架模型会自动显示；新增统一的 `safeModelDock.freeOnly` 开关（只显示免费模型），替代旧的 `showPaidModels` / `enabledModels` 双配置，并自动迁移旧设置。
- README 增加模型选择器截图，补充隐私说明。

## 0.6.0

- **新增 Trae CN 渠道**：参考薪灵「安全模型坞」的 `traecn-direct` 车道，将 Trae CN（trae.cn 国内版）接入 VS Code 模型选择器。
  - 浏览器授权登录（本机回环回调），令牌只保存在扩展自己的 `<globalStorage>/traecn/` 数据目录；支持设备绑定续期。
  - 使用账号实时目录，按上游声明展示上下文窗口、输出上限、图片输入和思考等级；支持模型目录刷新、登录状态检查与退出登录。
  - 通过扩展内回环 OpenAI-compatible shim 调用 Trae 的 SOLO SSE 接口，支持流式文本、工具调用和推理档位映射。
  - Trae CN 为付费车道：默认显示全部模型；关闭 `safeModelDock.showPaidModels` 后不显示，仍可用「选择显示的模型…」显式勾选。
  - 模型名与详情显示 Trae 上游 `features.consumption_rate.data.rate` 对应的消耗倍率（如 `x0.12` / `x0.78`）；上游未声明的模型显示「未标注价格」。
- 新增 Trae CN 的模型转换、shim 与扩展契约测试；补充第三方许可说明。

## 0.5.0

- **思考等级**：WorkBuddy 国内版 / WorkBuddy AI 国际版 / 千问办公 的模型现在都能在模型详情里选择推理强度。
  - WorkBuddy 按目录声明的 `supportedEfforts` 生成档位（Low / Medium / High / Extra high / Max）。
  - 千问办公按上游 `thinking_policy` 生成档位（Low / Auto / High），选择后会映射成上游的 `parameters.reasoning_effort`；没有策略声明的思考模型使用 Low / Medium / High / Max 通用档位。
- **上下文窗口**：模型声明上下文时改用上游给出的最大长度，不再用客户端默认档（例：Hy4 flash 由 300K 提升到 960K，DeepSeek-V4.1-Flash 提升到 1M）。实测确认上游有更低硬上限的模型（`hy3`、`minimax-m3.1-flash`）仍按实测值收敛。
- **模型列表**：模型名后直接显示消耗倍率（`x0.03` / `x6.67`），免费模型显示 `free`；渠道前缀（`WB` / `WBAI` / `QW`）移到 tooltip，列表更紧凑。
- 修复契约测试对旧显示规则的断言；上游日额度耗尽（HTTP 429）时跳过实时调用校验，不再误报失败。

## 0.4.2

- 设置 `safeModelDock.showPaidModels` 默认改为开启：默认显示三个渠道的全部模型。
- 补齐 Marketplace 元数据（仓库链接、横幅配色），README 增加扩展市场安装方式。
- 发布者 ID 为 `Jason001`（扩展 ID `Jason001.safe-model-dock-vscode`）。

## 0.4.1

- 图标改为 Apple 风格：渐变底板 + 白色等距立方体。

## 0.4.0

- 图标改为青蓝单色系。

## 0.3.7 – 0.3.9

- 发布者与作者改为 Jason，扩展 ID 随之变为 `Jason.safe-model-dock-vscode`。
- 图标改为等距立方体造型。

## 0.3.4 – 0.3.6

- 显示名改为「模型坞」，输出通道名称同步。
- 清理未使用的 vendored 文件。

## 0.3.0 – 0.3.3

- 模型目录刷新、模型筛选与设置项完善。

## 0.2.0

- 改为在扩展宿主进程内直连上游，不再依赖外部本地网关。

## 0.1.x

- 初始版本。
