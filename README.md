# DeepSeek 步骤确认

使用 DeepSeek 模型时，在智能体循环进入每一个模型步骤之前，先把上一步的“决定”压成一句中文交给你确认；没有可审阅内容时不会打扰你。

## 它做什么

智能体每完成一步（一次模型请求及其工具调用）后，下一步开始前会弹出一张确认卡片：

- **标题**：`步骤确认`
- **问题**：`继续第 N 步（第 M 轮）？`
- **详情**（刻意做小，便于扫读）：
  - `模型：provider / model`
  - `上一步结论`：一句话中文结论，由同一模型路由即时生成（见下方“额外请求”）
  - `上一步调用`：每个工具一行，带参数预览和执行结果，例如 `pwsh`：`python pdf_extract.py …` → 失败：命令超时
  - 不重复展示可见输出（对话里已经有了）；需要时用 `reasoningMode` 附上思考原文
- **选项**：`继续`、`本轮跳过`（本回合后续步骤不再确认）、`停止`（结束本回合）

原始思考（reasoning）默认**不展示**：它是英文长文，塞进卡片反而难以查看。需要时把 `reasoningMode` 设为 `tail`（只贴结尾一小段）或 `full`（按 `maxDetailChars` 截断）。

## 何时不打扰

- 上一步有「卡片能展示的内容」时弹卡片：可见输出，或由思考生成的结论。只有既没思考也没文字的纯工具步骤才跳过（`skipWhenEmpty`）。
- 本轮第 1 步默认不确认（`confirmFirstStep`）；打开它才会在回合开始时问一次。
- 选择 `本轮跳过` 后，本回合剩余步骤直接放行；下一回合重新开始确认。
- 非 DeepSeek 路由不拦；子智能体会话不拦（委派会话里无法向用户提问）。

## 额外请求

卡片里的“一句话结论”是独立的一次性模型调用（`ctx.llm.stream()`，同一 provider / model）：不写入会话日志、不改变本回合的请求，失败时静默降级为“（摘要不可用）”，确认照常进行。不想要这次调用就设 `summary: "off"`。

**不做截断**：上一步的思考与输出会**全量**送入。内容超过 `summaryChunkChars` 时改为分块归纳——按 `summaryMaxChunks` 均分成若干段（并行度 `summaryConcurrency`），每段提炼最多 3 条中文要点，再把要点归并成一句话。短步骤仍是单次请求。

## 配置

在档案补丁（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）里改写这一行的 `config` 即可；未写的字段取默认值：

```yaml
- id: deepseek-step-guard
  name: dsh-deepseek-step-guard
  config:
    confirmFirstStep: true
    reasoningMode: tail
```

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后插件完全不介入 |
| `providerPattern` | `"deepseek"` | provider 正则；空字符串表示不按 provider 过滤 |
| `modelPattern` | `"deepseek"` | model id 正则；空字符串表示不按 model 过滤 |
| `confirmFirstStep` | `false` | 是否也确认本轮第 1 步 |
| `skipWhenEmpty` | `true` | 上一步既没思考也没可见输出（纯工具步骤）时不弹卡片 |
| `reasoningLanguage` | `"chinese"` | 往系统提示词加一句“用简体中文思考”；`off` 则不加 |
| `reasoningMode` | `"off"` | 思考原文：`off` 不显示、`tail` 只显示结尾、`full` 从头截断显示 |
| `maxDetailChars` | `400` | `tail` / `full` 的思考、输出摘录上限（120–20000） |
| `maxTools` | `6` | 最多列出的调用条数（0–50） |
| `showToolArguments` | `true` | 是否显示工具参数预览 |
| `showSuccessResults` | `false` | 成功时是否也贴结果正文（默认只写“成功”） |
| `showToolResults` | `true` | 是否显示工具执行结果 |
| `maxArgChars` | `160` | 参数预览字符上限（20–2000） |
| `maxResultChars` | `160` | 结果预览字符上限（20–2000） |
| `pathSegments` | `2` | 参数与结果里的绝对路径只保留末尾 N 段（`0` 保留完整路径，1–12） |
| `summary` | `"llm"` | 是否生成中文一句话结论：`llm` 或 `off` |
| `summaryMaxChars` | `120` | 结论的字符上限（20–400） |
| `summaryTimeoutMs` | `8000` | 每次结论请求的超时（500–60000） |
| `summaryChunkChars` | `3000` | 超过这个字符数就分段归纳（500–20000） |
| `summaryMaxChunks` | `6` | 最多分几段，即最多几次归纳请求（1–20） |
| `summaryConcurrency` | `2` | 同时进行的归纳请求数（1–6） |
| `onUnavailable` | `"continue"` | 没有可用答题界面（无人值守）时：`continue` 放行，`reject` 结束本回合 |
| `header` | `"步骤确认"` | 卡片标题 |
| `approveLabel` / `skipLabel` / `rejectLabel` | `"继续"` / `"本轮跳过"` / `"停止"` | 三个选项的文案，必须互不相同 |
| `approveDescription` / `skipDescription` / `rejectDescription` | 见源码 | 选项说明 |

## 边界与限制

- 确认的是“下一步”，不是“上一步的动作”：上一步思考产生的工具调用在上一步内已经执行，这张卡片只能阻止进入下一步。要拦截工具调用本身，应当在 `tools/pre-execute` 上另做一层。
- 结论由模型生成，是转述而不是原文；需要核对原文时临时设 `reasoningMode: tail`。
- 卡片由 `user-questions` 服务与 Web 版 `ask_user_question` 面板承载；没有已连接界面时按 `onUnavailable` 处理。
- 在输入框里打的字会作为一条**实时纠正**注入到下一步，模型立即按它执行；只有明确选「停止」才结束本回合。
- 会话日志里不会新增自定义事件类型：插件只读取已有的 `assistant/message`、`tool/call` 事件，并在 `agent/pre-step` 上做决策。
