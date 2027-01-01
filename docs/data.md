# 数据来源和适用范围

代码使用 MIT。Wikidata 结构化数据采用 CC0，应用在线查询时遵守 Wikimedia 接口政策。默认请求标明包和版本及可访问的项目联系入口，部署方可配置包含服务联系信息的 userAgent。[Wikidata 数据访问与许可](https://www.wikidata.org/wiki/Wikidata:Data_access) · [Wikimedia API 限流](https://www.mediawiki.org/wiki/Wikimedia_APIs/Rate_limits) · [WDQS 迁移](https://www.wikidata.org/wiki/Wikidata:SPARQL_query_service/WDQS_backend_update/Migrate)

V1.0 使用 Wikidata。国家入口以 249 个 ISO 两位代码为核验基线。产品角色由有证据的行政类型和关系计算，列表覆盖通过 coverage 字段暴露。深圳功能区保留其行政导航类型。证据不足的地方分类、旧资料和多路径显示对应状态。

编码反查支持 ISO 3166-1 两位码与有来源证据的 ISO 3166-2。P300 当前语句和已知历史语句分开记录。中国民政行政区划码和统计用区划码在本版分别记为不支持。V1.0 无按任意历史日期反查的接口。[P297](https://www.wikidata.org/wiki/Property:P297) · [P300](https://www.wikidata.org/wiki/Property:P300) · [P442](https://www.wikidata.org/wiki/Property:P442)

查询保留全部返回的原始标签。搜索需要时补取别名，离线搜索可命中已保存的名称和别名。投影保留角色、关系等级和有效期等必需字段，并记录别名是否已获取。应用可控制本地保留目录与访问。搜索词和请求日志无需写入数据库。部署时只提交地名用于匹配。归档包含运行代码、声明和使用示例。运行数据由宿主管理。

随包分发的 `src/countries.json.gz` 是 Wikidata 国家入口快照。采集于 2027-01-01T06:06:13.465Z，覆盖 249 个代码、249 个 QID 和 69,216 个原始语言标签，附实体版本、国家代码及分类证据。快照数据使用 CC0-1.0，来源为 WDQS 的国家候选与 Wikidata 实体接口。 [Wikidata 数据访问与许可](https://www.wikidata.org/wiki/Wikidata:Data_access)

在源码目录运行 `node scripts/country-snapshot.cjs` 可校验快照并打印采集时间、数量和校验和。联网重新采集时用 `--fetch` 指定尚不存在的输出文件。新文件记录实际采集时间，供人工与原快照对照。
