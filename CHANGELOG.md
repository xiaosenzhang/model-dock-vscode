# Changelog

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
