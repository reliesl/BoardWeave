# @boardweave/studio（本地只读工作室）

在本机浏览器里读取一个 `.epro2` 工程包或工程文档文件夹，构建只读快照，并用 BoardWeave 画布
（`@boardweave/viewer`）显示。**没有任何上传、没有网络请求、没有本地存储**：文件只在这一
个标签页的内存里解析。

本包是 GPL-3.0-only（仓库根为 GPL-3.0）。`packages/viewer` 是 Apache-2.0 的上游代码，
按原样复用，其许可头与本包无关，请勿互相搬运。

## 打开单个工程包

1. 点击「打开工程包」，从本机选择一个 `.epro2`；此入口不接受文件夹。
2. 在文档面板的「当前板」下拉框中选择目标板，再点击该板的目标文档。不会自动选中第一板或打开第一页。
3. 在器件面板按位号或器件标识筛选，点击器件行（键盘也可用 Enter 或空格）。宿主校验当前作用域、查看器确认命中后才高亮；不会居中或改变倍率。选中行标注「已选」，状态区显示结果。
4. 只有器件行高亮成功后，才能点「定位」。宿主重核当前工程、板实例、修订、文档和源器件，查看器仅缩放到仍被选中的同一个器件本体；框外位号与周边电路可能被裁切。切板、切页、重载、清除或改变画布选择后须重新选中。定位被拒绝时显示原因，不改走文件夹模式的按位号搜索。

## 关系画布（本地工程包）

选择「关系画布」，明确选择板设计和 PCB 文档，再点「添加板实例」。再次添加同一设计或「复制活动实例」得到另一份独立的布局实例，不复制源工程。板名旁显示实例编号、正反面和显示倍率。两板同屏共用一个镜头；空白处拖动平移，滚轮缩放，也可用面板按钮平移、缩放或适应全部。

拖动板面预览关系位置，松手仅提交一次可撤销的布局移动，Esc 或取消操作恢复原位。也可用毫米步进按钮摆板。「翻面」改变观察方向；「恢复 ×1」只恢复该实例的显示倍率，不自动重新排板。操作不会改写 PCB、改针号、建立电气连接或改变三维装配姿态。增加或移出实例后，布局撤销从新的实例集合开始。

点击有可靠来源的可见焊盘区域可以选中所属器件；重叠或不能唯一绑定时不选，普通点击不改变镜头。未核实的存储单位不按毫米显示；自定义多边形焊盘等缺少可靠点击证据的对象不会靠最近邻补选。工程重载、切换输入或读取失败会清除原关系实例及选择。当前是会话内工作区，不承诺跨会话保存。

### 焊盘与引脚表双向定位

在「引脚模式」点可核实的铜焊盘，表内会选中该实例的对应行；也可用「查阅器件」选一个器件，用 Tab 到针号按钮、按 Enter 或空格高亮另一针。表内显示源引脚 ID、针号、名称和网络；未记录的值标为未知，无可靠锚点的行不可定位。针号、位号或网名相同不等于同一端点。图上或表中选针不动镜头，只有「定位到焊盘」才把当前可见焊盘居中。重叠时选择明确的候选或停止；不创建接线。切回「器件模式」仍是原先的器件选择。

## 文件夹模式

1. **打开输入**：`<input type="file" webkitdirectory>` 文件夹选择器，或把文件夹拖到页面
   上。每个文件读成 `Uint8Array`，以「相对路径（正斜杠）」为键放进 `Map<string, Uint8Array>`。
2. **构建快照**：对每个 `.esch2` / `.epcb2` 文件，由 `documentHead.ts` 的 `readBoardHead`
   在全部 `DOCHEAD` 段中取**板文档段**（`SCH_PAGE` 或 `PCB`）的 `uuid` 作为文档标识
   （稳定标识，**绝不用文件名，也不取文件里第一个 `DOCHEAD`**：实测样本中两个文件开头
   都带有同一个共享的 `SYMBOL` 子文档，取首个会误把两份文档当成同一份并丢掉第二份）；
   文件没有板文档段或有多个板文档段时拒绝并给出原因，不猜一个。之后调用
   `packages/snapshot` 的 `convertExport` 生成快照；转换器的诊断信息全部保留用于展示。
3. **查看**：`createViewer(host, { lang: 'zh', chrome: { annotations: false } })` +
   `loadMap(map)`，然后遍历 `getModel()` 的 openables 建立 `uuid → nodeId`，以便按快照
   的文档标识打开文档。

## 文件夹模式的选择语义

- 点击器件行**只做校验**：调用
  `guardSelection(index, { snapshotRevision, documentId, designator }, activeRevision)`，
  `activeRevision` 是当前显示的修订。被拒绝时**画布不做任何改动**，状态行给出原因与
  原因代码；`stale-snapshot` 会明确要求重新选择。
- 只有点击「定位」才会依次执行 `viewer.open(nodeId)` → `selectByDesignators([designator])`
  → `fitSelection()`，且只针对当前已允许的选择。
  - 若位号匹配数为 0，直接显示「界面未找到该位号（未高亮）」，**不回退**到别的位号或最近对象，
    也不做定位。
  - `fitSelection()` 返回 `applied:false` 时，原样显示其 `reason`。
- 切换文档会清空当前选择状态，下一次点击重新校验。
- 重新载入（选择新文件夹）会清空选择、提升 `activeRevision`，并提示
  「快照已重载，先前的选择已失效」，不重新高亮任何对象。

> 说明：本版本所用上游接口把「高亮」与「居中」绑定，因此点击器件行不移动视图；高亮延后到
> 显式点击「定位」。见 `HIGHLIGHT_RULE_TEXT`。

## 已知限制（C4，本版本不修复）

按器件本体范围定位会裁掉框外位号与周边电路。页面上常驻一条横幅说明这一点，且定位成功的状态
行也会再次提示。

## 未知与空值

页面不会用空白单元格或破折号表示「未知」：未解析的文档不会显示「0 器件」，而是标为
**失败** 并给出原因；`coverage.uncovered` 中的文档标为 **未覆盖**，并明确说明这是「未知」，
不是「没有器件」。所有计数与状态都来自快照与转换器诊断，不填任何占位数字。

## 文件

| 文件 | 作用 |
| --- | --- |
| `src/main.ts` | 入口：挂载点 + 启动 UI |
| `src/docIndex.ts` | **唯一**的跨包模块：读文件夹、调用 `convertExport` / `indexBoardSnapshot` / `guardSelection`、`uuid → nodeId` 映射 |
| `src/documentHead.ts` | 板文档身份规则：从 `DOCHEAD` 段中取 `SCH_PAGE`/`PCB` 的 `uuid`（纯函数，可被 Node 测试） |
| `src/studio.ts` | 状态机：载入、选择校验、定位、视图数据（纯逻辑，不碰 DOM） |
| `src/ui.ts` | 纯 DOM 渲染与事件绑定 |
| `src/style.css` | 深色中性样式，无外部字体与 CDN |
| `index.html` | 单页宿主 |

## 跨包导入方式

- 查看器：`import { createViewer } from '@boardweave/viewer'`——由构建别名解析到
  `packages/viewer/src/embed.ts`，**不要**在入口写相对路径。
- 快照包：没有 index barrel，因此用带 `.ts` 扩展名的相对说明符
  （本项目启用 `allowImportingTsExtensions`）：

  ```ts
  import { convertExport } from '../../../packages/snapshot/src/convert.ts';
  import { guardSelection, indexBoardSnapshot } from '../../../packages/snapshot/src/domain.ts';
  ```

所有跨包导入都集中在 `docIndex.ts`，其余模块只面对本包类型。

## 类型检查

本包不自带构建配置（`vite.config` 由上层校验流程提供，且不在本包内硬编码任何绝对路径）。
仓库不安装依赖、不含 lockfile，`apps/studio/tsconfig.json` 中也没有 `@boardweave/viewer`
的路径别名，因此**单独直接执行** `tsc --noEmit -p apps/studio/tsconfig.json` 会因无法解析
`@boardweave/viewer`（以及其 `fflate`、`leafer-ui` 类型）而失败。实际校验使用仓库外的
本地 tsconfig：把 `@boardweave/viewer` 指向 `packages/viewer/src/embed.ts`，并把两个上游依赖
指向本机既有的只读依赖类型；该文件不进入仓库，也不把任何绝对路径写进仓库。

`tsconfig.json` 里 `noUncheckedIndexedAccess` 与 `exactOptionalPropertyTypes` 是关闭的，
因为随源码引用的上游 `packages/viewer` 不满足这两个选项；`strict` 保持开启。本包自身的代码
仍按这两个选项都开启来写（不把 `undefined` 传给「可选但存在」的属性，不做无保护的索引访问）。

## 依赖

`package.json` 只有 `peerDependencies`（`fflate`、`leafer-ui`），没有 `dependencies` /
`devDependencies`：这两个包由查看器上游使用，宿主不引入新的运行时依赖，也不需要安装步骤。
