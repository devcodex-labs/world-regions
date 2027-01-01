# API

createRegions 同步创建实例。实例上的 9 个查询与 4 个管理方法均返回 Promise。普通操作默认共用 10 秒预算，包括排队、重试和 SQLite 之外的网络等待。可传 `timeoutMs` 和 `signal`。预热默认预算 60 秒。四个管理方法的调用权由宿主管理。

| 调用 | 参数与结果 |
|---|---|
| `createRegions(config?)` | 返回实例。database 默认从创建时的 cwd 解析，language 默认 en，offline 和 requireExisting 默认 false。refreshInterval 以正整数天计或指定 false。userAgent 可用部署方服务联系信息覆盖。 |
| `listCountries(options?)` | 返回已核实的国家和地区入口，附未决代码和碰撞摘要。首次读取可使用随包快照，fetchedAt 显示原采集时间。 |
| `listChildren(parentId, options?)` | 返回已核实的直属下级。导航节点可以显示且不可提交。 |
| `listOptions(options)` | 必须给出 role 和 countryCode 或 withinId。按已核实路径选择范围内各层的匹配角色。includeSelf 允许与角色相符的范围根节点本身进入选项。可传 query。refresh: true 为从首屏起的手动更新。 |
| `search(query, options?)` | 接受 countryCode、withinId、role、includeSelf。searchLanguage 控制匹配，language 控制界面展示。在线未知范围向上游请求候选。 |
| `getById(id, options?)` | 接受 includePath 和 format。形式为 region 或 option，两者均有 id、value、label。重定向结果带 requestedId。 |
| `getByIds(ids, options?)` | 选项与单条相同。最多 200 项，保序和保重复。每项独立区分 not_found 与 unavailable。 |
| `getPath(id, options?)` | pathStatus 分为 complete、partial、ambiguous、unavailable。仅唯一完整路径放入 path，多路径读取 paths。 |
| `resolveCode(options)` | 支持 ISO_3166_1_ALPHA2、ISO_3166_2，可提供 countryCode、withinId、type。返回 matched、ambiguous、historical、not_found、unverified 或 unsupported_scheme。数字部分以字符串保存。 |
| `validateSelection(selection, constraints)` | 单项或最多 200 项。可传 ID 字符串或带 dataVersion 的对象。服务端给出 countryCode、withinId、role、includeSelf 和按根到叶顺序的 ancestorIds。requireFresh 可拒绝已过期证据。 |
| `refresh(id, options?)` | 手动重查实体，返回时间及变化。 |
| `refreshChildren(parentId?, options?)` | 手动重查直属列表及成员。省略父 ID 时只重查国家入口。 |
| `preload({ countries, depth, ...options })` | 预热国家入口及指定国家，由根开始按实际关系边数计算 depth。返回成功项和失败项。 |
| `close()` | 拒绝新操作、取消待收取工作并等待连接安全关闭。可重复调用。 |

## 列表、版本与语言

列表结果含 `items`、`nextCursor` 和 `meta`。直属、跨层和搜索默认 20 条，最多 100 条。全国跨层默认按稳定 ID 分页，其他列表按归一化显示名称及 ID 排序。无法保证名称排序的远程选项返回 `SCOPE_TOO_BROAD` 和空游标，可缩小到行政上级或使用 `sort: 'id'`。本地结果超过 5,000 项时，已排序的有界结果仍可分页，并提示范围过宽。游标与查询条件和结果版本绑定。手动更新只在首屏传 `refresh: true`，续页省略该标志。

带行政上级的联网枚举检查锚定在上级的有界路径，避免无界遍历。当前最多枚举五级，探测到更深分支时返回 `SCOPE_TOO_BROAD`。可缩小上级范围，或按名称搜索并用完整路径核实已知候选。

`meta.coverage` 为 fetched、partial、unknown 或 not_applicable。fetched 说明已取得所定义范围，真实世界的行政清单可能存在源数据缺口。遇到 `MORE_PAGES` 继续翻页。已取得的候选因类型或路径缺证无法纳入时返回 `INSUFFICIENT_DATA`。明确不符合角色或范围的项可正常排除。完整范围中筛选无结果时为 `NO_MATCH`。未取得确定结果时省略总数。国家范围以唯一完整行政路径的 ISO 入口为准。

`selectable` 和 `hasChildren` 独立。hasChildren 可为 true、false 或 null，null 时可继续尝试加载。name 保留原始地名，label 可包含上级、编码或 ID。返回 requestedLanguage、resolvedLanguage 和 fallback，已有标签缺少目标语言时按兼容标签、英文、可识别当地标签和其他已存名称回退。已知 QID 可作为最终显示占位。

`dataVersion` 绑定地区身份、有效状态、角色和有关行政归属，与展示语言、抓取时间和本地序号独立。成功校验返回规范 ID、ancestorIds、dataVersion 和 stale。发现已知关系变化时返回 invalid 和 VERSION_CHANGED，缺证返回 unverified。涉及不完整路径的详情版本以 partial. 开头，待核实路径后请从完整选项重新确认。需要最新证据的业务可先手动核查，再按自己的要求决定是否保存。

## 错误与降级

| code | 行为 |
|---|---|
| INVALID_ARGUMENT、BATCH_LIMIT | 修正参数。 |
| CURSOR_INVALID | 从第一页重查。 |
| ABORTED、CLOSED | 本次等待取消或实例关闭。 |
| OFFLINE_MISS | 本地缺资料或操作需要访问网络。 |
| UPSTREAM_TIMEOUT、UPSTREAM_UNAVAILABLE、RATE_LIMITED | 捕获异常并在可重试时退避。可能提供 retryAfterMs。 |
| UPSTREAM_INVALID | 上游结果格式或完整性异常，保留此前可用范围。 |
| STORAGE_ERROR、STORAGE_BUSY、STORAGE_INCOMPATIBLE | 按 code 诊断路径、锁等待和版本。BUSY 可重试。 |

列表按需取得原始标签和校验字段，别名可在搜索时补取。离线搜索缺少已存别名或上游暂时不可用时，会按已验证范围返回相应覆盖状态。查无实体在业务结果中用 not_found，批量中暂不可读取用 unavailable。编码来源缺口和选择缺证由相应业务状态表示。

```js
const { items, nextCursor, meta } = await regions.listOptions({
  countryCode: 'CN', role: 'city', language: 'zh-CN'
})
const results = await regions.getByIds(items.map(item => item.id), {
  language: 'en', includePath: true, format: 'option'
})
```
