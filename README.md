# TrailBloom · iGPSPORT 年度骑行轨迹回放工具

本地 Web 应用：只读扫描 iGPSPORT FIT 文件，生成年度骑行轨迹回放、累计统计与 PNG/WebM（可选 MP4）导出。

**当前实现按《[地图可视化与视频导出评审优化规格](./地图可视化与视频导出评审优化规格.md)》继续优化，并保留《[全年骑行轨迹展示评审与优化规格](./全年骑行轨迹展示评审与优化规格.md)》§3.1–3.5 已实现的年度自适应时间轴、真实 FIT 数据、室外筛选、统计口径、月份筛选与本地应用架构**：回放规则仍为「**年度总览自适应回放**」（默认且唯一模式 `annual_v1`），但地图改为**深蓝真实矢量底图**（OpenFreeMap 真实矢量源重建暗色白名单 + 城市/区域/河湖/道路真实标签），新增**共享 `cameraPlanner` 动态镜头**（初始总览 → 活动局部 → 活动切换 → 结尾总览，手动浏览可暂停/恢复跟随），路线扩展为**历史青色、当前活动完整上下文弱青色、当前已绘黄色前缀、小型黄色进度点**四层，导出叠加升级为**当前骑行 + 累计总计**两张独立暗色卡片。导出稳定性新增 MP4 能力门禁（不可用时直接 409，不建任务）、2 秒重复提交仲裁、任务阶段/清单、取消中性态、失败/取消折叠与历史清理。旧的「68:30:53 全年回放」、倍速 1/4/16/64/256、`mode` 选择、白底浅色地图、固定总览相机、图例/质量开关、旧 30/60/90 秒限制等均已移除或替换（详见 §10）。

- 后端：Python 3.12 + FastAPI + SQLite（WAL、事务、固定 DDL）+ `fitparse==1.2.0`
- 前端：React 19 + MapLibre GL JS 4.7.1 + Zustand 5（根目录 `package.json` / `vite.config.ts` / `tsconfig.json`）
- 默认监听：`127.0.0.1:8765`，FastAPI 同时提供 `/api/v1` 与 `frontend/dist` 静态资源
- 原始 FIT 目录默认 `../downloads`（即 `igpsport/downloads`），全程只读；缓存写入 `data/tracks/<activityId>.json.gz`，导出写入 `data/exports/`
- 默认底图：**暗色矢量** `https://tiles.openfreemap.org/styles/positron`（OpenMapTiles 数据 + OpenFreeMap 服务，真实矢量源重建 `#071923` 暗色图层 + 真实标签）；栅格仅作为显式回退

---

## 1. 快速启动

### 方式 A：一键启动脚本（推荐）

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
.\run.ps1 -OpenBrowser
```

或直接双击 `run.cmd`（绕过 PowerShell ExecutionPolicy；自动打开浏览器；8765 已有健康服务时复用；出错窗口保留）。`run.ps1` 会：检测/复用 8765 → 检查/创建 `.venv` → 缺失时安装 `requirements.txt` → `node_modules` 缺失时 `npm ci` → `frontend/dist` 缺失时 `npm run build` → 数据库不存在时只读扫描 `../downloads` → 前台启动服务。
常用参数：`.\run.ps1 -InputDir ..\downloads -DataDir .\data -Port 8765 -OpenBrowser -ForceScan`。

### 方式 B：分步命令（在 `TrailBloom/` 目录）

```powershell
# 1. Python 虚拟环境与依赖
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
# 国内网络慢可加：-i https://pypi.tuna.tsinghua.edu.cn/simple

# 2. 只读扫描 FIT（已存在 data/index.sqlite 时可跳过；增量命中缓存约 0.15 秒）
.\.venv\Scripts\python.exe -m backend.app.interfaces.cli scan --input ..\downloads --data-dir .\data

# 3. 后端测试
.\.venv\Scripts\python.exe -m pytest tests -q

# 4. 前端构建与测试（npm 包装脚本异常时用 node 直接调用 npm-cli.js）
node D:\Node\node_modules\npm\bin\npm-cli.js run build
node D:\Node\node_modules\npm\bin\npm-cli.js test
# 正常环境也可直接：npm run build / npm test

# 5. 启动服务（默认 127.0.0.1:8765）
.\.venv\Scripts\python.exe -m backend.app.interfaces.cli serve --host 127.0.0.1 --port 8765 --data-dir .\data
# 或 .\run.ps1
```

> 本机 `npm` 包装脚本（`npm.ps1`/`npm.cmd`）在此环境不可靠，验收统一用 `node D:\Node\node_modules\npm\bin\npm-cli.js run build|test`；在 `TrailBloom/` 下执行。

### 默认矢量底图与硬件 WebGL

- 默认 `MAP_SOURCE_TYPE=vector`、`MAP_STYLE_URL=https://tiles.openfreemap.org/styles/positron`。前端 `features/map/mapStyle.ts` 拉取该样式与各矢量源的 TileJSON，**只保留真实矢量源**（`openmaptiles`），重新生成暗色白名单图层：底色 `#071923`、城市建成区 `#0B2634`（`landuse`）、水体 `#064B61`、水道 `#147A91`、道路分级（主干 `#2E5C6B` / 次干 `#1C3E4B`，`motorway/trunk/primary/secondary/tertiary/minor/service`，8 级起，线宽随 zoom 分级）、边界 `#2A4E5A`（`admin_level<=4`）。真实标签来自 `place` / `water_name` / `transportation_name`，文本按 `name:zh-Hans → name:zh → name`，颜色 `#B9D8DE`、描边 `#071923` 1.5 px，启用 MapLibre collision；`landmarkLayers.ts` 运行时从已加载真实瓦片查询候选项，按到当前路线的距离均衡选取**最多 6 个**（城市/区域、河湖、关键道路）并通过真实 symbol 图层过滤显示。不继承原始图层/POI/3D 装饰。
- 地图同时要求真实 GPU：e2e 与后端无头浏览器均使用 `--enable-webgl --ignore-gpu-blocklist --enable-unsafe-swiftshader`（保留软件回退但不强制 SwiftShader）。本机实测 `ANGLE (Intel, Intel(R) UHD Graphics 630, Direct3D11)` 硬件渲染。
- 若需要栅格底图：`$env:MAP_SOURCE_TYPE="raster"`，配合 `MAP_TILE_URL`（如 `https://a.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png`）与 `MAP_TILE_ATTRIBUTION`；栅格在 `#071923` 暗底上压暗：`raster-opacity:0.62`、`raster-saturation:-0.75`、`raster-contrast:0.05`、`raster-brightness-min:0`、`raster-brightness-max:0.6`（显式回退，无矢量标签）。
- 底图服务不可用时：页面明确显示「底图暂不可用」与「重试底图」，仍可浏览已加载轨迹，含地图的 PNG/视频导出如实失败（`BASEMAP_UNAVAILABLE`），不伪造底图。
- 无头导出浏览器继承环境代理（`HTTPS_PROXY`/`HTTP_PROXY`）并自动放行 `127.0.0.1;localhost;<local>`。

---

## 2. 环境变量（`backend/app/settings.py`，同名大写覆盖）

| 字段 | 默认值 | 环境变量 | 说明 |
|---|---|---|---|
| `input_dir` | `../downloads` | `INPUT_DIR` | 原始 FIT 只读目录 |
| `data_dir` | `./data` | `DATA_DIR` | SQLite、缓存、导出、日志 |
| `host` / `port` | `127.0.0.1` / `8765` | `HOST` / `PORT` | 默认仅回环 |
| `timezone` | `Asia/Shanghai` | `TIMEZONE` | 本地日期/月份归属 |
| `map_source_type` | `vector` | `MAP_SOURCE_TYPE` | `vector`（默认）或 `raster`（显式回退） |
| `map_style_url` | `https://tiles.openfreemap.org/styles/positron` | `MAP_STYLE_URL` | 矢量样式入口；置为不可达地址可复现底图失败 |
| `map_tile_url` | `https://tile.openstreetmap.org/{z}/{x}/{y}.png` | `MAP_TILE_URL` | 仅 `raster` 模式使用 |
| `map_tile_attribution` | `© OpenStreetMap contributors` | `MAP_TILE_ATTRIBUTION` | 兜底署名；矢量模式优先用 TileJSON 署名 |
| `map_source_crs` / `map_display_crs` | `WGS84` / `WGS84` | `MAP_SOURCE_CRS` / `MAP_DISPLAY_CRS` | 设 `GCJ02` 时前端一次性调用后端转换，全部坐标与 bounds 使用同一显示坐标 |
| `video_default_duration_mode` | `adaptive` | `VIDEO_DEFAULT_DURATION_MODE` | `GET /config` 的 `video.defaultDurationMode` |
| `video_duration_options` | `[90]` | `VIDEO_DURATION_OPTIONS` | 面板「90 秒 · 紧凑短片」选项，默认 `[90]` |
| `video_width` / `video_height` / `video_fps` | `1920` / `1080` / `30` | `VIDEO_WIDTH` / `VIDEO_HEIGHT` / `VIDEO_FPS` | 导出默认值 |
| `ffmpeg_path` | `null` | `FFMPEG_PATH` | MP4 转码；未配置时前端禁用 MP4，`format="mp4"` 在创建任务前返回 HTTP 409 / `FFMPEG_NOT_AVAILABLE`（不建 job） |
| 其他 | — | `BROWSER_PATH`/`CHROME_PATH`/`EDGE_PATH`、`HTTPS_PROXY` | 指定无头浏览器、代理 |

---

## 3. 功能对照

### 3.1 年度自适应时间轴（§3.1）

| 项 | 实现 |
|---|---|
| 模式与范围 | 唯一模式 `annual_v1`；范围 `{year, months[]}`。年度/月份按配置时区 `localStartDate` 归属，跨月归开始月；活动按 `startTimeUtcMs` 升序、同时间按 ID 升序；真实时段重叠仍串行播放。默认年份取有有效室外活动的最大本地年份（当前 2026）。 |
| 自适应预算 | 当前范围全部 WGS84 可绘制线段建立固定 **1280×720** 参考视口（四边内边距 48 px，最大拟合缩放 14，经度按最小跨度展开，Web Mercator 投影）；覆盖 **8×8 px** 网格；每条边 `steps=ceil(L/4)` 等距采样（含端点），只统计同段内不同坐标的相邻边。每次活动预算 = `1500 + min(1500, 15×C) + min(3000, 40×U)` ms（`C`=本次覆盖格数，`U`=此前活动未覆盖的新格数，按播放顺序累计已覆盖集合）。活动间零等待，跨段不连线、不加停顿，空范围为 0，全年不封顶。 |
| 活动内逐点 | 同段相邻边权重 `clamp(Δt, 250, 5000)` ms，坐标相同再 ×0.25；跨段边无权重/几何/积分。按边权重比例分配活动预算；第一点偏移 0，断段后起点与上一段终点共用边界；右侧二分查找最后到达点。活动使用半开区间 `[start,end)`，到达 end 并入历史，到达 D 显示完整范围。 |
| 当前点与标签 | 播放条同时显示「回放 00:26 / 01:44」与「骑行记录 06 月 14 日 08:32」；分母为范围实时 D，记录时间取当前原始点。 |
| 真实数据复算 | `scripts/verify_annual_duration.py` 独立只读复算：2026 全年 **103,585 ms**（01:44），单次活动 1,515–6,000 ms；单月：03=4,855、04=28,180、05=38,515、06=41,565、07=6,000、08=43,125、10=17,140 ms，空月 0。 |

### 3.2 播放、统计与加载（§3.2）

| 项 | 实现 |
|---|---|
| 统一状态/命令 | `shared/state/store.ts` 持有快照、已编译时间轴、基准游标、播放状态/倍速；`play/pause/toggle/restart/seek/jumpToActivity/setScope/beginScrub/endScrub/requestOverview` 统一在 store。`renderState.ts` 的 `computeRenderState` 为交互地图、播放条、统计与导出唯一派生入口；地图历史源仅在 `completedCount`/快照/样式版本变化时 `setData`，当前源仅在点索引变化时 `setData`。 |
| 倍速与时钟 | 倍速固定 `0.5 / 1 / 2 / 4`，默认 1；独立 `playbackClock.ts` 仅在播放时调度 rAF，首次 rAF 建基线；`visibilitychange` 隐藏即暂停，恢复后由用户继续，不消费后台时间。 |
| 播放条 | 播放、重播、总览、4 个倍速、进度滑块（`cursor-slider`）、「回放 mm:ss / mm:ss」、「骑行记录 …」、范围/基准/已完成计数、当前活动、定位活动下拉。末尾再播放从 0 开始；「重播」回 0 并立即播放；空范围/加载中/不完整禁用。 |
| 键盘/焦点 | 空格与按钮调用同一 `toggle`；忽略长按 `autoRepeat`、`Ctrl/Meta/Alt+Space`；按钮/链接/输入框/滑块等交互控件保留原生行为（不双触发）。滑块方向键/Home/End 采用拖动语义：按下暂停、`keyup` 恢复此前播放状态，`Escape` 取消并保持暂停。 |
| 拖动 | 滑块指针按下暂停并记录先前播放状态，移动时游标跟随、时钟不推进；释放恢复此前状态；`pointercancel`/`Escape` 取消保持暂停。 |
| 月份/年份 | 切月/切年暂停、游标归零、清除活动定位、重算总览并重拟合相机；清除最后一个月份等同「全年」；空月可选并显示空态，不沿用旧轨迹、保留上一相机。 |
| 活动跳转 | `jumpToActivity` 暂停并定位到所属活动区间起点，选中该活动；下拉显示日期与里程。 |
| 加载与失败 | `shared/api/client.ts` 并发 8 拉取 full 轨迹，返回成功项与失败 ID；`snapshot.incomplete` 只针对所选范围：失败轨迹不进入时间轴/统计，显示「轨迹加载不完整」与「重试加载」，禁用播放与导出；其他不含失败活动的月份仍可手动筛选播放。 |
| 统计 | 右栏依次为「截至当前回放」「本次骑行」「所选范围合计/全年合计」。次数=已开始绘制活动数（游标 0 为 0）；活跃天数=这些活动本地开始日期去重。完成活动取 session/后端重算汇总；进行中按预计算单调前缀（段内球面距离、同段相邻海拔正差 ≥3 m 累加、`track_quality` 段内移动判据）；前缀末值 >0 且完整汇总 >0 时按 `前缀/前缀末值×汇总` 估算并注明「当前累计为估算」；只有前缀则用前缀；无可用前缀显示「—」并标「当前活动数据暂缺」。瞬时指标读当前原始点；整场缺字段隐藏卡片，单点缺失显示「—」，真实 0（如 0 rpm）保留。未筛选时仅显示「全年合计」，筛选后在折叠项内保留全年合计。 |
| 范围控件 | `MonthFilter` 紧凑单行：年份选择、12 个月份按钮（含各月室外活动数）、「全年」、范围/基准说明；分类计数在右侧「扫描、质量标记与诊断」折叠区。 |

### 3.3 地图样式、坐标与布局（§3.3）

| 项 | 实现 |
|---|---|
| 底图 | 默认暗色矢量重建（见 §1）；白名单图层 `tb-dark-background / tb-dark-urban / tb-dark-water / tb-dark-waterway / tb-dark-roads / tb-dark-boundary / tb-dark-place-label / tb-dark-place-local-label / tb-dark-water-label / tb-dark-waterway-label / tb-dark-road-label` + 轨迹/点层；无栅格、无 POI 图标、无 3D；服务商署名（OpenFreeMap/OpenMapTiles/OpenStreetMap）在地图右下与导出角落保留，并从 HTML 实体解码为可读文本（`©`）。无 glyphs 时保留无文字地图并记录 `LABEL_GLYPHS_UNAVAILABLE`。 |
| 关键地点标签 | 真实 `place` / `water_name` / `transportation_name` 字段与 MapLibre collision；zoom 8–10 城市/区域/主要水体，11–14 增加城区与关键道路；`landmarkLayers.ts` 从真实已加载瓦片按到当前路线距离均衡选取最多 6 个（2 城市/区域 + 本地地点 + 1 河湖 + 2 道路），仅对这些名称设置过滤；工作台在 idle/moveend/活动变化时节流刷新，导出在首帧稳定等待并在每帧渲染前节流刷新。 |
| 轨迹图层 | 四层语义：历史 `#33BBD4` 2.6 px、当前活动完整上下文 `#69D7E8` 2 px/0.42、当前已绘前缀 `#FFD13B` 5 px + 11 px 低透明 halo、当前进度点 `#FFF4A6` 核心 + `#FFD13B` 描边/外圈；圆角连接；断 segment 不连线、不补线。活动完成时上下文与进度点清空、路线并入历史；终帧仅历史层。**无**方向箭头/断点跳点/未来虚线/图例/质量点/地图内工具条；原始质量标记与诊断仅在右侧折叠区展示。 |
| 坐标与相机 | 原始点/缓存/API 恒为 WGS84 `[lon,lat]`；默认直接使用。`MAP_DISPLAY_CRS=GCJ02` 时前端批量调用后端 `/coordinates/convert` 一次，图层、相机与 bounds 共用同一组转换后坐标；转换失败显示 `crs-error-notice` 并停止该视口地图导出。共享 `cameraPlanner.ts`（纯函数，工作台/视频共用）：cursor 0 与末 2% 为范围总览（48 px、maxZoom 14、north-up/pitch 0）；活动局部包含已绘前缀 + 当前段前方最多 15% 或 2 km 的 lookahead，局部 padding 96 px、最小 600 m×400 m、zoom 10–15；新活动开始后保持上一镜头 0.8 s（覆盖结束后 0.5 s 保留）再以 650 ms smoothstep 过渡；最后 12% 平滑回总览。工作台 `easeTo` 650–1000 ms、节流 250 ms；重规划条件为当前点移动 >180 m、离画面中心 >短边 20% 或距上次 >800 ms（相位/活动切换立即）。手动拖动/滚轮/缩放后暂停跟随并显示「恢复跟随」；「总览」平滑回总览并暂停跟随，播放/重播或点击按钮恢复；纯暂停/拖动保留当前镜头，自然到达末尾仍回总览。空范围保留上一相机、不画轨迹并提示「该范围没有室外骑行」。 |
| 布局 | 桌面侧栏 320 px（300–340 区间），地图优先；视口 ≤900 px 切单列、页面可滚动，地图高 `clamp(320px, 53vh, 680px)`；播放器可换行；`ResizeObserver` 同步 `map.resize()`；`fitBounds` 前先 `map.resize()` 避免布局切换时用旧容器尺寸。 |
| 加载状态 | 播放中/未就绪/空范围：首屏进度、`incomplete-banner`、`empty-range-banner`、`map-empty-overlay`、`diagnostics-banner`（缺少开始时间/本地日期/可绘制轨迹的条目未纳入回放时）。 |

### 3.4 导出合同与任务稳定性（§3.4）

| 项 | 实现 |
|---|---|
| 时长选项 | 导出面板三选一：**年度总览自适应时长（默认，=当前范围 1× D）**、**90 秒 · 紧凑短片**、**自定义时长**（整数秒输入，首次预填 90；空/非整数/≤0 提示并禁用）。显示当前范围 1× 时长、目标时长、`短片将加快轨迹展示`、部分活动可能跨相邻帧完成等提示。默认标题为 `${year} 年度骑行`（筛选后 `${year} 年 MM 月骑行`），PNG 可编辑；标题区第二行为范围标签（如 `2026 年 03、04 月`）。 |
| 请求字段 | PNG：`{months, year, width, height, title, trimEndpoints}`。视频：`{months, year, playbackProfile:"annual_v1", durationMode:"adaptive"|"fixed", durationSeconds?, width, height, fps, format, trimEndpoints}`；自适应必须省略 `durationSeconds`，固定模式须正整数。非法组合/非正整数/帧数溢出 → HTTP 422。 |
| 旧客户端兼容 | 省略 `durationMode`：沿用固定语义，只接受 30/60/90，缺省 60，服务端归一化存储为 `durationMode:"fixed"`；旧 `mode` 字段仍接受并校验，但**不再驱动**新导出时间轴（新导出始终按 `annual_v1` 时间轴渲染）；旧 30/60 请求继续有效。 |
| 重复提交 | 任务列表存在 `queued/running` 时 UI 禁用所有导出按钮；同一范围/格式/时长模式与时长/尺寸/fps/裁剪/标题（视频另含 `mode`）在已有活动任务创建后 **2 秒内**再次提交，前后端均复用已有 `jobId`（HTTP 200，不新建、不启第二个 worker）；2 秒后或旧任务终态可新建。 |
| 渲染管线 | 导出 runner（`/?exportJob=<jobId>`）不读取交互 store：按请求年份/月份重新加载并冻结活动、轨迹、样式与范围相机；与工作台同一 `annualPlayback`/`renderState`、`mapStyle`、`cameraPlanner` 与 `landmarkLayers`。PNG 渲染 `cursorMs=D` 全范围 + 总览相机；视频 `T = D`（自适应）或 `durationSeconds×1000`，`N=max(2, round(T×fps/1000))`，第 k 帧 `cursor=D×k/(N-1)`，首帧空、末帧完整；逐帧 `cameraForCursor→jumpTo`。帧同步只等待发生变化的源与相机（相机等待 30 s `CAMERA_SYNC_TIMEOUT`、源软超时 4 s + idle 兜底 15 s、render 10 s），无变化复用上一画面；逐帧 `captureStream(0)+requestFrame()`，`MediaRecorder` 以 `recordStart+k×1000/fps` 对齐；开始前上报 `targetDurationMs/requestedFrameCount` 以获得基于时长的录制超时 `max(420, T/1000×5+180)` 秒。 |
| 动态相机与叠加 | 相机逐帧使用共享 `cameraForCursor`：首帧/总览、活动局部、切换保持/过渡、结尾 12% 回总览；`frameCount` 逐帧计数，`cameraTransitionCount` 记录实际相机跳转帧数。叠加同时绘制：左上标题+范围、左下「当前骑行」（该帧里程/爬升/移动时间/可用速度·海拔·心率·踏频·功率·温度，缺失 `—`，整场缺字段隐藏）、右下「累计总计」（截至该帧里程/爬升/次数/活跃天/移动时间）；背景 `rgba(3,18,30,0.82)`。当前活动为空时明确显示空态，不沿用上一活动瞬时数据；海报结束帧空态卡片紧凑、视频卡片尺寸固定以保证布局锁定。卡片位置由 `overlayLayout.ts` 按 16 px 路线占用网格与进度点 120 px 强占用在四种角落组合中选择，视频首帧锁定；末帧统计等于范围汇总（`statsAtEndMatchesScope`）。 |
| 清单（manifest） | 任务运行中持久化：`kind, format, width, height, fps, targetDurationMs, requestedFrameCount, frameCountRendered, baselineDurationMs, durationMode, playbackProfile, durationSeconds, fasterThanBaseline, actualRecordedWallMs, actualRecordedWallMsDeltaMs, drainMs, encodedDurationMs(null; browser probe), encodedDurationProbed(false), monotonicCursor, statsAtEnd, statsScope, statsAtEndMatchesScope, cameraProfile:"annual-follow-v1", mapStyleProfile, overlayVersion:"two-card-v1", currentStatsIncluded, totalStatsIncluded, cameraTransitionCount, errorStage, overlayLayout, landmarks{names,layers,candidates,activityId}, finalFrameDebug{cursorMs,currentActivityId,segments,mapSourceFeatures,syncResult,stateVersions}, overlay{...}, trim, basemap{sourceType,sourceIds,sourceLayers,labelLayers,labelStatus,glyphsUrl,attribution,...}, mapSync{cameraUpdates,cameraWaits,...}, ...`。`GET /export/jobs/{id}/manifest` 返回 `{jobId, kind, request, manifest, status, outputFile}`。 |
| 任务阶段与取消/失败/重试 | runner 依次上报 `preparing → map_ready → recording → uploading → (transcoding) → completed`；`GET /jobs` 的 `stage` 持久化这些值（旧 `export`/`parse` 等兼容）。取消置 `cancelled` 且禁止上传产物；取消在 UI 为中性色「已取消」，不进入失败统计；失败/取消后无残留文件（含 `.tmp_*`），浏览器 profile 清理；失败清单写 `errorStage`；`retry` 重置队列并按任务原 `autoStart` 语义决定是否自动起 worker。服务重启把遗留 `queued/running` 标记为 `failed`+`JOB_INTERRUPTED_RESTART`，completed 保留可下载。任务列表默认显示最近 5 条进行中/已完成任务；失败与取消折叠在 `<details>` 中，并提供「清理失败/取消记录」（`POST /jobs/clear`，默认仅清 failed/cancelled，`includeCompleted=true` 才清已完成产物）。 |
| 隐私裁剪 | `trimEndpoints{enabled, meters}` 默认关闭；启用时按整次活动同段距离累计确定两端裁剪范围，逐帧在可见范围内截取当前前缀；导出几何/视野变化但源数据与统计不变；裁空可省略并提示，全部裁空明确失败 `TRIM_REMOVED_ALL_TRACKS`。 |
| PNG/WebM/MP4 | PNG 严格校验签名、IHDR CRC、IEND、宽高；WebM 校验 EBML 头；MP4 需 FFmpeg：`mp4Available=false` 时前端禁用 MP4 选项并提示，后端对 `format="mp4"` **在创建 job 前**返回 HTTP 409（detail 以 `FFMPEG_NOT_AVAILABLE` 开头，说明配置 `FFMPEG_PATH` 或改用 WebM；`autoStart` 两值均如此，不产生 job/文件/worker）。候选媒体全部写入 `data/exports/<server-generated>`，原子替换。 |

---

## 4. 目录结构

```text
TrailBloom/
  backend/
    app/
      main.py, settings.py
      domain/        (models.py, enums.py, policies.py)
      application/   (scan_service.py, playback_service.py, statistics_service.py, export_service.py)
      infrastructure/(fit_reader.py, classifier.py, normalizer.py, track_quality.py, sqlite.py,
                      repositories.py, track_store.py, map_provider.py, ffmpeg.py)
      interfaces/    (api.py, schemas.py, cli.py)
    migrations/001_initial.sql
  frontend/
    index.html
    src/
      main.tsx, react-shim.d.ts
      app/App.tsx, app/app.css
      domain/
        annualPlayback.ts, annualPlayback.test.ts      # 年度自适应预算/游标/诊断
        renderState.ts, renderState.test.ts            # 快照、前缀统计、渲染状态、裁剪
        exportTiming.ts, exportTiming.test.ts         # T/N、帧游标、短活动判定
        timeline.ts, format.ts                         # 旧 API 兼容时间轴与格式化
      shared/api/client.ts, shared/types/api.ts, shared/state/store.ts, shared/state/store.test.ts
      features/map/
        MapView.tsx, mapStyle.ts, mapStyle.test.ts, mapLayers.ts, mapLayers.test.ts,
        cameraPlanner.ts, cameraPlanner.test.ts, landmarkLayers.ts, landmarkLayers.test.ts
      features/playback/(PlaybackBar.tsx, playbackClock.ts)
      features/statistics/StatsPanel.tsx
      features/filters/MonthFilter.tsx
      features/export/
        exporter.ts, exportMapSync.ts, exportLabels.ts, canvasOverlay.ts,
        overlayLayout.ts, overlayLayout.test.ts, canvasOverlay.test.ts,
        exporter.test.ts, exportMapSync.test.ts, ExportPanel.tsx, exportClient.ts
    dist/            (npm run build 生成，FastAPI 静态挂载)
  data/
    index.sqlite     (4 张固定表)
    tracks/          (<32位hex>.json.gz)
    exports/         (导出产物)
    logs/            (last_scan_report.json, verify_dataset_report.json, e2e_browser_report.json, e2e_*.png 等)
  scripts/
    verify_dataset.py             # FIT/SQLite 复算与 Schema 验收（读取真实数据）
    verify_annual_duration.py     # 规格 §3.1 年度自适应时长独立只读复算（全年/单月/单次 + 基线校验）
    e2e_browser_verify.py         # 真实浏览器验收（A/G/B/C/D/E/F，真实数据 + 真实矢量底图）
    final_acceptance_evidence.py  # 读取最终 E2E 报告/任务清单，保存截图、真末帧与 final_export_manifest.json
  tests/
    fixtures/synthetic_cases.json
    test_normalizer.py, test_classifier.py, test_track_quality.py, test_statistics.py,
    test_api.py, test_export_contract.py, test_export_stability.py, test_export_worker_stability.py
  requirements.txt, package.json, package-lock.json, vite.config.ts, tsconfig.json
  run.ps1, run.cmd, README.md, 全年骑行轨迹展示评审与优化规格.md
```

---

## 5. API 摘要（前缀 `/api/v1`）

- `GET /health` → `{status:"ok", schemaVersion, parserVersion, ruleVersion}`
- `GET /config` → `timezone, map{sourceType,styleUrl,tileUrl,attribution,sourceCrs,displayCrs,maxZoom,tileSize,style}, mapDisplayCrs, playback{...}, track{...}, video{width,height,fps,defaultDurationMode:"adaptive",durationOptions:[90],resolutionOptions,ffmpegAvailable,mp4Available}, availableMonths[]`；矢量模式默认暗色重建，栅格回退为 `#071923` + 指定压暗 paint。
  - 矢量模式 `map.style=null`（由前端 `mapStyle.ts` 从 `styleUrl` 重建）；栅格模式 `map.style` 为弱化栅格样式。
- `GET /activities?month=&classification=&quality=&page=&pageSize=`、`GET /activities/{id}`、`GET /activities/{id}/track?detail=full|display`（缓存与 API 恒为 WGS84；`display` 抽稀仅用于旧接口）
- `GET /stats?month=&cursorUtcMs=&classification=OUTDOOR_TRACK&mode=compressed`：**保留旧游标统计口径**（后端 `compressed/calendar/per_activity` 语义与兼容测试保留）；新工作台/导出使用前端 `annual_v1` 快照与 `RenderState`，不再依赖该游标接口做显示。
- `GET /playback/timeline?mode=compressed|calendar|per_activity&months=&selectedActivityId=`：保留旧时间轴编译接口用于兼容与交叉验证；新交互与导出不调用它，而使用 `annualPlayback.compileAnnualTimeline`。
- `POST /export/png`：`{months, year?, width, height, title, trimEndpoints?}` → `{jobId}`（PNG 始终渲染当前范围 `cursorMs=D`）。
- `POST /export/video`：`{months, year?, mode?, durationMode?, durationSeconds?, playbackProfile?, width, height, fps, format, trimEndpoints?}` → `{jobId}`。
  - `durationMode:"adaptive"` 要求 `playbackProfile:"annual_v1"` 且不得带 `durationSeconds`；`durationMode:"fixed"` 必须正整数 `durationSeconds`（帧数需在 JS 安全整数内）；省略 `durationMode` 为旧客户端固定语义（仅 30/60/90，缺省 60）。
  - `mode` 仍接受 `compressed|calendar|per_activity` 并通过校验，但新导出统一按 `annual_v1` 时间轴渲染。
  - `format:"mp4"` 且 FFmpeg 不可用 → **HTTP 409**，`detail` 以 `FFMPEG_NOT_AVAILABLE` 开头，不创建 job/文件/worker；FFmpeg 可用时保持上传 WebM 后后台转码与 `ftyp` 校验。
  - 相同活动请求 2 秒内重复提交（含 PNG）→ HTTP 200 返回已有 `jobId`，不新建。
- `POST /export/jobs/{id}/report`（支持 `preparing/map_ready/recording/uploading/transcoding/completed` 阶段，缺省不覆盖当前阶段）、`POST /export/jobs/{id}/artifact`、`GET /export/jobs/{id}/manifest`、`POST /jobs/{id}/cancel`、`POST /jobs/{id}/retry`、`GET /jobs`、`GET /jobs/{id}`、`POST /jobs/clear?includeCompleted=false|true`（默认清理 failed/cancelled 导出任务、runtime 与关联文件，返回 `{cleared, jobIds}`；不触碰 scan jobs）
- `GET /exports/{filename}`：仅允许 `data/exports` 下纯文件名；`..`、斜杠、绝对路径、`.tmp_*` 一律拒绝。
- `POST /coordinates/convert`：`{coordinates:[[lon,lat],...], targetCrs?}` → 单次 WGS84→GCJ02（中国大陆外原样）；前端 GCJ02 模式仅调用一次。
- `POST /scan`、`GET /scan/report`、`GET /diagnostics`、`POST/GET /classification-overrides`、`POST /config/timezone`：扫描、诊断、人工覆盖与时区配置保留。

---

## 6. CLI

在 `TrailBloom/` 下执行（推荐 `.venv\Scripts\python.exe`）：

- 扫描：`python -m backend.app.interfaces.cli scan --input ..\downloads --data-dir .\data [--force] [--strict]`
- 服务：`python -m backend.app.interfaces.cli serve --host 127.0.0.1 --port 8765 [--input ...] [--data-dir ...] [--static frontend\dist] [--scan]`
- 导出（走运行中服务或自动拉起临时服务，无头浏览器真实渲染）：
  - PNG：`python -m backend.app.interfaces.cli export --type png --months 2026-03,2026-04 --width 1920 --height 1080 --title "2026 春季骑行"`
  - WebM：`python -m backend.app.interfaces.cli export --type video --duration 30 --fps 30 --width 1280 --height 720 --format webm`
  - MP4（需配置 `FFMPEG_PATH`）：`python -m backend.app.interfaces.cli export --type video --format mp4 --duration 30`

---

## 7. 测试与验证命令

```powershell
# 后端（当前 101 项通过；含导出合同/worker 稳定性/导出稳定性/统计/清洗/API）
.\.venv\Scripts\python.exe -m pytest tests -q

# 前端单测（当前 140 项通过 / 12 个文件：annualPlayback 16、renderState 12、exportTiming 31、mapStyle 7、mapLayers 4、cameraPlanner 9、landmarkLayers 9、store 10、exportMapSync 24、canvasOverlay 7、overlayLayout 5、exporter 6）
node D:\Node\node_modules\npm\bin\npm-cli.js test
# 前端类型检查与生产构建
node D:\Node\node_modules\npm\bin\npm-cli.js run build

# 真实数据独立复算（只读；输出年度/各月/单次预算与基线校验）
.\.venv\Scripts\python.exe scripts\verify_annual_duration.py
# 数据集/Schema 验收
.\.venv\Scripts\python.exe scripts\verify_dataset.py --input ..\downloads --data-dir .\data

# 真实浏览器 E2E（先启动 8765 主服务；见下）
.\.venv\Scripts\python.exe scripts\e2e_browser_verify.py --main-url http://127.0.0.1:8765

# 最终截图 / 真末帧 / 合并 manifest（E2E 完成后执行）
.\.venv\Scripts\python.exe scripts\final_acceptance_evidence.py

# 仅复验 A15 / B7 并合并进既有报告（同一 build；记录在 measured.recheckA15）
.\.venv\Scripts\python.exe scripts\e2e_browser_verify.py --main-url http://127.0.0.1:8765 --recheck-a15 --recheck-b7
```

**当前验收结果（2026-12-31）**：`pytest` **101 passed**；`vitest` **140 passed**（12 files）；`npm run build` 通过（最终 `dist/assets/index-Dm9jYExP.js`）；`verify_annual_duration.py` 通过（全年 103,585 ms、3 月 4,855 ms）；E2E **30/30 PASS + 1 skipped**（B8：FFmpeg 不可用，MP4 编码未实测；B8 已验证 409/不建任务），报告 `data/logs/e2e_browser_report.json`。

E2E 启动方式（保持主服务运行、避免并发重导出）：

```powershell
# 终端 1：主服务
cd TrailBloom
.\.venv\Scripts\python.exe -m backend.app.interfaces.cli serve --host 127.0.0.1 --port 8765 --data-dir .\data

# 终端 2：验收（约 12–18 分钟；报告自动写入 data/logs/e2e_browser_report.json；用 Tee 同时落盘终端日志）
.\.venv\Scripts\python.exe scripts\e2e_browser_verify.py --main-url http://127.0.0.1:8765 2>&1 | Tee-Object -FilePath data\logs\e2e_run.log
# 可选 --skip-video 跳过长视频（自适应/90s/45s/3 月与取消场景）
```

E2E 覆盖（真实数据 + 真实 OpenFreeMap 矢量底图 + 本机硬件 WebGL Chrome）：

- **A（隔离 18765）**：A1 暗色矢量白名单/城市·水体·道路·边界/真实标签层与最多 6 个附近标签/四层轨迹与进度点颜色/署名；A2 倍速 0.5/1/2/4 实测比例与 1× 墙钟误差；A3 全年 1× 真实回放时长与末态、`historySetData` 增量；A4 共享 `cameraPlanner`：0% 总览、25/50/75% 局部聚焦、90% ending、99/100% 总览；播放中 0.8s 保持→局部；手动拖动暂停跟随/恢复按钮；总览按钮暂停跟随；7 月独立范围与结尾总览；暂停+立即跳转/4× 1.7 s 更新 7 次；A5 渐进轨迹/无提前路线/490 段与缓存逐点一致/同游标可复现/后退清理；A6 全年、2026-07、空月 2026-01、2026-03 累计与范围 vs 只读 SQLite；A7 无功率隐藏、真实 0 rpm、单点 null「—」、心率可用性；A8 空格/修饰键/长按/按钮单次切换/输入框/滑块方向键；A9 拖动暂停/恢复/时钟不推进/Escape 取消；A10 活动跳转；A11 真实切 tab 后台暂停 10s 不跳时；A12 1440×900、900×768、390×844 布局与截图；A13 加载耗时、20 次随机 seek p50/p95、historySetData 计数、GPU/浏览器；A14 无绝对路径泄漏、路径穿越拒绝、`../downloads` 不变、SQLite 只读；A15 CDP 阻断 3 月轨迹请求 → 不完整提示/播放与导出禁用/4 月可播/解除+重试恢复 103585 ms。
- **G（隔离 18769，克隆数据改名 3 月缓存）**：`diagnostics-banner`、`snapshot-diag-NO_DRAWABLE_TRACK` 出现在右侧诊断列表、不崩溃、时长与合计只统计已纳入的 51 条（102,025 ms；1235.89 km/3079 m/18 天/54:55:47）。
- **B/C（主服务 8765）**：B0 health/config；B0b 主工作台先调到 2×/≈40% 并暂停；B1 PNG 全年 1920×1080（manifest 统计=SQLite、暗色底图、标签状态、双卡片布局、最多 6 个 landmark、署名）；B2 自适应 WebM 全年（3108 帧，目标 103.585s，工作台 2×/游标不影响；manifest 记录 cameraProfile/overlayVersion/cameraTransitionCount/landmarks/overlayLayout/两卡标志）；B3 固定 90s（2700 帧）；B4 自定义 45s（1350 帧）；B5 3 月自适应（4855 ms、146 帧，验证 1× 基准与工作台 2× 无关）；B6 三支视频 50% 归一化进度帧 MAD 对比；B7 取消运行中视频（无产物/无临时文件/profile 清理）+ 后续 1280/960 PNG 与队列恢复；B8 FFmpeg 不可用时 `format="mp4"` 返回 **409**（detail 以 `FFMPEG_NOT_AVAILABLE` 开头、提示 FFmpeg/WebM），`autoStart=true/false` 均不建任务/产物；MP4 编码未实测（skipped）。
- **D（隔离 18766，`MAP_STYLE_URL` 不可达）**：`basemap_unavailable`、仍可浏览 490 段、重试按钮、PNG 失败 `BASEMAP_UNAVAILABLE` 无产物、重试回到失败态。
- **E（隔离 18767，`MAP_DISPLAY_CRS=GCJ02`）**：全部 490 个可绘制段 / 66,745 个坐标（缓存总点 66,750，其中 5 个单点段不绘制）逐点等于后端单次转换、与二次转换不同、原始 WGS84 混入计数 0、无 `crs-error-notice`。
- **F（隔离 18768）**：`autoStart=false` 上传合法 PNG 完成 → 重启后 completed 保留可下载；模拟 running 任务重启后 `failed`+`JOB_INTERRUPTED_RESTART`；`autoStart=false` 任务 retry 保持 queued（不自动起 worker，本场景不测 retry worker）。
- **补充**：`tests/test_export_contract.py` 覆盖新字段/422/旧 30/60/120s 兼容；`tests/test_export_worker_stability.py` 覆盖真实 420s 渲染超时与取消/清理（e2e 不等待 420s 真实超时）。
- **外部网络抖动的处理**：OpenFreeMap 偶发冷启动抓取失败时，A1 走真实 UI「重试底图」最多 2 次（`load.retryAttempts`），B1–B5/B7 恢复导出若因 `BASEMAP_UNAVAILABLE` + `Failed to fetch` 瞬时失败，经正常 `POST /jobs/{id}/retry` 再试 1 次（`attempts` 记录）；重试后仍失败则照常 FAIL，不掩盖实现缺陷。

### 7.1 本次验收实测（2026-12-31，真实数据，本机 Chrome 159 + Intel UHD 630）

> 以下为本次 `scripts/e2e_browser_verify.py` 运行写入 `data/logs/e2e_browser_report.json` 的实测值；不同硬件/网络下会有小幅波动。

| 项目 | 实测 |
|---|---|
| 数据基线（只读 SQLite） | 52 室外 / 84 室内；1,237.71 km；3,082 m；55:06:24；19 天；月份 `03=1 04=7 05=11 06=14 07=1 08=12 10=6` |
| 程序基准 D | 全年 103,585 ms（01:44）；03=4,855；07=6,000；空月 0；单次 1,515–6,000 ms |
| 加载 | 导航→数据就绪 1.87 s；导航→底图 ready 8.79 s（OpenFreeMap style 约 4.6 s + TileJSON 0.3 s + 瓦片；网络慢时波动） |
| 全年 1× 回放实测 | 墙钟 **103.633 s** vs 程序 D 103.585 s（偏差 **+0.048 s**，容差 ≤1 s）；末帧 cursor=103,585、completed=52、currentActivity=null、map historyFeatures=490/currentFeatures=0/contextFeatures=0/pointFeatures=0 |
| 倍速比例（2 s 墙钟） | 0.5×：991.65 ms / 期望 1002.4 ms；1×：1983.3 ms / 墙钟 2004.2 ms（误差 −20.9 ms）；2×：3966.6 ms / 期望 4012 ms；4×：7932.8 ms / 期望 8020 ms；比值约 0.9893 / 0.9896 / 0.9887 / 0.9891 |
| 相机（A4） | 共享 planner：初始 cursor=0 总览 zoom **8.179159**（与 A3 结束/空月/回切全年一致）；25% local zoom 11.477、50% 11.174、75% 10.417；90% `ending` zoom 10.718；99%/100% 回到总览 8.179；播放 2.7 s 后进入 `switch/local`；手动拖动暂停跟随→「恢复跟随」回到 planner 目标；「总览」暂停跟随→按钮恢复；7 月范围初始/结束总览一致（zoom 11.429 与结束一致），播放中放大；4× 播放 1.7 s 相机更新 7 次（1..10 门限，无逐帧跳动）；全程 bearing 0 / pitch 0 |
| 拖动/seek 响应 | 20 次随机 seek：**p50 17.1 ms、p95 22.8 ms、max 27.6 ms**（paint 后 p95 37.7 ms；目标 p95 ≤100 ms） |
| `historySetData` | 加载后 1 次；A2 倍速测试后播放前 10 次；全年 1× 回放后 62 次 → **增量 52**（=52 个完成边界，非边界 0 次，≤53） |
| 统计（A6） | 全年末帧 1237.71 km / 3082 m / 52 次 / 19 天 / 55:06:24；7 月 39.12 km / 62 m / 1 次 / 1 天 / 02:14:08；3 月 1.82 km / 3 m / 1 次 / 1 天 / 00:10:37；空月全 0；`stats-scope` 仅筛选时出现，筛选视图折叠项保留全年合计；末帧 `stats-cursor`=范围合计 |
| 渐进与可复现（A5） | 0/25/50/75/100%：历史 0→83→195→291→**490** 段（非递减）、当前 0→8→…→0 变化；100% 的 490 段/66,745 坐标与缓存逐点 0 差异（无跨段连线）；同游标重复 seek 的 history/current GeoJSON 字符串完全一致；75%→25% 精确回到 83 段/8 当前段，不保留未来数据 |
| 指标与 0 值（A7） | 真实数据 0 条活动有功率 → `card-power` 不存在且显示「整场无功率数据…」；真实 0 踏频点显示 `0 rpm`；单点 null 显示 `—`；有 HR 活动显示 `128 bpm`，无 HR 活动不显示心率卡片 |
| 交互（A8–A11） | 空格切播/暂停；长按 repeat 与 Ctrl/Meta/Alt+Space 均不切换；聚焦播放按钮空格只切换一次；聚焦自定义时长输入框/滑块时空格不切换；滑块 ArrowRight 期间暂停（scrubbing=true）并在 keyup 恢复；拖动按下暂停、移动跟随、按住时钟不推进、释放恢复、Escape 取消保持暂停；活动跳转暂停并定位到区间起点（1720 ms）；真实 CDP 切 tab 隐藏 10 s：游标 3116.6 ms 不变（drift 0.0，恢复后仅 +16.7 ms），恢复后从当前游标继续 |
| PNG 全年 | 1920×1080，**1,233,359 字节**，耗时 12.31 s（`png-20261231-00004430`，`data/logs/e2e_export_full_year.png`）；manifest 统计=SQLite（52/19/1237707.81/3082/198384）、暗色矢量底图、`labelStatus=ready`、6 个 landmark、`overlayLayout=current-bl__total-br`、两卡标志 true、署名齐全 |
| 自适应 WebM（全年 1920×1080） | 目标 103.585 s / 3108 帧；实际 **103.781 s（偏差 +0.196 s**，容差 2.07 s；含末帧 150 ms worker 稳定等待）；录制墙钟 103,782 ms（drain 415 ms）；耗时 115.26 s；**103,276,001 字节**（动态镜头使体积较旧固定相机约 33 MB 增大）；`<video>` 可播放/50%/真末帧 ended 正常；工作台 2×/游标 41,430 未影响导出；`statsAtEndMatchesScope=true`；相机跳转 1391 帧、6 个 landmark、末帧历史 490/当前清空记录在 manifest |
| 固定 90 s（1920×1080） | 目标 90 s / 2700 帧；实际 **90.165 s（偏差 +0.165 s**，容差 1.8 s）；墙钟 90,166 ms；耗时 102.48 s；90,244,546 字节；真末帧 ended/无当前路线与进度点 |
| 自定义 45 s（1920×1080） | 目标 45 s / 1350 帧；实际 **45.165 s（偏差 +0.165 s**，容差 0.9 s）；墙钟 45,169 ms；耗时 58.66 s；36,628,539 字节；真末帧 ended/无当前路线与进度点（`debug_45b_end` 人工复核） |
| 3 月自适应 | 目标 4.855 s / 146 帧；实际 **5.004 s（偏差 +0.149 s**，容差 0.5 s）；墙钟 5,006 ms；耗时 14.22 s；2,987,616 字节；`statsAtEnd`=3 月（1 次/1 天/1817.25 m/3 m/637 s）；真末帧 ended 检查通过；工作台仍为 2×/游标 41,430 |
| B6 50% 帧一致性 | 理论中帧进度 0.500161/0.500185/0.500371（51,809.17/51,811.69/51,830.89 ms，游标差约 22 ms）；动态镜头/标签下的像素 MAD：adaptive↔90s **4.13**、adaptive↔45s **7.20**、90s↔45s **6.36**（阈值 12/255） |
| 取消/恢复 | 60 s 视频运行中（0.23 s 观察到 running）取消 → `cancelled/CANCELLED`（0.20 s 终态）、`outputFile=null`、`data/exports` 无该 jobId 文件、Chrome profile 已清理；随后 1280×720（10.27 s，`png-20261231-00005098`）与 960×540（12.55 s，`png-20261231-00005156`）PNG 均成功 |
| 阻断轨迹/缺失缓存 | A15：3 月轨迹请求被阻断 → 不完整提示、播放/导出禁用、全年 D=102,025 ms、4 月 D=28,180 可播、解除+重试恢复 103,585 ms；G：改名 3 月缓存 → 诊断横幅+右侧 `snapshot-diag-NO_DRAWABLE_TRACK`、不崩溃、51 条/102,025 ms、1235.89 km/3079 m/18 天/54:55:47 |
| MP4 | FFmpeg 不可用 → 两次请求（autoStart=true/false）均 **HTTP 409**、`detail` 以 `FFMPEG_NOT_AVAILABLE` 开头并提示配置 FFmpeg 或改用 WebM、**无新 job/无产物**；MP4 编码未实测（B8 skipped） |
| 安全/只读 | 0 路径泄漏；4 种 `../` 穿越 400/404；`../downloads` 哈希前后一致；`mode=ro` 写入被拒 |
| GCJ02 | 490 个可绘制段 / 66,745 个坐标全部等于后端单次转换，最大误差 <1e-6，原始 WGS84 命中 0（缓存总点 66,750，5 个单点段不绘制） |
| 布局 | 1440×900 两列（地图 1084×632、侧栏 320 px、播放器 110 px 在视口内）；900×768 与 390×844 单列、可滚动、地图高 407.03 / 447.31 px；无横向溢出；截图 `data/logs/e2e_layout_*.png` |
| 浏览器/硬件 | Chrome 159.0.8154.113；OpenFreeMap；ANGLE Intel UHD Graphics 630 D3D11（硬件 WebGL） |

> **最终验证**：E2E 最终结果为 **30/30 PASS + 1 skipped（B8 MP4，FFmpeg 不可用）**，来自**最终 build `index-Dm9jYExP.js`**（暗色地图/四层路线/共享镜头/双卡片/末帧 MapLibre worker 稳定刷新）上的完整全量运行（含 A1–A15、G、B0–B8、D、E、F；报告 `data/logs/e2e_browser_report.json`，生成于 2026-12-31T03:41:05Z；终端日志 `data/logs/e2e_full_final5.log`）。B8 验证了 `format="mp4"` 返回 409、不创建任务/产物，MP4 编码仍未实测。此前 `index-Bitiv1NV.js` 上曾得到 30/30（但末帧仍残留上一活动进度）；该问题已修复并在最终 build 上重新全量验证。最终视觉/真末帧/合并 manifest 证据在 `data/logs/final_export_manifest.json` 与 `data/logs/final_*`。

### 7.2 导出故障诊断（基于真实 `export_jobs` / `job_runtime` / 复现，2026-12-31）

基线数据库 `data/index.sqlite` 共 62 条导出记录（24 PNG completed、22 video completed、8 cancelled、8 failed），逐项区分如下：

| 类别 | 数量 | 记录/原因 | 本轮处理 |
|---|---:|---|---|
| 正常完成 | 46 | 历史 PNG/WebM 验收产物 | 保留；本轮修复不删除 completed 产物 |
| 用户/测试取消 | 8 | `CANCELLED` / `Cancelled by user`（7 video + 1 PNG；B7 与历史取消测试） | 不是故障；UI 改为中性灰「已取消」，折叠到历史，不进入失败统计 |
| MP4 能力缺失（历史） | 5 | `FFMPEG_NOT_AVAILABLE`：旧逻辑先建 job、录制 WebM 后才发现无 FFmpeg | **已修复**：`mp4Available=false` 时 UI 禁用并提示；后端在创建 job 前返回 409，`autoStart` 两值均无 job/文件/worker；B8 改为验证 409 |
| 老 runner 地图加载超时 | 1 | `EXPORT_EXCEPTION: MapLibre load timed out after 45000ms`（2026-12-30 早期固定相机 runner，旧请求 30s/1080p） | 历史实现；当前 runner 使用 `MAP_STYLE_TIMEOUT`/`BASEMAP_UNAVAILABLE` 有界等待、真实视口瓦片检查，本机复现已不可见 |
| 浏览器进程外部退出 | 1 | `HEADLESS_EXPORT_ERROR: Browser process exited during export: no close frame received or sent`（旧请求 30s/1080p） | 历史瞬态；当前 CDP 轮询检测浏览器退出并进入 failed，`finally` 清理；本轮 E2E 未复现 |
| 服务重启中断 | 1 | `JOB_INTERRUPTED_RESTART`（扫描/服务重启时遗留 queued/running） | 预期语义，保留；E2E F 验证 completed 保留、running 标 failed、retry(autoStart=false) 仍 queued |
| 取消/失败后的重复/残留风险 | 0（当前复现） | 旧 UI 可能把取消显示成红色错误、任务列表混入大量失败/取消；相同请求可重复建 job | **已修复**：`report_from_client` 终态保护、`cancel` 禁止上传、2 秒重复提交仲裁、任务列表最近 5 条 + 失败/取消折叠 + `POST /jobs/clear`、取消中性态；pytest `test_export_stability.py` 覆盖 |

结论：基线中 8 条 cancelled 属于正常用户/测试行为，5 条 MP4 属于能力缺失而非编码缺陷，3 条 failed 分别为老实现超时、历史浏览器进程外部退出与服务重启；本轮没有把历史失败伪装成成功，也没有把取消计入失败。仍未实测的是真实 FFmpeg 转码路径（本机无 FFmpeg），以及异常外部杀浏览器进程的端到端复现（由状态机/清理单测与历史日志说明覆盖）。

---

## 8. 当前环境限制与未验证项（如实记录）

1. **FFmpeg 不可用（按新规格禁用 MP4）**：当前 PATH 与常见路径均无 `ffmpeg`；WebM 可直接导出/播放，MP4 编码**未在本机实测**。`mp4Available=false` 时前端把 MP4 选项置灰并显示「需配置 FFmpeg」，`format="mp4"` 请求在**创建任务前**返回 HTTP 409（detail 以 `FFMPEG_NOT_AVAILABLE` 开头，提示配置 `FFMPEG_PATH` 或改用 WebM；`autoStart=true/false` 均不产生 job/runtime/文件/worker）。配置 `$env:FFMPEG_PATH="C:\path\to\ffmpeg.exe"` 并重启后启用后台 `libx264/yuv420p/+faststart` 转码与 `ftyp` 校验；该路径用 fake adapter 单测覆盖，真实 FFmpeg 未实测。
2. **WebM 实际时长受渲染/硬件影响**：MediaRecorder 按真实墙钟录制；runner 按 `recordStart+k×1000/fps` 对齐帧请求并等待**发生变化的源、相机与 render**。本机硬件 WebGL（Intel UHD 630）本轮最终实测：全年自适应目标 103.585 s / 实际 **103.781 s**（+196 ms）、3 月自适应目标 4.855 s / 实际 **5.004 s**（+149 ms）、90 s 实际 90.165 s、45 s 实际 45.165 s；其中 +0.15 s 来自末帧 worker 稳定等待，均远小于容差（2.07 / 0.5 / 1.8 / 0.9 s）。动态相机使相机更新帧数显著增加（全年 1391 次），但 30 s 挂起/降级与每帧只等待变化源/相机的机制保证了时长与目标一致；在较慢机器或软件 WebGL 下仍可能超出目标，不能把“编码时长”等同于“目标时长”；manifest 区分 `targetDurationMs`、`actualRecordedWallMs`、`requestedFrameCount`、`encodedDurationMs:null`，实际时长由浏览器 `<video>` 探测（seeked 后等待约 0.85 s 再取帧）。
3. **真实瓦片/网络依赖**：默认 OpenFreeMap 矢量底图需可访问 `tiles.openfreemap.org`；当前环境直连可达（本次 e2e 实测 style 约 1.6–2.9 s、底图约 6–7 s ready，偶发冷启动超时/失败）。实现已对 style/TileJSON 的网络超时与 5xx 自动重试 1 次（4xx 不重试）；e2e 在 A1 走 UI「重试底图」、B1–B5/B7 对瞬时 `BASEMAP_UNAVAILABLE` 自动重试 1 次并记录 attempts。把 `MAP_STYLE_URL` 指向不可达地址即可复现底图失败场景（e2e 场景 D）：仍可浏览缓存轨迹，含地图导出如实失败。
4. **浏览器版本**：验收使用本机 Chrome 159.0.8154.113（headless=new，硬件 WebGL）；其他版本（如 Edge/Chromium）未纳入本次 e2e。
5. **GCJ02 与 WGS84 底图错位**：`MAP_DISPLAY_CRS=GCJ02` 时坐标一次性转换为 GCJ02，但底图瓦片本身是 WGS84（OpenFreeMap/OSM）；因此轨迹相对底图会有约 300–600 m 的系统偏移，这是 GCJ02 显示模式的固有结果；若要精确对齐需使用 GCJ02 底图源。e2e 验证了“只转换一次、无 WGS84 混入”，未验证 GCJ02 底图对齐。
6. **旧 `mode` 字段不再驱动新导出时间轴**：`/export/video` 仍接受并校验 `compressed/calendar/per_activity`（旧客户端/测试兼容），但新导出统一使用 `annual_v1` 时间轴与 `durationMode`/`playbackProfile`；后端 `GET /playback/timeline`、`/stats?cursorUtcMs` 旧语义保留，供旧接口/回归测试使用。
7. **缺失轨迹/阻断请求**：A 场景用 CDP 阻断 3 月轨迹请求验证“不完整”禁用与重试恢复；G 场景用改名缓存验证“缺少可绘制轨迹”诊断与只统计已纳入活动。断网下整页离线加载（所有请求失败）未单独纳入 e2e；由加载失败/重试与后端错误处理覆盖。
8. **真实 420 s 渲染超时**：由 `tests/test_export_worker_stability.py` 覆盖；e2e 只验证取消/无残留与后续恢复。
9. **GCJ02 转换失败**：前端有 `crs-error-notice`/停止导出的实现与单测覆盖；e2e 未模拟转换接口故障（避免修改后端运行状态）。
10. **Chrome profile 目录清理（Windows）**：无头 worker 在 `finally` 中 `shutil.rmtree(profile_dir, ignore_errors=True)`；Windows 下刚退出的 Chrome 常短暂占用文件，早期实现会残留 `data/logs/.browser_profile_<jobId>`（历史目录仍在 `data/logs` 下，可手动清理，不属于 `data/exports` 产物）。后端已改为删除重试（4 次 × 0.4 s），本次 B7 复验 `browserProfileCleaned=true`；B7 验收判据本身只覆盖 `data/exports` 无产物、取消终态与后续恢复。
11. **A15/B7 的复验方式**：脚本提供 `--recheck-a15` / `--recheck-b7`：仅重跑对应检查并把结果合并进既有报告（`measured.recheckA15` 记录前一轮时间与被重跑项、旧报告备份为 `data/logs/e2e_browser_report_prev.json`），用于在脚本稳健性或实现小幅补丁后避免不必要地重跑全部 1080p 导出；完整验收仍以单次全量 `--main-url` 为准。
12. **关键地点标签的 max 6 与导出时序**：工作台从已加载真实瓦片查询候选并按路线距离均衡取最多 6 个名称，再过滤真实 symbol 图层；导出在首帧后等待 260 ms 让 MapLibre 异步符号布局稳定，之后每 400 ms 最多刷新一次。地图快速跳转/切换活动时，新区域标签可能比相机晚 1–2 帧出现（仍保持 ≤6）；若瓦片尚未加载则保留上一组标签，不会清空全部标签。重复名称的多段道路可能显示同名多段线标签，但唯一地点名 ≤6。
13. **动态相机与导出体积/网络**：逐帧相机移动使底图在局部区域重新取瓦片，全年 1920×1080 WebM 由旧固定相机的约 33 MB 增至约 100 MB（8 Mbps 上限 + 画面变化增多）；本机实测仍满足目标时长。若网络慢或瓦片服务抖动，导出相机移动过程中可能出现短暂未加载底图瓦片；`BASEMAP_UNAVAILABLE` 仅在首帧真实视口就绪检查失败时判失败，不等待每帧新瓦片。
14. **镜头规格边界取舍**：规格同时要求“活动开始前 0.8 s 保持上一镜头”和“活动结束后保留局部视角 500 ms”；年度时间轴活动间零等待，实现为**新活动开始后 0.8 s 内保持上一镜头**（覆盖上一活动结束后 0.5 s 保留），再以 650 ms 过渡到新局部视角；650 ms 取下限使 0.8+0.65=1.45 s 小于最小活动预算 1.5 s，短活动也能在结束前到达自己的局部视角，避免连续跳动。初始 cursor=0 为总览；最后 12% `smoothstep` 回总览，最后 2% 持续总览。

---

## 9. 保留的历史实现说明（FIT / SQLite / 缓存 / 只读 / 隐私）

以下能力沿用 V1.1 冻结实现，仅入口与展示随规格调整：

- **批量扫描与增量缓存**：递归扫描 `*.fit`（大小写后缀兼容），SHA-256 去重；`(sha256, parserVersion="fitparse-1.2.0", ruleVersion="1")` 命中缓存零重解析（136 文件二次扫描约 0.14–0.15 s）。活动 ID 为 `sha256[:32]`。同 SHA-256 仅保留 1 条记录，重复物理文件写 `DUPLICATE_SOURCE_FILE`。
- **解析与字段保留**：读取 `file_id/activity/session/lap/record` 与 developer fields；保留原始枚举 `rawValue` 与单位；非标准字段进入 `unknownFieldCatalog` 并写 `EXTENSION_FIELDS_PRESENT`。
- **分类**：6 枚举 `OUTDOOR_TRACK / OUTDOOR_NO_TRACK / INDOOR / NON_CYCLING / REVIEW_REQUIRED / PARSE_ERROR`；室内子类 `{indoor_cycling, virtual_activity, spin, indoor_training}` 优先排除（含 GPS 仍为 `INDOOR`）；人工覆盖持久化到 `data/classification_overrides.json`，设为 `OUTDOOR_TRACK` 时按需重解析生成缓存。
- **null 语义**：`speedMps = enhanced_speed ?? speed`、`altitudeM = enhanced_altitude ?? altitude`；心率/踏频/功率/温度/距离逐点保留，缺失为 `null`，不用 0 表示缺失（真实 0 保留为 0）。整场缺字段隐藏卡片，单点缺失显示「—」。
- **时间与坐标**：FIT epoch → Unix UTC 毫秒；本地日期用 `Asia/Shanghai`；半圆转换 `position_lat * (180/2**31)`；非法坐标丢弃并写 `INVALID_COORDINATE`。文件名日期不参与排序/统计。
- **清洗与分段**：按 `timestampUtcMs` 稳定排序；同时间同坐标合并保留最后非空指标；相邻时间差 `>30 s` 新建段；相邻速度 `>180 km/h` 标记 `GPS_JUMP` 并新建段；不跨段插值/连线/吸附/积分；保留 lap 元数据。
- **轨迹缓存**：`data/tracks/{activityId}.json.gz`（`formatVersion=1`、WGS84、`segments[].points[]` 对象点）；写临时文件 → gzip 回读与 Schema 自检 → `os.replace` 原子替换；启动清理 `*.tmp`。
- **统计口径（后端旧接口）**：`/api/v1/stats` 仍返回精确 8 字段（scope/距离/爬升/次数/活跃天/移动时间/partialActivityId/summarySource）；年度/月份优先 session 汇总，缺失或越界用轨迹重算并标记 `session/recomputed/mixed`；旧游标累计口径保留（当前点取 segment 内最后到达点、部分里程/爬升/移动时间规则）。
- **只读与安全**：默认绑定 `127.0.0.1`；源 FIT 目录只读并在扫描前后比对 `(size, mtime_ns)` 输出 `sourceIntegrity.verifiedReadOnly`；API 的 `outputFile` 为 `/api/v1/exports/<文件名>` 相对地址，不返回本地绝对路径；`/exports/{filename}` 拒绝 `..`、斜杠、绝对路径与 `.tmp_*`；损坏 FIT 进入 `PARSE_ERROR` 与 `parse_diagnostics`，不中断批处理。`../downloads` 全程只读（e2e 前后指纹一致）。
- **数据基线（当前真实数据，只读复算）**：136 FIT / 136 活动；`OUTDOOR_TRACK=52`、`INDOOR=84`（其中 2 个室内文件含 GPS 点，按子类排除）；2026 室外：1,237,707.81 m、3,082.0 m 爬升、198,384.0 s 移动、19 个活跃日；有效点 66,750、分段 495（其中 5 段单点，可绘制段 490）；有活动月份 `2026-03,04,05,06,07,08,10`；首次全量解析约 61.5 s/峰值约 136.5 MB。

---

## 10. 相对 V1.1 初版的变更与已删除旧行为

| 旧行为（V1.1 初版） | 现状（规格 §3.1–3.5） |
|---|---|
| 全年默认回放 **68:30:53**（活动内真实经过时间、活动间 1 s） | 年度总览自适应时长：全年 **103,585 ms**（03 月单次 4,855 ms；单次 1.515–6.000 s） |
| 倍速 1/4/16/64/256，`mode` 下拉（compressed/calendar/per_activity） | 倍速 `0.5/1/2/4`，界面无 `mode-select`；默认且唯一 `annual_v1`；旧 API/旧 `mode` 仅兼容保留 |
| 当前活动一开始显示整条灰色虚线、当前点/方向箭头/断点与跳点标记、质量点开关 | 四层路线语义：历史青色、当前活动完整上下文弱青色、当前已绘黄色前缀、小型黄色进度点；断段不连线；无方向/质量/虚线/图例/质量开关 |
| 默认 OSM 栅格底图 + 常驻工具条/底图就绪条/五行图例 | 深蓝真实矢量底图（OpenFreeMap 真实源重建暗色白名单 + 城市/河湖/道路真实标签 + 最多 6 个附近标签）；地图内仅署名；底图提示仅失败时显示 |
| 白底低对比、固定总览相机、仅两条轨迹线 | 深蓝 `#071923` 底图 + 城市/水体/道路层次；共享 `cameraPlanner` 初始总览→活动局部→切换→结尾总览；历史/上下文/进度/进度点四层 |
| 月份变化只钳制旧游标，点「全年」直接清空月份 | 切月/年统一暂停、游标归零、清活动定位、重拟合；清除最后月份=全年；空月保留上一相机且不沿用旧轨迹 |
| 空格绕过按钮末尾重播、交互控件可能被截获；拖动时时钟继续；后台恢复吃时间 | 统一 `toggle`；忽略长按/修饰键/交互控件；拖动暂停+释放恢复+取消保持；`visibilitychange` 暂停且不消费后台时间 |
| 轨迹加载失败被吞、地图失败用固定南京探针 | 失败轨迹不进入时间轴/统计并按范围显示不完整/禁用/重试；底图就绪按真实视口瓦片与源事件判定，不再探测固定瓦片 |
| 旧导出 `durationSeconds` 仅 30/60/90、`mode` 驱动、逐帧固定相机、单卡叠加、重裁 | 自适应/90/自定义（正整数）；`durationMode/playbackProfile/year`；共享 annual 时间轴 + `cameraForCursor` 逐帧 jumpTo；按变化源/相机等待；双卡暗色叠加 + `overlayLayout` 首帧锁定；`max(420,T/1000×5+180)` 超时；取消/失败/重试、阶段、取消中性、折叠与清理；manifest 全量记录 |
| 当前活动统计用整段真实时间比例、爬升只累加当前段、当前估算不注明 | 预计算单调前缀（段内距离/≥3 m 爬升/段内移动判据）；按前缀比例折算并注明估算/暂缺；完成活动用汇总；范围合计与全年合计不重复展示 |
| 前端 `timeline.ts` 仍有旧模式编译（保留兼容） | 保留 `timeline.ts` 与后端旧时间轴/统计 API 兼容测试；交互/导出全部改用 `annualPlayback`/`renderState` |

---

## 11. 必要实现决策（沿用并更新）

1. **冻结依赖不变**：`requirements.txt` 与 `package.json` 保持 V1.1 冻结内容（`websockets` 来自 `uvicorn[standard]`；`orjson` 用于响应）。React 19 无 `@types/react`，仓库内 `frontend/src/react-shim.d.ts` 提供本地类型声明，保证 `npm ci` 后 `tsc --noEmit && vite build` 通过。
2. **SQLite 固定 4 表之外的运行态**：人工覆盖、`job_runtime.json`（取消标志、manifest、阶段进度、autoStart）、`scan_jobs.json`、`runtime_config.json` 存在 `data/` 下的原子写入 JSON；不新增/修改固定表与字段。服务启动仅 `create_app()` 时执行一次中断任务恢复（`queued/running` → `failed`+`JOB_INTERRUPTED_RESTART`）。
3. **PNG/WebM 校验不引入 Pillow/FFprobe**：标准库校验 PNG 签名/IHDR CRC/IEND/宽高、WebM EBML；写 `.tmp_*` 后 `os.replace`。MediaRecorder WebM 实际时长由浏览器 `<video>` 探测（e2e）；manifest 记录 `encodedDurationMs:null/encodedDurationProbed:false`，不伪造探测值。
4. **无头导出**：`ExportService` 通过 `websockets` + CDP 启动本机 Chrome/Edge（硬件 WebGL 优先、保留 SwiftShader 回退），打开 `/?exportJob=<jobId>` 执行 `runExportJobInBrowser`；工作台「在当前窗口渲染并上传」复用同一函数。取消/超时/失败在唯一 `finally` 释放 stream tracks、recorder、定时器、监听器、浏览器进程与 profile；phase 上报与终态保护避免迟到回调复活 failed/cancelled。
5. **调试/验收钩子（只读，不参与业务）**：`window.__trailbloomDebug.getRenderState()/getState()`；地图 `window.__trailbloomMap`、`__trailbloomMapInfo`、`__trailbloomMapStats`（历史/上下文/进度/点源计数、`landmarkCount/landmarkCandidates/landmarkNames` 等）、`window.__trailbloomCamera`（follow/followReason/phase/target/updates/current map camera）；导出页 `window.__exportJobStatus`/`__exportDebug`（`stage/errorStage/landmarks/overlayLayout/...`）。`__trailbloomMapStats` 在 `style.load` 后即发布（初始 cursor=0 可读），后续随 RenderState 更新。
6. **模块导入无副作用**：`backend/app/main.py` 以模块级 `__getattr__` 惰性提供 `app`，避免导入即实例化服务/误判中断任务。
7. **测试临时目录**：`tests/conftest.py` 会话级临时根目录，避免 pytest 清理历史临时目录触发沙箱批量删除保护。
8. **文件范围**：`scripts/e2e_browser_verify.py` 会克隆 `data/`（SQLite backup + tracks）到系统临时目录用于隔离服务；不修改 `data/index.sqlite`、`data/tracks` 缓存与 `../downloads`；只在 `data/logs` 与 `data/exports` 写验收产物/日志。
9. **共享镜头与短活动**：`cameraPlanner` 的局部过渡固定 650 ms（而非工作台允许的 650–1000 ms 任意值），以便与 0.8 s 保持一起落在 1.5 s 最小活动预算内；结束回总览用 12% 时间、末 2% 固定总览。工作台重规划门限与视频逐帧 jumpTo 共用同一 `cameraForCursor`，但工作台额外按 250 ms 节流、>180 m/>20% 短边/>800 ms 门限减少动画；视频为了保证每帧目标一致不做门限抽帧。
10. **标签上限的实现**：使用真实 vector source-layer + 已加载瓦片的 `querySourceFeatures` 选名后 `setFilter` 真实 symbol 图层（而不是自造假 GeoJSON 标签），保留真实字段、glyph 与 MapLibre collision；导出首帧等待 260 ms 让符号布局稳定，之后节流刷新；这是对“最多突出 6 个靠近路线的地点”与“真实矢量标签”的折中实现。
11. **暗色栅格的显式回退**：`MAP_SOURCE_TYPE=raster` 时后端与前端使用同一组 `#071923` 底色与压暗 paint（`raster-opacity:0.62/saturation:-0.75/contrast:0.05/brightness:0..0.6`）；默认仍为矢量暗色 + 真实标签，栅格不显示矢量标签。
12. **用户取消与失败统计**：`cancelled` 为正常终态，UI 中性灰与「已取消，未生成产物」文案，不进入失败统计；`failed` 才显示错误。任务列表默认只展示最近 5 条进行中/已完成，failed/cancelled 放入折叠详情，清理按钮调用 `POST /jobs/clear`（默认不删 completed 产物）。
13. **末帧地图同步**：GeoJSON 源清空（末活动上下文/黄色前缀/进度点）的 worker 应用可能晚于第一次 `render`，导致末帧叠加层已是结束态而地图仍残留黄色路线/点。导出最后一帧在首次同步后等待 150 ms 并执行一次 `forceRender` 同步/复制，E2E 以 `finalFrameDebug`（地图源特征数、当前活动、各版本）与真末帧 `ended` 检查双重确认；代价是实际录制时长约 +0.16 s，仍远小于各时长容差。

---

## 12. 本轮优化：地域标注、镜头预加载同步与弱网缓冲（最新）

本节对应《地域标注与镜头预加载同步优化规格.md》，实现与下列内容覆盖第 10–11 节中与其冲突的旧描述（标签最多 6、新活动先停 800 ms、`easeTo` 二次平滑、末帧固定 sleep、末尾实时卡片、大块来源胶囊等）。

### 12.1 关键行为与默认参数

- **地域标注**：`features/map/landmarkLayers.ts` + `mapStyle.ts`。名称回退按 `name:zh-Hans → name:zh → name` 逐个跳过空串/空白；分级为城市（`state/province/county/city`）、本地地域（`suburb/quarter/neighbourhood/town/village/hamlet/locality/island/islet`，minzoom 9.5）、水系（`water_name` 点/线）、自然地标（可选 `park` / `mountain_peak` 图层）与普通道路（最多 1 个）。去重顺序：source feature ID → 同名同类（城市 `南京`/`南京市` 同一预算、原始名称不改写）→ 近邻锚点（~90 m）。预算：总览最多 8（1 城市、2–4 本地、1 水系，余量按真实可用候选），局部镜头最多 6（1–2 本地、1 水系，再补城市/自然地标，道路最多 1）。局部 window 选择只使用当前视口内候选（外扩 0%）；线状水系以离路线最近的线段位置为锚点（非坐标中点）。过滤器按稳定签名去重写入，`setFilter` 仅在名单签名变化时调用；候选为空时恢复基础分类过滤器（不再永远保留旧区域 allow-list）。应用后用 `queryRenderedFeatures` 验收实际可见名称；候选存在但碰撞后无可见参照时依次执行「隐藏道路标签」和「地盘有限 variable-anchor」重试（最多 2 轮），仍不可见则 `labels='failed'`（不伪装为 `empty_verified`）；`glyphFailure` 独立记录并只重试一次。低缩放无本地要素时通过局部镜头预热/重新查询补全，不伪造地名。
- **镜头规划**：`features/map/cameraPlanner.ts`（`CAMERA_PLANNER_VERSION = 'annual-follow-v2'`）。局部窗口只围绕当前点取同段后方 ≤400 m、前方 ≤min(1200 m, 全活动有效里程×15%)，上一段不进入 local bounds；保留 600×400 m 最小范围、96 px 基础内边距、局部 maxZoom 15，minZoom 10 为偏好值（必要时允许更远视角并在 `diagnostics.relaxedMinZoomActivities` 记录）。按 250 ms 基准游标采样关键帧，满足「当前点离开可视安全区内侧 60%」或「目标 zoom 差 ≥0.4」且距上一关键帧 ≥800 ms 才新增关键帧（活动 `leadEnd`、断段边界和结尾例外）。每活动前导 `tau = min(250 ms, 预算×15%)`：前导内展示游标停在活动开始边界，B 的轨迹与实时数据在 `leadEnd` 验证后提交；展示游标到内容游标映射 `mapPresentationCursor` 为单一权威。Mercator 中心 + zoom 只做一次 smoothstep 插值，网页/视频各自 `jumpTo(evaluateCamera)`，不再叠加 `easeTo`。结尾 12% 从固定 `0.88D` 相机单次插值到总览。导出传入卡片安全区 `safeInsets`（标题+卡片最大尺寸），首帧与中间位姿不遮挡路线。
- **场景准备与就绪屏障**：`features/map/sceneReadiness.ts`（`prepareSceneReadiness` / `createViewportBasemapWatcher`）仅用 MapLibre 4.7.1 公共 API：相机应用 → 底图 `isSourceLoaded` / `areTilesLoaded` + error 监听 + 至少一次 render（热缓存直接通过，不要求新网络瓦片事件）→ glyph 错误独立识别并重试一次 → 等 `idle`/render 完成符号布局 → 查询真实可见标签。`features/map/sceneCoordinator.ts`（`planScenes` / `SceneCoordinator`）管理请求代次、AbortController、最多一个离屏预热实例（`display:none` 禁用，保持尺寸，使用下一镜头实际相机与缩放预热底图/标签，只作缓存优化）、`waitSceneCount / warmHitCount / mainSceneRecheckCount / staleRequestIgnoredCount / filterApplyCount / visibleLabelNames / bufferWallMs` 计数。`MapView.tsx`：`ScenePlan` 统一提交镜头/轨迹/数据；新活动/断段/大幅 zoom/拖动释放/范围切换/标签重试才走完整屏障；准备期间固定旧源/旧数据并以最后完整帧画布兜底，有效游标冻结；用户暂停清除自动恢复意图；seek/换范围/缩放取消旧请求，迟到回调不覆盖新状态。暂停/拖动/换范围/放大窗口均会重建请求代次。
- **缺值与结束状态**：`features/statistics/metricPresentation.ts` 统一网页与 Canvas 展示项；只输出 `Number.isFinite` 的真实数值（0、0 rpm、0 W、0 m、0 °C 保留），缺失项连同标签、单位整项不绘制；标题仅「当前骑行」「累计总计」「全年总计」「所选范围总计」；移除「—」「数据暂缺」「估算」「含估算」及整场缺指标说明（内部 `pendingMetrics/estimated/provenance` 继续保留）。真正 `completed`/`cursorMs=D` 及 PNG 总图终态不绘制左侧实时卡片（网页 `stats-current` 同样隐藏，不留下空框或过程文案）；seek 回中间或重播恢复实时卡片；累计卡片位置保持稳定。
- **来源署名**：`features/map/attributionPolicy.ts` 生成单行小字 `© OpenMapTiles · © OpenStreetMap contributors`（网页提供链接），删除大块「底图来源：」胶囊/背景与可选 OpenFreeMap 品牌前缀；1920×1080 为 14 px、1280×720 为 11 px，位于底边安全区，PNG/WebM 一致。源配置与 manifest 继续保留完整原始署名（`built.attribution`），manifest 另记 `attributionDisplay`。
- **导出同步与视频稳定**：`exportMapSync.ts` 增加 `fullScene` 屏障（相机/底图/glyph/可见标签成功后，才提交新轨迹源）、可选相机变化后底图视口 watcher（一次瞬时错误重试、glyph 失败单独报错）、`waitForTrueFinalFrame` 用 `queryRenderedFeatures` 校验末帧仅有历史轨迹（移除固定 sleep 150 ms）。`exporter.ts` 录制前在同一导出地图串行预热代表位姿（overview + 每场景 leadEnd/mid/end/最多 8 个关键帧），记录 `prewarmWallMs/prewarmPoseCount`；`MediaRecorder` 在 `map_ready` 后启动，完整屏障/慢帧在安全边界 `pause()`/`resume()` 并记录 `mediaPauseCount/bufferWallMs`；按实际媒体有效时间（排除暂停）安排后续帧，不追赶原始墙钟；manifest 区分 `baselineDurationMs / targetDurationMs / prewarmWallMs / bufferWallMs / activeRecordingMs / encodedDurationMs`（浏览器对产物 blob 实测探测，无法探测为 null）；取消/重试/编码失败/上传失败沿用统一 `finally` 释放 stream、recorder、地图、poller、AbortController 与 profile。末帧通过公共渲染特征验收并记录 `finalRenderedCheck`。叠加布局由整段镜头计划多关键帧/50% 位姿评分后锁定（`chooseOverlayLayoutAcrossSamples`）。
- **弱网/播放时钟**：`playbackClock.ts` 分离播放意图与有效前进；`store.ts` 新增 `buffering/bufferReason/bufferSeq/holdCursor`，缓冲期间不累加 delta，恢复首帧重建基线（不补播等待墙钟）；准备超过 300 ms 时播放条旁显示「正在准备地图」（不写入视频画布）。`window.__trailbloomClockStats` 记录 `activeMs/bufferedMs` 供验收。

### 12.2 验证入口与产物

```powershell
npm test
npm run build
.\.venv\Scripts\python.exe -m pytest tests -q
# 真实浏览器：南京地域/缺值/结束状态/短长路线/断段/4×/拖动/换月 + 3 秒瓦片&字形延迟弱网
.\.venv\Scripts\python.exe scripts\verify_scene_sync.py --main-url http://127.0.0.1:8765
# 实际导出：自适应 / 90 秒 / 45 秒 / PNG + 真实时长与真末帧探测
.\.venv\Scripts\python.exe scripts\verify_exports_final.py --adaptive-job <jobId>
```

- 报告：`data/logs/scene_sync_report.json`、`data/logs/weak_network_record.json`、`data/logs/final_export_manifest_v2.json`、`data/logs/export_adaptive_manifest.json`。
- 截图：`data/logs/final_scene_overview.png`、`final_scene_nanjing_local.png`、`final_scene_long_route_local.png`、`final_scene_terminal.png`、`final_scene_weak_buffering.png`、`final_v2_*_mid.png`、`final_v2_*_true_end.png`。
- 旧 `scripts/e2e_browser_verify.py` 已同步更新标签上限 8/6、紧凑署名、隐藏缺值/末帧卡片、无私有地图字段、v2 profile 版本、速度倍率与年播放计时按 active/buffered 分离等断言；`final_acceptance_evidence.py` 仍可读取 v2 manifest。
- 已知环境限制：本机无 FFmpeg，MP4 仍按原合同禁用（409 `FFMPEG_NOT_AVAILABLE`）；视频编码使用 Chrome MediaRecorder WebM 分支，真实时长由浏览器 `<video>`/blob 探测记录，不用目标时长填充。
