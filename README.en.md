# world-regions

[简体中文](README.md)

An administrative regions library for Node.js backends. Country and territory entries come from a bundled Wikidata snapshot. Other scopes are fetched on demand. The application keeps acquired records and original labels in its own SQLite database.

## Install

Use Node.js 24.15.0 or a later release in the Node 24 line. Install the pinned version from the public npm registry in your application directory.

```sh
npm install @devcodex/world-regions@1.0.5
```

You can also build a local tarball from the source directory.

```sh
git clone https://github.com/devcodex-labs/world-regions.git
cd world-regions
npm pack --ignore-scripts
```

Install the tarball in your application directory. Replace the example path with the location of your tarball.

```sh
npm install --ignore-scripts /path/to/devcodex-world-regions-1.0.5.tgz
```

The package has no runtime npm dependencies or install lifecycle scripts. Installing the package and creating an instance do not fetch data. A valid country snapshot can be read in a fresh database with no outbound requests. The first lookup of another uncached scope needs a network connection.

## Quick start

Save this as `regions.mjs` and run `node regions.mjs`. The example gets a country ID from the country list and picks a selectable province. The backend supplies the validation scope and can save the canonical ID returned by a successful validation.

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

You can also run these packaged examples from your application directory. Copy the TypeScript example into that directory before running it with Node.js type stripping. You can also check the declarations with your TypeScript compiler in NodeNext mode. The browser demo uses the local host application, which binds to `127.0.0.1:3000`.

```sh
node ./node_modules/@devcodex/world-regions/examples/quick-start.mjs
node ./node_modules/@devcodex/world-regions/examples/commonjs.cjs
cp ./node_modules/@devcodex/world-regions/examples/typescript.mts ./regions-example.mts
node ./regions-example.mts
node ./node_modules/@devcodex/world-regions/examples/server.mjs
```

## API

| Use | Methods |
|---|---|
| Countries and territories, immediate children | `listCountries`, `listChildren` |
| Options by scope and role, search by name | `listOptions`, `search` |
| Details, batch lookup, administrative path | `getById`, `getByIds`, `getPath` |
| Resolve codes, validate a selection | `resolveCode`, `validateSelection` |
| Manual refresh, preload, shutdown | `refresh`, `refreshChildren`, `preload`, `close` |

The nine query methods and four management methods return promises. Use `nextCursor` for pagination and inspect `meta.coverage`. Even when there is no next page, `partial` and `unknown` indicate missing evidence. `fetched` means the defined scope has been fetched. Set `language` for display and optionally `searchLanguage` for query input. Missing labels can fall back, and `requestedLanguage`, `resolvedLanguage` and `fallback` describe the result.

Batch lookups return an individual status for each input in order. Selection validation distinguishes `valid`, `invalid` and `unverified`. For historical orders, save a snapshot of the chosen name and administrative path. On operational errors, inspect `code`, `retryable` and optional `retryAfterMs`. An unavailable offline scope produces `OFFLINE_MISS`.

## SQLite and refresh

The default file is `./data/world-regions.sqlite` in the application's working directory. The package creates it on first access as needed. Use a stable writable absolute path in production and inspect `regions.databasePath` to confirm it. Keep the same path on upgrade and use `requireExisting: true` after initialization to catch path mistakes. Reuse one instance in a long-running service and await `regions.close()` when shutting down.

By default, an access after 180 days can trigger a background refresh. Set `refreshInterval: false` to disable automatic refresh. Online cold lookups and manual refresh remain available. Call `refresh(id)` to refresh an entity or `refreshChildren(parentId)` to refresh its immediate children. Omit the parent ID to refresh the country directory. With `offline: true`, the country snapshot and stored scopes are available and all network queries and manual refreshes are disabled. For proxy access to Wikidata, Node.js can load the host's proxy configuration with `--use-env-proxy`.

## Documentation and data

Use `listChildren` for immediate administrative children. To find cities at any depth within a province, use `listOptions({ withinId, role: 'city', sort: 'id' })` and follow its cursor. Use the same scope for search and validation. Entries such as Hong Kong use the verified administrative path to determine ISO scope. Autonomous prefectures, leagues, and prefectures can appear as navigation nodes. A sovereign city-state with evidence for both types can carry `country` and `city` roles on the same ID.

Before upgrading a 1.0.1 database, take a consistent SQLite backup that includes WAL contents. Keep the existing database path after upgrading. Saved data remains available offline. On first online use, the library rechecks old option scopes, including cached empty scopes. Route continuation requests to the same instance when possible. Start again from the first page after `CURSOR_INVALID`. [Persistence and upgrades](docs/deployment.md)

Stable offline results can continue paging while their metadata reports `NEEDS_REVALIDATION`. When name order cannot be guaranteed across the remaining candidates, narrow the scope or set `sort: 'id'`. The default 10-second budget covers queueing, upstream requests, fallbacks, and retries.

Online search asks Wikidata for candidates when the scope is incompletely covered. It can reuse fresh SQLite entities and retrieve missing aliases and administrative paths as needed. Small nationwide pages sorted by ID load a smaller first batch. Continue with the same query options and cursor.

- [API and errors (Chinese)](docs/api.md) · [Persistence, offline use and upgrades (Chinese)](docs/deployment.md)
- [Data sources, coverage and snapshot verification (Chinese)](docs/data.md) · [Examples](examples)
- [MIT code license](LICENSE) · [Wikidata structured data and CC0](https://www.wikidata.org/wiki/Wikidata:Data_access)

From the source directory, install development dependencies with `npm ci --ignore-scripts` and run `npm test`. The current installation and runtime checks used native Node.js and SQLite on Ubuntu. Regional coverage depends on the available Wikidata evidence.

## npm releases

Review the release commit on `main` and keep the versions in `package.json` and the lockfile in sync. Create an annotated `vX.Y.Z` tag for that commit and push it explicitly. The release workflow checks the tag, version, and commit history, then tests and installs the candidate. For `v1.0.0`, CI checks the candidate and a maintainer publishes it locally before configuring trusted publishing for the package. Later stable tags publish through npm OIDC on GitHub Actions, followed by an install and integrity check from the public registry. Reruns of published versions verify that the archive matches. [Release workflow](.github/workflows/publish.yml) · [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
