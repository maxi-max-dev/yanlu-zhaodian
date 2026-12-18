# 沿路找店

评委打开一个静态页，用口述把一段路收窄到真实高德里的 1–3 个候选：对得上的标店，对不上的只留巷段，写「沿这段找，店的位置还没确认」，不编店名。没填高德 Key 时用手头的回放数据走同一套逻辑，页头标明「回放，未连高德」。

**在线体验：https://maxi-max-dev.github.io/yanlu-zhaodian/** （点「播放口述示例」：人民广场往西七百米、巷口药店、左拐、卖馄饨）

## 运行

在线：把 `dist/` 整份放到静态站点。本地：

```bash
node tools/build.mjs
python3 -m http.server -d dist 8765
```

浏览器打开 `http://127.0.0.1:8765/` 。回放模式没有底图瓦片，用画布画扇形、环带和巷段。点「播放口述示例」会逐句缩小。

## 配置

复制 `config.example.js` 为 `config.js`（构建时 `dist/config.js` 已是这份空配置）：

```js
window.AMAP_CONFIG = { key: '', securityJsCode: '' }
```

`key` 和 `securityJsCode` 都填了才加载高德 JS API 2.0。只填一个、或都空着，仍是回放。不要把 Key 写进别的文件、提交或日志。

## 高德能力

| 能力 | 用在哪 |
| --- | --- |
| `AMapLoader.load`（`key`、`securityJsCode`、版本 2.0） | 在线模式才加载脚本 |
| `AMap.PlaceSearch.search` | 起点地名；同名则停下来点选 |
| `AMap.PlaceSearch.searchNearBy` | 巷口地标，以及巷段中点附近的品类 |
| `AMap.Walking.search` | 起点到巷口的步行距离和首尾方位 |
| `AMap.Polygon` / `Polyline` / `Marker` | 扇形、环带、巷段、起点和候选 |

每次页面会话最多 60 次调用，每一轮找店最多 12 次，相邻至少间隔 300 毫秒，失败不重试。页角显示「本次已调用高德 N 次」。

## 隐私和边界

不读定位，不把口述存下来，不上传录音。话筒只用浏览器的 `webkitSpeechRecognition`（`zh-CN`，点了才请求）；没有就用系统听写。浏览器语音识别可能由浏览器厂商在线处理。`fixtures/replay.json` 是手写的假响应，不是高德拉下来的数据。
