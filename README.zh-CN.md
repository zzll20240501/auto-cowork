# auto-cowork（中文说明）

[English](README.md) ｜ 中文

> **本页是中文摘要，不是逐句译文。** 权威内容以英文 [README.md](README.md) 与 [PROTOCOL.md](PROTOCOL.md) 为准；
> 两者不一致时以英文版为准。本页对应 `README.md` 的同一提交。

## 这是什么

给 agent 加一个"第二意见"：主代理先独立成稿，另一个模型在**看不到草稿**的前提下挑错，
主代理再逐条核验、裁决、交付。

重点不是"多问一个模型"，而是**让复核这件事可被审计**——有闸门、有状态、有交付物、有成本台账。

## 能装在什么环境

| 环境 | 支持 | 怎么用 |
|---|---|---|
| **DeepSeek Harness（DSH）** | ✅ 主要目标 | 装成技能，一句话触发 |
| 其它 agent harness | ✅ | 按 `PROTOCOL.md` 自己实现，或直接调 `cowork.mjs` |
| 纯命令行 | ✅ | `cowork.mjs` 单文件、零依赖 |
| 硬性要求 | Node ≥ 18，一个第二模型的 API 密钥 | 不需要 GPU、不需要构建、不需要装包 |
| 不负责 | 模型托管、检索、跨机协作 | 见「已知边界」 |

不绑定厂商：`providers.json` 里登记了十个别名（`kimi`、`gpt`、`claude`、`deepseek`、`qwen`、`glm`、`doubao`、`hunyuan`、`grok`、`gemini`），每个写了端点和密钥位置。
其中只有 `kimi` 经作者端到端实测，其余按厂商文档登记，首次用请带小额 `--max-spend` 试一次。

**默认模型**：`kimi-k3.2-flash`（2026-12-30 起；之前是 `kimi-k3.1-pro`）。已验证可调用、回归通过，但**尚未**与 k3.1-pro 做同题质量对比。切回：`--model kimi-k3.1-pro`（优先级最高）或 `KIMI_MODEL=kimi-k3.1-pro`。

## 安装：让 agent 自己装

把下面这句直接发给你的 agent（任何能执行 shell 的 harness 都行）：

> 把 `https://github.com/zzll20240501/auto-cowork` 装成 DSH 技能：克隆到 `~/.dsh/skills/auto-cowork`，
> 把我的 Kimi 密钥写到 `~/.dsh/secrets/kimi.key`（权限 600），然后在该目录跑 `node selftest.mjs`，
> 确认输出 `pass=126 fail=0`。密钥不要提交到任何地方。

### 同样的事手工做（以 DSH + Kimi 为例）

```bash
# 1) 安装
git clone https://github.com/zzll20240501/auto-cowork.git ~/.dsh/skills/auto-cowork

# 2) 给第二模型一个密钥——这是整个流程唯一需要保管的东西
mkdir -p ~/.dsh/secrets
printf '%s' "$KIMI_API_KEY" > ~/.dsh/secrets/kimi.key && chmod 600 ~/.dsh/secrets/kimi.key

# 3) 先验证，不花钱
cd ~/.dsh/skills/auto-cowork && node selftest.mjs        # 期望：pass=126 fail=0
```

密钥不会进仓库，也不会进发给第二模型的任务包。`cowork.mjs --list-providers` 会列出已登记的厂商与密钥查找顺序
（`COWORK_KEY_<大写别名>` 环境变量 → `keyFile` → 默认路径）。

## 怎么调用：说话，不用记参数

装好之后，**说一句话就触发**：

| 你说 | 效果 |
|---|---|
| `开启kimi协作：<你的任务>`<br>`启动kimi协作：…`<br>`开始kimi协同：…`<br>`调用kimi协同：…` | 中文触发 → 中文交付 |
| `start kimi cowork: <your task>` | 英文触发 → 英文交付（任务包也用英文写） |
| `调用自我协同：<你的任务>`<br>`start self cowork: <task>` | 免费模式：同模型、新上下文、匿名稿，**不调外部 API、费用 0** |

**厂商词**：把 `kimi` 换成任意已登记别名——`gpt`、`deepseek`、`qwen`、`glm`、`doubao`、`hunyuan`、`grok`、`gemini`。
别名决定端点与密钥。（`claude` 已登记但会被拒绝：Anthropic 的 Messages 协议与 OpenAI 不兼容，本引擎调不了，
`--list-providers` 里会明确说明。）

**动词**：开启 / 启动 / 开始 / 调用 完全等价；协作与协同也等价。英文对大小写、空格、全角冒号不敏感。

**语言**：跟随触发语言。中文进 → 全程中文出；英文进 → 全程英文出（包括发给第二模型的任务包）。

## 不用 DSH 也能用

这里没有任何东西依赖 DSH。`SKILL.md` 是流程说明，`PROTOCOL.md` 是与厂商、harness 都无关的规范，可以自己照着实现；
`cowork.mjs` 是一份能直接跑的参考实现。

### 参考实现（给实现者）

```bash
# 1) 先看这次调用要花多少钱——只打印估算，不发请求
node cowork.mjs --file pack.md --ask "审一下这份证据链" --dry-run

# 2) 真正调用；状态文件是闸门能生效的前提
node cowork.mjs --file pack.md --ask "审一下这份证据链" --session s.json --out memo.md

# 3) 实际花了多少
node cowork.mjs --session-report s.json
```

包体积会自动决定档位（`light` / `normal` / `heavy`）；超过上限直接拒绝，不截断。完整参数见 `node cowork.mjs --help`。

## 成本

**本仓库不公布单次价格**——它取决于你的服务商单价、你的推理强度设置、以及你的包有多大，
写一个数会误导大多数读者。

要看自己的：`--dry-run` 会按你这次的参数打印估算，且不发请求。

三条与厂商无关的事实：

1. **输出额度是天花板，不是购买量**——用不完不收费；给小了只会买到"撞顶 + 空正文 + 照付"。
2. **超时是付费的等待**——模型在上限内持续推理并全程计费，所以放宽额度比放宽超时安全。
3. **推理强度是最大的杠杆**——它决定了账单的量级，其余都是零头。

## 仓库内容

| 文件 | 作用 |
|---|---|
| [PROTOCOL.md](PROTOCOL.md) | 协议规范（与实现解耦）——想理解设计，读这一个就够 |
| `SKILL.md` | 技能入口：触发词、流程、闸门、交付格式 |
| `cowork.mjs` | 参考引擎：单文件、零依赖、Node ≥ 18 |
| `selftest.mjs` | 回归测试（126 项断言，零 API 成本）+ `mock-server.mjs` |
| `providers.json` / `prices.json` | 厂商注册表（只记端点与密钥位置）与价目表 |
| [AUTHORS.md](AUTHORS.md) | 作者与引用方式 |

## 已知边界

单机单目录，不做跨机互斥；第二模型无检索能力，**事实类问题不外包**；不做流式增量落盘。

## 许可

**Apache License 2.0**，全文见 [LICENSE](LICENSE)。选它而非 MIT，是因为本仓库含方法性协议设计
（闸门表、状态机、失败分派），Apache-2.0 第 3 条提供明确的专利授权。

Copyright 2026 张亮（Zhang Liang）· ORCID [0000-0003-4396-9199](https://orcid.org/0000-0003-4396-9199)

## 项目性质

本项目为作者**个人独立项目**，不代表、也不受任何机构背书或支持；文中观点仅代表作者本人。
代码与协议的著作权归作者个人所有，按 Apache-2.0 授权使用。
