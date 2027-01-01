# 持久化、离线与升级

实例在首次访问时打开应用提供的 SQLite 文件。生产先使用绝对路径并核对只读属性 databasePath。初始化成功后设置 requireExisting: true，路径拼错、空文件和未挂载时会报错。应用退出时关闭实例。进程不调度周期任务。默认满 180 天的范围再次访问触发后台刷新，前台先收到带 stale 的已有结果。

本轮安装与运行验证在 Ubuntu 上完成。应用可使用 /var/lib/world-regions/world-regions.sqlite 等固定路径，并为运行账户保留数据库目录和 SQLite WAL 辅助文件的访问权限。升级后继续使用同一路径。

宿主在启动时读取配置，复用实例并管理退出。以下片段使用宿主现有的 HTTP 服务 server。服务停止接收新连接时也应关闭查询实例。

```js
import { createRegions } from '@devcodex/world-regions'

const regions = createRegions({
  database: process.env.REGIONS_DB,
  requireExisting: process.env.REGIONS_REQUIRE_EXISTING === '1'
})
process.once('SIGTERM', () => {
  server.close()
  regions.close().catch(error => { console.error(error); process.exitCode = 1 })
})
```

## 离线与运维权限

用 `preload({ countries: ['CN'], depth: 1 })` 在联网窗口预热并检查失败项。清点应用需要的实际层级，超出范围时按需再加载。设置 offline: true 后复用同一文件。新库可从随包快照按 ID 或编码读取国家，国家名称搜索可初始化快照索引。其他未存范围返回 OFFLINE_MISS。离线模式禁止出网和手动更新。国家快照沿用原始采集时间，重新安装不刷新资料年龄。已有资料达到 180 天后仍可在元数据中看到年龄。

普通查询默认共用 10 秒预算，包括排队、投影、回退和退避。较长的显式 `timeoutMs` 可让 WDQS 按剩余时间分配单次请求，仍受总预算限制。每个远程请求最多重试一次，并遵循上游的 Retry-After。监测时分别记录联网冷查、热查和重开，区分 UPSTREAM_TIMEOUT、RATE_LIMITED、UPSTREAM_UNAVAILABLE 和 OFFLINE_MISS。

游标绑定范围代次，搜索续页还可能依赖实例内状态。待重核的离线结果可按同一稳定缓存继续分页，重核后使用新的游标。多实例尽量路由回原实例，收到 CURSOR_INVALID 后从首页重试。

刷新参数、网络操作日志和数据库路径保留在服务端。前端需要的字段可通过业务接口显式投影。避免向 Wikidata 查询参数传入客户个人信息。

## 更新、备份和回退

更换 npm 模块时继续使用原绝对路径。SQLite application_id、schema 版本和规则版本分别核验。格式升级时协调进程停用旧版写入。迁移者先生成一致性备份，验证 SQLite 结构及样本计数，再提交迁移事务。若迁移失败，回滚原库并保留已生成备份。旧版打开更新格式报 STORAGE_INCOMPATIBLE。

备份使用 SQLite 一致性备份、`VACUUM INTO` 或等效工具。WAL 活跃时保留目录和全部辅助文件的一致视图。在停止写入后完成恢复，优先恢复到隔离目录并确认应用能读回关键样本，再切换应用配置。恢复前核对备份日期与之后写入的增量。固定卷配置和备份留存由应用运维负责。

回退到仅能识别较旧规则的模块时，先停止进程，再使用该模块可识别的备份。向前升级会在原 SQLite 库上重算规则。

从 1.0.1 升级会在事务中重算原始字段，并将旧选项缓存和受新分类影响的直属缓存标为待核。离线保留原资料，联网首次查询受影响范围时按新规则重新取得候选，即使 refreshInterval 为 false。常规过期数据仍遵循应用的自动刷新设置。SQLite 使用 Node.js 的同步 API，应用应按实际工作负载检查事件循环延迟。 [SQLite WAL](https://sqlite.org/wal.html) · [SQLite 备份](https://sqlite.org/backup.html)
