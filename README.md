# world-regions

[English](README.en.md)

面向 Node.js 后端的行政区划查询库。国家和地区入口使用随包提供的 Wikidata 快照，其他范围按需查询。应用通过本地 SQLite 保留已获得的数据和原始标签。

## 安装

使用 Node.js 24.15.0 或更高的 24.x 版本。在应用目录从公共 npm 源安装固定版本。

```sh
npm install @devcodex/world-regions@1.0.5
```

也可以在源码目录打出本地包。

```sh
git clone https://github.com/devcodex-labs/world-regions.git
cd world-regions
npm pack --ignore-scripts
```

然后在应用目录从本地归档安装。将示例路径替换成归档的实际位置。

```sh
npm install --ignore-scripts /path/to/devcodex-world-regions-1.0.5.tgz
```

包没有运行时 npm 依赖，也没有安装生命周期脚本。安装和创建实例都不会下载数据。有效的国家快照可以在新库中零外调读取，首次查询其他未存范围需要联网。

## 快速开始

将以下内容保存为 `regions.mjs`，再运行 `node regions.mjs`。示例先从国家入口取得真实 ID，然后选择一个可提交的省级节点。校验由服务端给出业务范围，成功后可保存返回的规范 ID。

```js
import { createRegions } from '@devcodex/world-regions'

const regions = createRegions()
try {
  const { items: countries } = await regions.listCountries({ language: 'zh-CN' })
  const country = countries.find(item => item.countryCode === 'CN')
  if (!country) throw new Error('CN is absent from the returned country scope')

  const { items: provinces } = await regions.listChildren(country.id, { language: 'zh-CN', limit: 100 })
  const province = provinces.find(item => item.selectable && item.roles.includes('province'))
  if (!province) throw new Error('The returned page has no province options')

  const selection = await regions.validateSelection(
    { id: province.id, dataVersion: province.dataVersion },
    { withinId: country.id, countryCode: country.countryCode, role: 'province' }
  )
  if (selection.status !== 'valid') throw new Error(selection.reason)
  console.log(await regions.getById(selection.id, { language: 'en', includePath: true }))
} finally {
  await regions.close()
}
```

也可以在应用目录运行包内示例。先将 TypeScript 示例复制到应用目录，再用 Node.js 的类型擦除运行，也可以用项目的 TypeScript 编译器按 NodeNext 方式检查声明。浏览器示例通过本地宿主服务访问库，服务只绑定 `127.0.0.1:3000`。

```sh
node ./node_modules/@devcodex/world-regions/examples/quick-start.mjs
node ./node_modules/@devcodex/world-regions/examples/commonjs.cjs
cp ./node_modules/@devcodex/world-regions/examples/typescript.mts ./regions-example.mts
node ./regions-example.mts
node ./node_modules/@devcodex/world-regions/examples/server.mjs
```

## 接口

| 场景 | 方法 |
|---|---|
| 国家和地区、逐级展开 | `listCountries`、`listChildren` |
| 按范围和角色选项、按名称搜索 | `listOptions`、`search` |
| 详情、批量回填、行政路径 | `getById`、`getByIds`、`getPath` |
| 编码反查、提交校验 | `resolveCode`、`validateSelection` |
| 手动更新、预热、关闭 | `refresh`、`refreshChildren`、`preload`、`close` |

9 个查询方法和 4 个管理方法返回 Promise。列表按 `nextCursor` 续页并检查 `meta.coverage`。即使没有下一页，`partial` 和 `unknown` 仍表示缺证；`fetched` 表示指定范围已取完。界面展示用 `language`，查询输入可另设 `searchLanguage`。原始标签缺失时可回退，`requestedLanguage`、`resolvedLanguage` 和 `fallback` 记录实际选择。

批量详情按输入顺序返回每项状态。提交校验区分 `valid`、`invalid` 和 `unverified`，历史订单可保存自己的已选名称和路径快照。运行故障可通过异常的 `code`、`retryable` 和可选的 `retryAfterMs` 处理，离线范围缺失会返回 `OFFLINE_MISS`。

## SQLite 和刷新

默认路径是应用工作目录下的 `./data/world-regions.sqlite`，在首次读取时按需创建。生产配置可使用固定的可写绝对路径，读取 `regions.databasePath` 核对。升级时复用该路径，已建库可使用 `requireExisting: true` 防止路径错误时创建新库。常驻服务应复用一个实例，退出时等待 `regions.close()`。

默认在资料满 180 天后再次访问时尝试后台刷新。设置 `refreshInterval: false` 关闭自动刷新，仍可执行在线冷查询和手动更新。显式 `refresh(id)` 更新实体，`refreshChildren(parentId)` 更新直属列表，省略父 ID 则更新国家入口。设置 `offline: true` 后可使用国家快照和已存范围，所有网络查询和手动更新均被禁用。通过代理访问 Wikidata 时，可用 Node.js 的 `--use-env-proxy` 加载宿主代理配置。

## 文档和数据

`listChildren` 查看直属层级。查询省内各层的城市时，使用 `listOptions({ withinId, role: 'city', sort: 'id' })` 并按游标续页。使用同一范围进行搜索和提交校验。香港等独立 ISO 入口按核实的行政路径归属。自治州、盟和地区可以用于导航。具有主权国家和城市国家类型证据的同一实体可兼有 `country` 和 `city` 角色。

升级 1.0.1 旧库前先做包含 WAL 内容的 SQLite 一致性备份，升级后复用原路径。离线可以查已存数据。旧选项范围首次联网使用时会重核，包括旧版本缓存的空范围。多实例部署尽量让续页回到原实例，遇到 `CURSOR_INVALID` 从首屏重查。 [升级与运维](docs/deployment.md)

离线时可继续分页读取稳定的待重核结果，元数据仍会标示 `NEEDS_REVALIDATION`。名称排序遇到尚未取得的候选时会提示 `SCOPE_TOO_BROAD`，此时可缩小范围或改用 `sort: 'id'`。默认 10 秒的查询预算涵盖排队、上游请求、回退和重试。

在线搜索在范围覆盖不足时仍会向 Wikidata 请求候选。已取得且未过期的候选可复用 SQLite 实体，名称别名与行政路径按需补查。按 ID 排序的全国小页会先载入较小的一批候选，可用原查询条件和游标继续读取。

- [接口和错误处理](docs/api.md) · [持久化、离线和升级](docs/deployment.md)
- [数据来源、覆盖与快照复验](docs/data.md) · [使用示例](examples)
- [MIT 代码许可](LICENSE) · [Wikidata 结构化数据与 CC0](https://www.wikidata.org/wiki/Wikidata:Data_access)

在源码目录运行 `npm ci --ignore-scripts` 安装开发依赖，再运行 `npm test`。本次本地安装与运行验收使用 Ubuntu 原生 Node.js 和 SQLite。行政区划覆盖受 Wikidata 证据所限。

## npm 发版

先在 `main` 上完成复审并同步 `package.json` 与锁文件的版本。为该提交创建带说明的 `vX.Y.Z` 标签，仅推送该标签。发布工作流会核对标签、版本和提交归属，测试并安装候选包。首版 `v1.0.0` 的工作流仅校验候选包，校验通过后由维护者在本机发布并为本包绑定可信发布。后续正式标签由 GitHub Actions 通过 npm OIDC 发布，随后从公共源安装并核对完整性。重跑已发布版本时会核对归档一致性。 [发布工作流](.github/workflows/publish.yml) · [npm 可信发布](https://docs.npmjs.com/trusted-publishers/)
