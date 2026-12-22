# AI 助手：上下文、执行和性能约定

右侧抽屉里的助手直连 OpenAI 兼容接口。界面在 `web/lib/ai-*.js`，执行在 `src/core/ai-agent.js`，画布和源码工具在 `src/server.js` 的 `/api/ai/chat`。

## 上下文怎样显示

| 状态 | 外观 | 是否发送 |
| --- | --- | --- |
| 候选 | 虚线芯片 | 否，只预览当前选中的内容 |
| 本轮附加 | 实线芯片 | 是，发送后移除，并显示在那条消息上方 |
| 固定 | 底色加图钉 | 是，跨轮保留 |

- 芯片只写图标和短名称（`ai-chips.js`）。工程里有同名定义时加车型或目录标记，由 `/api/ai/describe` 给出；完整 ID 在提示里。
- 最多两行，放不下的收成「+n」。`fitChips` 是纯函数，性质测试保证不超行、不少放。
- 图标都在 `ai-icons.js`：16 格、线宽 1.5、颜色跟随文字。不要用表情符号或字母代替，测试会检查。
- 样式里不要对消息区使用 `:has()`：流式更新的每一帧都会触发整个面板重算样式（2.4 万字回答的样式耗时 86 ms 会变成 2747 ms）。

## 回答的正文

| 模块 | 负责 |
| --- | --- |
| `ai-markdown.js` | 解析，不碰页面：分块、行内片段、边接收边显示时哪一段已经定下来 |
| `ai-prose.js` | 把块画成元素，只更新最后一块，写好的节点、选区和展开的源码不动 |
| `ai-symbols.js` | 一个名字指工程里的哪一处；同一批名字合成一次询问 |
| `ai-names.js` | 长名字按单词缩短，按实际宽度取写法 |
| `ai-refs.js` | 函数、变量、源码位置、网页各自的样子，复制时还原完整编号 |
| `ai-source.js` | 点源码位置就地展开 |
| `ai-answers.js` | 以上对整个对话生效的部分：名册、点击、宽度、画布方块 |

- 模型和工程里的文字只经过 `ai-dom.js` 的 `h()` 成为文本节点，不拼 HTML。
- 边接收边显示时，出现过的内容不再换样子或换位置。半个反引号、半个路径、没写完的词、还不知道是不是表头的一行先扣住；指代要看清后面是标点还是箭头、并且问清是哪一个才显示（最多等 0.6 秒）；表格写完一次画出。改解析规则后跑 `test/ai-markdown.test.js`，它在每个字符处切断样例回答并比较位置。
- 同名定义从不猜。这一问带入的对象恰好指向一个车型才算确定，否则写「×3」，点开再选；画布上有哪一个不作为依据。
- 两个不同的名字不能缩成同一个写法。
- 样式写在 `web/assistant.css`，全部嵌在 `.ax` 里；主界面里不出现 `.ax`，测试会检查。

## 占用率

`ai-context-usage.js` 估算下一次提问会带上的内容。满格是「窗口 − 预留输出」，与服务端触发裁剪的条件一致；70% 提醒，90% 告警，建议针对占用最多且可以减少的一项。生成中改用服务端随 `metrics.context` 送来的实际构成。

token 估算前后端共用 `ai-tokens.js`，权重由六个常用分词器实测拟合，平均误差约 5%。接口报过实际用量后，本轮按比例修正。

## 执行规则

- 同一步里相邻的只读查询最多 6 个同时执行，结果按原顺序交回。写入、提问、子调查和画布高亮独占执行。
- 模型、比较、画布范围和标注都没变时（`readState`），参数相同的查询不再执行第二次。带 `preliminary`、`variablesPending`、`varAccessPending` 的暂定结果除外。
- 窗口不够时依次：移除较早的对话 → 把本轮较早的工具结果换成摘要 → 缩短最近一步的结果。调用与返回始终成对。
- 429、502~504 和连接重置最多重试两次；已经收到正文就不再自动重试，由界面保留片段并提供重试。
- 只读轮次不向模型列出写入工具；模型仍然发来的写入由执行端拦下，界面提供「切换到修改模式并重做」。

## 工具结果

`ai-tool-view.js` 负责送给模型的样子：4000 字符以内原样发送；更大的先去掉界面专用字段和能从「文件::名称」推出的字段；仍放不下才按同一份额截断，附 `xxxOmitted`、`keptEndLine` 和 `more`（怎样取得其余部分）。界面用的链路卡、导览和高亮走事件，不受影响。

### 步骤的结局

界面不辨认摘要文字。`ai-tool-outcome.js` 为每次调用给出数据，随 `tool_start` / `tool_end` 发送，也随对话保存；没有把握的字段不出现。

| 字段 | 含义 |
| --- | --- |
| `callId` `group` `at` `ms` | 一轮内唯一的编号；同一步模型回复里的调用同组；开始时刻；执行毫秒数 |
| `op` `action` | 动作。同一工具的不同用途分开：`search_source` `trace_downstream` `inspect_layout` `inspect_canvas` |
| `ids` `query` `names` `file` `range` | 对象的完整 ID（最多 16 个）；检索词，或没对上的名字（多于一个时 `names` 列全）；文件；读到的行 |
| `outcome` | `ok` `edit` `dup`（重名或要先选车型）`none`（没找到）`part`（不完整）`some`（部分完成）`fail` `block`（没有执行）。`stop` 由界面在取消时写入 |
| `count` `shown` `total` | 实际总数；只列出一部分时才有后两项。有 `range` 时按行计；子调查是完成数和总数 |
| `reach` `count` `total` | 追踪上游：到达的任务、到第一个任务的调用次数、任务总数。没有到达任务时 `count` 是直接调用者数 |
| `writes` `reads` `tables` `files` `kinds` | 写者和读者数、函数指针表数、改动文件数、标签种类 |
| `candidates` `branches` `parts` | 重名候选或最接近的名字；车型分支；逐个列出没处理的名字、原因和候选 |
| `effect` | 写入前后画布的差别：`added` `removed` `labels` `edges` `edgesRemoved` `moved` `marks` `bookmarks`。没有这一项就是没有变化 |
| `errorCode` `error` | `ambiguous` `notFound` `offCanvas` `readOnly` `noReason`（只问原因）`noTarget`（没指明改哪里）`comparison` `transport` `other`；给人看的原因 |
| `remark` `pending` `reviewing` `repeated` | 补充说明；仍在分析；正在看历史画面；沿用前次结果 |

执行端知道而结果里没有的事实写进 `output._step`（`errorCode` `parts` `facts` `effect`），它不发给模型。中文报错的原因代码写在 `ai-errors.js` 第四列。

`done` 另有 `readComplete`（读过的源码都留在摘录里，界面才能说「提到但没读源码」）和 `endReason`（`length` `filter` `steps` `context`，回答不是自然写完的）。子调查发送 `subagent_start` → `subagent_tool`（正在做）→ `subagent_progress`（做完一步）→ `subagent_end`，都带 `callId`。

新增工具时：

1. 大结果在 `VIEWS` 里给出整理方式，并在 `ai-messages.js` 加 `more.<工具名>`；
2. 只读工具加入 `SUBAGENT_READONLY_TOOLS` 即可并行和去重，前提是没有副作用；
3. 中文报错同时登记到 `ai-errors.js`，否则测试失败；
4. 在 `ai-tool-outcome.js` 的 `TARGETS` / `FACTS` 里写明对象和数量，结果有上限时给出总数。

## 页面查询

| 请求 | 用途 |
| --- | --- |
| `POST /api/ai/describe` `{ names[] }` | 每个名字可能指的全部定义：位置、车型标记、任务周期；文件名同样。`variablesPending` 时变量还没分析完，带 `waitVariables` 再问 |
| `POST /api/ai/source` `{ file, from, to }`、`{ id }`、`{ a, b }` | 源码、所在函数、未提交的旧行（没有基准时不带 `changes`）；两个函数的逐行差别。最多 400 行 |
| `POST /api/ai/undo-state` `{ ids[] }` | `ready` `conflict` `undone` `expired`，与实际撤销使用同一判断 |
| `GET /api/search?q=&kinds=fn,var,file,dir` | 函数、变量、文件、目录和各类总数 |

## 保存

`ai-chats.js` 逐字段校验。旧对话缺少的字段不补默认值，界面据此知道当时没有记录；新增字段要同时写进 `test/ai-chats.test.js` 的往返用例。

## 车型

助手只经 `ai-variants.js` 了解车型。模型带有 `_index.variants`（`none`、`dimensions`、`tag(file)`、`mask(file)`、`select(active)`）时直接采用；没有时按同名定义所在目录的差异区分。`variantLens(model, active)` 的 `active` 形如 `{ 维度编号: 取值 }`，重名候选中恰好一个属于当前车型时自动选它，否则询问用户。

## 首次分析与 Git

首次变量分析和完整 Git 比较在上万个函数的工程里需要几秒到几十秒。查询函数时最多为变量多等 1 秒，`get_git_changes` 最多等 4 秒，之后先返回已知部分并注明，后台算完再次查询即可取得。变量分析在模型请求发出后才启动，不推迟首个字。
