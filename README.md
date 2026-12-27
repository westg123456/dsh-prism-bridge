# Prism Bridge for DeepSeek Harness

**Windows · DSH 0.4.0-rc.1 · v2.5.0**

用一句话让 DSH 读取 GraphPad Prism 数据、核对 Excel 内嵌图或绘制论文组合图。14 个工具可以分别使用，原生 Prism 和本地 Python 绘图环境按需安装。

Prism Bridge adds 14 tools for Prism data, native Windows graph automation, Excel review and publication figures. It is an independent community project. GraphPad Prism is a separate product.

![Synthetic four-panel example with a dose curve, dot plot, box plot and violin plot](assets/four-panels.png)

[四联图合成数据](examples/four-panels.json) · [安装包和校验值](https://github.com/westg123456/dsh-prism-bridge/releases/tag/v2.5.0) · [问题反馈](https://github.com/westg123456/dsh-prism-bridge/issues)

## 安装 | Installation

在 DSH Desktop 的插件管理器中添加下面的 GitHub Release 安装包地址。已有本地开发版的用户，请先停用旧版，以免重复注册同名工具。

Install the release tarball using the DSH plugin manager. Disable any previous local copy before enabling this package.

```text
https://github.com/westg123456/dsh-prism-bridge/releases/download/v2.5.0/dsh-prism-bridge-2.5.0.tgz
```

有 DSH 命令行时，也可以将下方的 `desktop` 替换成实际配置名。

```powershell
dsh plugin --profile desktop add https://github.com/westg123456/dsh-prism-bridge/releases/download/v2.5.0/dsh-prism-bridge-2.5.0.tgz
```

| 用途 | 运行条件 |
|---|---|
| 读写 PZFX、检查工作簿、读取已导出的结果 | Windows 版 DSH，插件已包含 XML 解析库 |
| 原生可编辑图、原生重算及工作簿回填 | 用户自行安装的 GraphPad Prism。已用 Windows 版 Prism 8.0.1 验证。OLE 回填还依赖 Windows 的 .NET Framework 编译器 |
| 论文组合图和本地拟合 | 另装下方的 Python 环境。只用上述功能时可跳过 |

### 可选绘图环境 | Optional renderer

从同一版本的 [Release](https://github.com/westg123456/dsh-prism-bridge/releases/tag/v2.5.0) 下载 `setup-publication.py`。在脚本所在目录用标准 Windows x64 CPython 3.14 执行一次。脚本从 PyPI 下载并核对固定版本的 13 个依赖，在用户目录创建独立环境。插件安装本身不执行联网安装脚本。

For `prism_publication`, download the setup script and run it with standard Windows x64 Python 3.14. The optional installer checks wheel hashes and uses a per-user virtual environment.

```powershell
py -3.14 -I .\setup-publication.py
```

默认位置为 `%USERPROFILE%\.dsh\prism-bridge\prism-science-py250`。自定义位置时，给安装脚本和 DSH 进程设置相同的 `PRISM_BRIDGE_RUNTIME` 环境变量，值为虚拟环境根目录的绝对路径。

### 安装后试用

先请 DSH “调用 prism_probe 检查版本和 Prism 路径，再列出论文绘图预设”。若要试画，使用本仓库的合成数据，给 `prism_publication` 加上指向新目录的 `outDir`。

下文路径都是示例。操作真实工作簿前先预览对象和单元格，确认对应关系后写入新文件。工具会把结构化数据返回 DSH，模型可见的内容取决于你的 DSH 会话和模型设置。请勿把未脱敏的工作簿、日志、样本或会话上传到公开 Issue。

The tools return data to DSH. Check model and data-sharing settings before using sensitive material. Use synthetic or redacted files in public issues. See [third-party notices](THIRD_PARTY.md).

## 在 DSH 中画论文图

可以直接说“用这个 PZFX 的第 1 张表画散点叠加柱图，显示均值、SD 和 n。不做统计检验。按 85 mm 单栏排版，导出 PDF 和 600 dpi TIFF，保留源数据。”

也可以说“把四张图排成两行两列，自动标 A 到 D。第一张用抑制型 4PL，X 是原始浓度，单位 nM。其余依次是散点柱图、箱线图和小提琴图。图宽 180 mm，Arial 8 磅，输出 SVG、PDF 和 PNG。”

`examples/four-panels.json` 是可复测的合成数据示例。给它加上指向新目录的 `outDir` 即可运行。以下是单栏图示例，其中 P 值仅用于演示。

```json
{
  "outDir": "D:/work/Fig1",
  "preset": "single",
  "formats": ["svg", "pdf", "tiff"],
  "style": {"dpi": 600, "fontSize": 8, "palette": ["#176B87", "#C65C2A"]},
  "panels": [{
    "type": "bar",
    "title": "相对信号",
    "yTitle": "信号 (a.u.)",
    "ys": {"对照": [5, 7, 6, 5], "实验": [8, 9, 9, 11]},
    "error": "sd",
    "comparisons": [{"a": "对照", "b": "实验", "p": 0.012}],
    "significance": "exact"
  }]
}
```

### 图形与数据

- 每个面板选择 `dose`、`xy`、`bar`、`box`、`violin` 或 `image`。输入 `ys`，曲线另填 `x`。XY 的重复值用子列表示，例如 `{"A":[[1,2,3],[2,3,4]]}` 代表三个 X 水平各有两个观测。组名需唯一。若源表列名重复、为空或需要缩写，请按原顺序提供 `seriesNames`。比较时用显示名，导出数据表沿用原名。空值用 `null`，排除项用与原数据形状一致的 `excluded` 子列布尔数组和 `xExcluded`。
- 也可用 `path` 指向 PZFX、PZT 或 XML 的原始数据表。原生文件中的普通 X 和扩展 X 列会逐格核对，数值或排除标记有差异时停止。多表用 `table`（从 1 开始）或 `tableId` 选表。二进制工程可先用 `prism_read_native` 转换。图片面板直接使用 PNG 或 TIFF，按原比例放置。原图保留，低分辨率时给出提示。
- `dose` 需要 `direction` 和 `unit`。下降用 `inhibition` 得到 IC50，上升用 `stimulation` 得到 EC50。原始浓度用 `inputScale: "raw"`，已经取常用对数的输入用 `"log10"`，坐标范围和输出均按原单位。对数轴上不放零浓度，单独展示对照组，或明确标记排除。默认四参数模型每条曲线至少需要五个不同有效浓度。若原模型固定斜率，选 `model: "3pl"`，抑制型固定为 −1，刺激型固定为 +1，至少四个不同有效浓度。
- 拟合在本机使用 SciPy 非线性最小二乘。各有效观测等权，图上显示各 X 的均值。四参数模型的上下平台、对数中点和斜率都参与拟合。斜率绝对值限制在 0.01 到 25，中点允许在测量区间两侧各延伸五个数量级。对数中点用局部雅可比和 t 分布近似区间，再换回原单位。残差为零或结果不稳时可无区间。外推、靠近边界或难以确定参数等情形会提示复核。需要 GraphPad 原生方程、约束或原生置信区间时请使用原工程的 `prism_render` 和 `prism_read_result_table`。
- 默认柱图和曲线显示均值及样本标准差。可用 `error` 选择 `sd`、`sem`、`ci95` 或 `none`。单个观测不画误差线。箱线图显示中位数、四分位数和 1.5 IQR 内的最远观测。小提琴图使用 Scott 带宽，在实际观测范围内显示密度、中位数和四分位距，至少三个非恒定观测。横向散开不改变数值。n 统计有效观测数，曲线按 X 水平给出，不能据此判断生物学重复是否独立。
- 默认不做组间检验。传入最终 `p` 时原样使用，不再调整。明确要求计算时，每对指定 `test: "welch"` 或 `test: "paired"`。后者按原始同行的完整配对计算，配对行号在详细结果中。两者均为双侧，同一面板多次计算用 Holm 校正，每个面板只用一种方法。星号从一到四颗对应 P ≤ 0.05、0.01、0.001、0.0001。用 `significance: "exact"` 标注数值（极小值显示 P < 0.0001），完整精度保存在统计文件。

### 版式与复用

- `journal` 是 180 mm 双栏，`single` 是 85 mm 单栏。还有 `mono` 黑白和 `accessible` 高区分度配色。用 `style` 覆盖 `widthMm`、`panelHeightMm`、`gapMm`、`font`、`fontSize`、`markerSize`、`lineWidth`、`palette`、`legend`、`showPoints`、`showN`、`grid`、`tickRotation`、`lettering`、`letterStart` 和 `dpi`。字号、线宽、点大小以磅计，分辨率可用 300、450 或 600。中文自动选用微软雅黑补字。具体投稿尺寸请按期刊要求设置。
- 顶层 `columns` 控制 1 到 4 列，`heightMm` 可指定总高。面板按顺序排入，一页最多 12 个，`span` 可跨列。图例可放 `top`、`bottom`、`right`、`inside` 或 `none`。用 `xAxis` 和 `yAxis` 设置 `scale`、`min`、`max`、线性轴的 `interval` 或刻度列表 `ticks`。会阻止截断数据和明显的标签重叠。原图内的文字和图例仍请在提交前核对。
- 保存样式可调用 `prism_figure_style`，例如 `{"action":"save","name":"课题组","base":"single","style":{"font":"Arial","fontSize":8,"dpi":600}}`。用 `list` 列出，`get` 加名称查看。之后在绘图请求中用 `"preset":"课题组"`。自定义样式保存在用户目录的 `.dsh/prism-bridge/figure-styles`。默认不覆盖，同名替换需明确 `overwrite: true` 并自动备份。
- 输出目录必须新建且父目录存在。默认输出 PDF、保留文字的 SVG 和 PNG，可加 TIFF。PZFX 保存可编辑的各面板数据，整版由 Matplotlib 排版。重画时读取 `figure.json` 并指定新的 `outDir`。如果移动目录，更新里面的数据路径。核对 `statistics.json`、`methods.txt` 和 `manifest.json` 查看统计、参数、告警、文件路径与校验值。源数据只在本机处理。
- 绘图环境 `prism-science-py250` 位于用户目录，使用独立 Python 3.14 环境。依赖版本见 `requirements.txt`。迁移机器时在新位置按该文件重新建立环境。原生作图、Excel 和读写功能不依赖这套绘图环境。

## 用 Excel 工作簿批量复核

可以在 DSH 中说“先预览工作簿中的 Prism 对象与回填位置。只计算匹配明确的对象，先给我看对照表。无法判断的对象单独列出，保留原文件。”

1. 用 `prism_inspect` 传入 `path` 和 `planWorkbook: true`。预览只读取工作簿，不会启动 Prism。检查 `objects` 中的工作表、图形位置、参数、目标单元格、匹配依据和冲突。
2. 如果有未识别的图，先核实对象编号。用 `objectIds` 重新预览要处理的部分。只有本批全部位置明确时才返回 `autoMapId` 和 `selection`。源文件或选择变化后应重新预览。
3. 调用 `prism_refresh_workbook`。把 `selection` 原样作为 `objects`，带上 `autoMapId` 和 `reviewOnly: true`。`path` 是源文件，`outPath` 是另一个 XLSX，`workDir` 是本次独立工作目录。插件调用原生 Prism 计算并生成 HTML 和 JSON 核对报告，不会在这一步写出目标工作簿。
4. 打开 `review.htmlPath` 查看异常、原生参数、单元格原值和计划值。`review.blocked` 为真时不能提交。确认后在同一个请求上设置 `reviewOnly: false` 和 `resume: true`，复用已校验的对象写出新工作簿。成功时 `committed` 和 `verified` 均为真。查看 `writeback-verification.json` 了解保存路径、原始结果、实际修改和备份信息。

例如，确认只需要处理对象 1 和 3 时，可先用以下参数预览。

```json
{
  "path": "D:/work/assay.xlsx",
  "planWorkbook": true,
  "objectIds": [1, 3]
}
```

下一步用本次返回值替换示例中的占位文字，确保编号与 `selection` 一致。

```json
{
  "path": "D:/work/assay.xlsx",
  "outPath": "D:/work/assay-reviewed.xlsx",
  "workDir": "D:/work/assay-review-01",
  "autoMapId": "填入本次预览返回的 autoMapId",
  "objects": [{"object": 1}, {"object": 3}],
  "reviewOnly": true
}
```

### 自动匹配的边界

- 根据 Excel 内嵌对象的锚点和相邻成组标签识别 Bottom、Top、LogIC50、HillSlope、IC50、Span、LogEC50、EC50。至少需要两个可识别的连续标签。只接受独立 EMF 预览、位置明确、已有的目标单元格。公式、合并区域、隐藏或保护的相关内容、重复或冲突位置需人工核对。
- 自动回填默认接受空目标或能验证的模板占位符。要在**新文件**中更新已有数字，预览和执行时都要显式设置 `allowExistingNumbers: true`。自动模式只使用原来的内嵌工程、第 1 张结果表和单一结果序列。多个序列、替代工程、第二张结果表、公式缓存和报告值覆盖仍用手动绑定。
- 默认每次选择 1 至 100 个对象，依次调用 Prism。预览结果过大时缩小 `objectIds` 范围。数据类型、单位和实验阈值需要结合原实验核对，插件不会推断业务规则。

### 拟合质量

自动匹配固定使用严格模式。手动调用可指定 `fitPolicy: "strict"`。为兼容旧任务，手动模式默认 `"warn"`，模糊拟合仍会提示并保留原生数值。缺失值、带限定符的拟合参数和不能完整解析的绑定始终阻止回填。严格模式下，拟合失败、不确定、区间异常等需要复核的结果会阻止整批提交。无分析的图使用原有的 `resultSheet: null`。

`results.structured.review` 和 `fitQuality.review` 提供需复核标记。置信区间除数值外还保留原始文字、上下界各自的限定符。结构化自动解析针对英文拟合结果表。无法安全归类的分区应核对原始 TSV。原生执行成功不代表统计结论可靠。

### 中断恢复和文件管理

- 任务被取消或中途退出后，保持源文件、输出路径、工作目录、对象、参数约束、绑定和覆盖项不变，带上 `resume: true` 重试。允许调整等待时间。已校验完成的对象由 `progress.json` 记录，未完成的对象重新计算。
- 已完成任务不能重复提交。源文件、替换工程、原有输出、计算计划或已保存的校验数据发生变化，请使用新的工作目录。不要改动进度文件或用来源不明的工作目录续跑。
- 每次核对都在工作目录内生成独立报告。保留目录中的工程、预览图、结果和日志，按实验资料的保密要求管理。拟合或映射问题需修正后重新预览。旧工作簿不会被直接写回。

本版共有 14 个本地工具。可以从原始数据作图，调整坐标轴、标题和图内标注，读取分析结果，或把工程、图和结果写回 Excel。

## 工具

| 工具 | 用途 |
|---|---|
| `prism_publication` | 本地科研绘图、拟合、统计标记和论文组合排版 |
| `prism_figure_style` | 保存、列出或读取常用绘图设置 |
| `prism_plot` | 直接用 XY 数据或 Column 分组作图，保存原生工程和图像，读回核对数据 |
| `prism_probe` | 查询版本、本机 Prism 安装和处理上限 |
| `prism_inspect` | 识别文件；查看表结构、Excel 内嵌对象及其工作表、预览引用 |
| `prism_read_pzfx` | 分页读取 XML 数据，包括全部重复孔、空值、行标签和排除标记 |
| `prism_write_pzfx` | 创建 XY 或 Column 数据工程；写后验证，默认拒绝覆盖 |
| `prism_update_pzfx` | 更新模板的指定表，保留图形、分析设置、其他表和原有标识 |
| `prism_templates` | 搜索本机 Prism 自带的 Portfolio / Templates |
| `prism_render` | 调用 Prism 重算、导出图形或布局，保存工程及数据/结果表 |
| `prism_read_native` | 通过 Prism 转换原生工程或 Excel 内嵌对象，读取数据及分析结果 |
| `prism_read_result_table` | 按行、列读取 Prism 导出的结果表，保留原文、空值、上下限与不等号 |
| `prism_read_ole` | 无需启动 Prism，检查 PCFF 结构及部分可识别语义；明确标记 partial |
| `prism_refresh_workbook` | 原生重算选定对象，将同一次计算的 PZF、EMF、结果单元格与公式缓存写入新 XLSX |

## 在 DSH 中使用

可以直接要求：“用 Prism Bridge 读取这个工作簿的内嵌 Prism 数据并导出第一张图”，或“找一个 Prism 散点模板，用这些数据绘图，保存 PNG 和 Prism 工程”。Agent 应按以下步骤调用工具。

1. 从原始数据绘制基础 XY 图或 Column 分组图可以直接用 `prism_plot`。已有工程用 `prism_inspect` 查看，需要特定图形或统计方法时用 `prism_templates` 搜索模板。
2. XML 工程直接用 `prism_read_pzfx` 读数据。二进制 PZF/PZT、OLE 或 XLSX 用 `prism_read_native` 转成 XML 工程。不要只根据扩展名判断 PZT 是否为 XML。
3. 用 `prism_update_pzfx` 写出新工程。按目标表的系列数量、顺序和重复孔结构提供数据。
4. 用 `prism_render` 打开新工程，由 Prism 重算并导出。检查返回的 `verified`、`fitQuality`、产物路径和日志。Excel 交付使用 `prism_refresh_workbook` 完整回存，不能只替换图像或把改过输入的旧 OLE 直接放回。

所有路径必须是绝对路径。原生操作的 `outDir` 必须是不存在的新目录。

### 从原始数据作图和修改已保存的图

可以在 DSH 里说“用 Prism Bridge 画这两组随时间变化的数据，X 轴从 0 到 4，每格 1，Y 轴从 0 到 12，每格 3，在图里标注‘合成样本’，交付 PNG 和可编辑工程”。对应的 `prism_plot` 参数如下。

```json
{
  "outDir": "D:/work/calibration",
  "title": "信号校准",
  "xTitle": "时间 (h)",
  "yTitle": "响应",
  "x": [0, 1, 2, 3, 4],
  "ys": {"对照": [1, 3, 5, 7, 9], "测量": [2, 4, 6, 8, 10]},
  "axes": {"X": {"min": 0, "max": 4, "interval": 1}, "Y": {"min": 0, "max": 12, "interval": 3}},
  "annotation": "合成样本"
}
```

省略 `x` 时按 Column 分组作图，每组由一列观测组成。基础图支持一条图内标注，X/Y 轴和主刻度按图类型设置。右 Y 轴可在显示该轴的现有工程中调整。中文按本机 Prism 支持的字符集写入。

轴设置可以只填需要改变的字段。实测 Prism 8.0.1 的双轴百分比示例可把右轴调为 20% 到 100%，每格 20%。这个示例会拒绝脚本显式设置右轴下限为 0；当右轴本来从 0 起时，只设置 `max` 和 `interval` 即可保留原下限。

修改已有图时，用 `prism_read_native` 指定 `graph: 1` 获取 `graphText.texts`。随后向 `prism_render` 提供工程路径、新输出目录和目标图编号。例如，`textEdits: [{"from":"合成样本","to":"校准复核"}]` 会原位替换独立的单行、单一样式文本，并在 Prism 保存的 PZF 中核对。重名文本可加原生对象 `id`。标题通过 `graphTitle`、`xTitle`、`yTitle` 或 `y2Title` 设置。图例由系列名称生成，链接对象及多样式文本不属于这个替换接口。

### 导出分析工作表

在 `prism_read_native` 或 `prism_render` 中传 `"resultPages":"all"`，会导出工程中可识别分析页的所有可见子表。每张表单独保存完整 TSV，`resultIndex` 指向索引。用 `resultTables` 的工作表名称和子表名称辨认来源，特别是在一个工程含多张图时。也可以传 `"resultPages":[{"sheet":1,"view":2}]` 精确选择已知页签，编号从 1 开始。每批最多 64 个页签。

用 `prism_read_result_table` 读取索引中给出的 TSV 路径，`startRow`、`rowCount`、`startColumn`、`columnCount` 控制分页。返回单元格的原文，也识别数值、上下限、固定参数和不等号。可读取 ANOVA、多重比较、列统计、离群值、数据变换和拟合曲线等 Prism 实际生成的页签。非线性拟合的按参数查询可单独使用 `resultSheet`，包括最佳拟合值、标准误、置信区间、拟合优度以及工程中启用的残差检验。空白和重复行名按位置保留。

### 读取 Excel 内嵌数据和拟合结果

先调用 `prism_inspect`，从结果选择对象；`object` 是所有内嵌对象中的稳定 1 基编号，`entry` 是 ZIP 内的精确条目，两者只能选一个。

```json
{
  "projectPath": "D:/work/assay.xlsx",
  "object": 1,
  "outDir": "D:/work/assay-read-01",
  "resultSheet": 1,
  "rowCount": 100
}
```

这是 `prism_read_native` 的参数。返回的 `data` 包含结构化数据页，`results.text` 是 Prism 导出的分析结果，`results.structured` 保留参数、固定状态和不确定性。`artifacts` 指向 PZF/PZFX/文本文件。结果文本超过 64,000 字符会明确标记截断，完整内容仍保存在文件中。省略 `resultSheet` 且未要求约束时不导出结果表；给出不存在的表会明确失败。

`results.structured.analyses` 按分析和系列组织结果。只有单一分析时才同时提供 `series` 便捷入口。每个参数有 `value`、`rawValue`、`fixed`、`ambiguous`、`missing`、`qualifier` 和 `unit`；无法确定单位时 `unit` 为 `null`，不会猜测。空白值保持 `null`，不会转为 0。置信区间、拟合优度、自由度和数据点数分别保留。未知结果格式为 `unsupported`，部分解析为 `partial`；完整原文始终保留。

`verified` / `nativeEngineVerified` 表示原生执行、日志和产物校验通过，不表示拟合可靠。需要查看 `fitQuality` 和各系列的 `fitStatus`。本批数据中 2、6、7、9 号的 `Ambiguous` 均可独立识别。

`selection.hasMore` 为真时，继续以 `selection.nextRow` 调用 `prism_read_pzfx`。用 `tableCatalog` 选择其他表。默认每页 100 行，最大 1,000 行、10,000 个单元格、128 KiB JSON；可进一步选择列和子列。行、表、列、重复孔编号均从 1 开始。

### 更新模板数据

以下是 `prism_update_pzfx` 示例，模板必须已经包含相同名称的两个系列，且每个系列有两个子列：

```json
{
  "templatePath": "D:/work/template.pzfx",
  "outPath": "D:/work/updated.pzfx",
  "table": 1,
  "x": [0, 1, 2],
  "ys": {
    "Control": [[10, 12, null], [11, 13, 15]],
    "Treatment": [[9, 15, 21], [10, 16, 22]]
  }
}
```

空白或重复的系列名使用按位置排列的数组，顺序对应 `YColumn`，不会按名称合并：

```json
{
  "ys": [
    {"name": "", "subcolumns": [[1, null, 3], [2, 4]]},
    {"name": "", "subcolumns": [[8, 9], [7, 10, 11]]}
  ]
}
```

数组中每项的 `name` 必须与对应原列标题相同，重复孔数量也必须匹配。子列可以长短不齐；`null` 保留空单元格的位置，不会转成零。必须提供全部 Y 系列，XY 表还需提供 X。省略 `title`、`rowTitles`、排除标记时保留模板中的相应信息；需更改排除标记时，对象形式使用顶层 `excluded` 映射，数组形式使用各项的 `excluded: [[false,true,...], ...]`。

`prism_write_pzfx` 使用同样的数据参数创建数据工程。直接绘制基础图使用 `prism_plot`。要复用指定样式或分析，选择具有对应图形和分析的模板，通过 `prism_update_pzfx` 写入数据后再调用 `prism_render`。

### 原生绘图

```json
{
  "projectPath": "D:/work/updated.pzfx",
  "outDir": "D:/work/figure-01",
  "graph": 1,
  "format": "png",
  "graphTitle": "Dose response",
  "xTitle": "Log concentration (nM)",
  "yTitle": "Inhibition (%)",
  "resultSheet": 1
}
```

这是 `prism_render` 的参数。`section: "G"` 选择图形，`"L"` 选择布局；格式支持 `png`、`pdf`、`emf`、`tif`。`dataTable` 指定另存的数据表，默认 1。标题不能包含双引号、控制字符或 Prism 的 `%F` 等变量展开表达式。

默认同时保存原生 `project.pzf` 和 `project.pzfx`。`previewEmf: true` 会从同一次计算额外导出 EMF；主格式已是 `emf` 时复用该图。`saveNative: false` 可关闭 PZF 保存，但不适用于约束后验和工作簿回存。仅支持能够由本机 Prism 保存为 legacy PCFFGRA4 的原生回存。

### 原生参数约束

在 `prism_render` 或 `prism_read_native` 中加入：

```json
{
  "constraints": {"Top": 120},
  "resultSheet": 1
}
```

插件对已验证的 legacy log(inhibitor) 四参数模型设置约束，再由 Prism 自己重新计算。返回的 `constraints.verification` 同时核对保存的精确参数状态和导出结果的固定标记。也可使用 `{"Top":100}`、`{"Top":120,"Bottom":0}`；`{"Top":null}` 解除现有 Top 固定状态。至少保留一个自由参数。

此接口只支持公式 `Y=Bottom + (Top-Bottom)/(1+10^((LogIC50-X)*HillSlope))`、参数顺序为 Bottom/Top/LogIC50/HillSlope 且只有一个匹配模型的已验证 PCFF 结构。支持 PZF 和包含该模型的 UTF-8 PZFX Template。其他模型、多个候选、畸形记录明确拒绝。不要将未验证的二进制偏移作为通用接口。

“固定 Top 后重新拟合”与“仅在报告里覆盖 Top”是两种操作。前者用 `constraints`，后者仅用下述 `cellUpdates`。用户要求其他参数保留 Prism 原值时，不得自行把 Span 改成覆盖 Top 减 Bottom。

### 完整回存 Excel

先用 `prism_inspect` 取得稳定对象编号，再调用 `prism_refresh_workbook`：

```json
{
  "path": "D:/work/assay.xlsx",
  "outPath": "D:/work/assay-updated.xlsx",
  "workDir": "D:/work/assay-job-01",
  "objects": [{
    "object": 2,
    "resultSheet": 1,
    "bindings": [
      {"sheet":"Summary","cell":"M29","parameter":"Bottom"},
      {"sheet":"Summary","cell":"M30","parameter":"Top"},
      {"sheet":"Summary","cell":"M31","parameter":"LogIC50"},
      {"sheet":"Summary","cell":"M32","parameter":"HillSlope"},
      {"sheet":"Summary","cell":"M33","parameter":"IC50"},
      {"sheet":"Summary","cell":"M34","parameter":"Span"},
      {"sheet":"Dotmatics","cell":"E3","parameter":"IC50"},
      {"sheet":"Dotmatics","cell":"F3","parameter":"HillSlope"}
    ]
  }],
  "cellUpdates": [{"sheet":"Summary","cell":"M30","value":120}]
}
```

这个例子保留原生自由拟合，将报告 Top 明确覆盖为 120，Span 保留 Prism 值。若需要约束重拟合，删除对应 `cellUpdates`，在该对象加入 `"constraints":{"Top":120}`。

每个对象可提供 `projectPath`，把之前由 `prism_update_pzfx` 更新的新项目重算后嵌回指定位置；省略时重算当前内嵌数据。`resultSheet` 默认 1，无分析图形可显式设为 `null`，此时不能绑定结果单元格。一个请求可选择 1–100 个对象，按顺序调用 Prism。`workDir` 首次执行时必须是新目录，恢复时使用原目录。

`bindings` 从原生结果取数，`series` 默认 1。缺失/非数值/不完整结果会阻止提交，不会填 0。`Ambiguous` 数值可复制，同时在返回记录和警告中保留标记。`cellUpdates` 用于已授权的报告值、max_eff 或 IC50 文本等；覆盖原生绑定时会记录 `explicitOverrides`，不会改变内部拟合参数。源文件与目标文件必须是不同实体，目标已存在需显式 `overwrite:true` 并保留备份。

低活性规则只要求 IC50 `>30uM` 和 effect `n.a` 时，其他五项仍应绑定原生结果。相关 Dotmatics 公式单元格也要绑定/提供对应缓存，不能把空白引用形成的 0 当作真实斜率。日期从规定的日期列取值；max_eff 根据规定范围的实际最大值计算，不能假定第一行永远最大。本接口不猜测实验业务规则，也不自动计算任意 Excel 公式，调用方必须明确列出受影响的结果缓存。

回存过程验证：原生日志和文件 → PZF/EMF 同一作业来源 → OLE 长度与全部其他流/根 CLSID → 对应预览 → 结果单元格/公式 → 未修改 ZIP 项 → 原子提交与最终文件读回。失败保留 `workDir/failure.json` 和已完成对象的日志；完整报告为 `writeback-verification.json`。

本版本支持独立 EMF 预览、现有目标单元格和无嵌套 storage 的 legacy Prism OLE。为防止陈旧缓存，会拒绝共享预览、非 EMF 预览以及存在非空或未知 OlePres 内部图像缓存的对象。不会擅自重排工作簿或移除这些对象。

OLE 回存使用 Windows 标准 .NET Framework 4 的 `csc.exe`，在本次作业目录编译随插件提供的 C# 小程序，再直接后台执行。它不依赖终端或 DSH 的 PowerShell PATH，也不修改或绕过 PowerShell 执行策略。编译器缺失或编译失败时明确停止；编译来源与可执行文件哈希保存在 `ole-helper-build.json`。

## 可靠性和边界

- 原生自动化目前支持 Windows；已在 GraphPad Prism 8.0.1 验证。较新 `.prism` 文件是否可读取决于安装的 Prism 版本。
- 原生作业使用按 Windows 用户 SID 隔离的内核命名互斥量，多个插件进程共享同一队列。`queueTimeoutSeconds` 默认 45，允许 0–120；超时返回拥有者或占用 PID 信息。有现存用户 Prism 时等待其正常退出，绝不批量结束 Prism。超时或取消只终止本次创建的进程，拥有者崩溃后锁可自动回收。
- 输入先复制再打开；输出检查进程退出码、脚本成功日志、完成标记、工程结构、图形文件和源文件未变。失败保留诊断日志。默认超时 45 秒，可指定 5–120 秒。
- 文件写入先验证再提交；默认拒绝覆盖，显式 `overwrite: true` 时创建已验证的备份并原子替换。解析在有内存和时间上限的 worker 中运行，损坏的 ZIP/CFB/PCFF 会报错。
- 输入上限 64 MiB；ZIP 单成员 32 MiB、累计解压 128 MiB；PCFF 单块解压 8 MiB、累计 64 MiB。大文件应拆分或使用较小项目。
- `prism_read_ole` 的语义摘要仍有模板限制，不能代表完整数值数据；完整读取使用 `prism_read_native`。
- OLE CONTENTS 的前 4 字节是有效 PZF 长度，按声明长度提取并拒绝越界，预留尾部不会交给 Prism。旧 PZF 仅允许完整闭合文档后的已验证 4 字节尾部，不会放宽内部记录校验。
- PNG 和 EMF 校验文件结构。Windows 上使用内置 PDF 渲染器逐页栅格化预览，使用 Windows Imaging Component 完整读取 TIFF 各帧像素。解码最多 32 页或帧，总计不超过 6400 万像素。PDF 预览长边限制在 1600 像素。文件通过验证仍需人工确认图中标注和科学含义。图形类型和统计分析由选用模板决定。

## 开发与复测

使用 Node.js 24、标准版 Python 3.14 和上面的可选绘图环境运行测试。

```powershell
node test.mjs
node verify.mjs
```

`test.mjs` 运行合成夹具的单元/集成测试，并在真实只读样本存在时运行额外检查，样本缺失则跳过对应项。`verify.mjs` 是兼容入口，运行相同回归套件；真实 DSH 运行时验收与原生 Prism 验收另外记录。测试不会启动 Prism；Windows 锁测试会后台启动本任务自己的锁 helper，OLE 测试会编译并执行本任务自己的 C# 小程序。

源码分层：`xml.js`（SAX XML）、`binary.js`（ZIP/CFB）、`native-payload.js`（OLE 有效长度）、`pcff.js`/`constraints.js`（受控模型）、`results.js`（分析结果）、`worker.js`/`runner.js`（隔离与分页）、`io.js`（原子文件操作）、`native.js`/`native-lock.js`（Prism 作业）、`workbook.js`/`workbook-cells.js`/`zip-patch.js`/`ole-write.js`/`helpers`（工作簿回存）、`index.js`（Host 工具）、`diagnostics.js`（受限验收端点）。SAX 依赖及许可证放在 `vendor/`，无需安装额外包。

诊断端点提供五个固定动作。`status` 核验注册工具及运行源码指纹。`selftest` 读写合成数据。`native-selftest` 用安装的 Portfolio 模板运行 Prism 并验证合成 XLSX 回存。`figure-selftest` 通过 DSH 工具绘制两类图，重开工程读取中文标注和图中实际刻度，再从原生工作表核对已知方差分析和非线性回归数值。`publication-selftest` 用固定合成数据核对拟合、校正和四种输出。后三项保留当次结果供复查。

包采用本地 link 安装，修改后需要通过 DSH 插件管理器重新加载 `include:prism-bridge`；用诊断的 `source_matches` 确认加载版本与磁盘一致。升级前保留整包备份。

Prism 官方参考：[脚本命令](https://www.graphpad.com/support/faq/list-of-all-script-commands-for-graphpad-prism/)、[文件格式](https://www.graphpad.com/guides/prism/8/user-guide/pzf_vs__pzfx_file_format.htm)。
