export type Role = 'country' | 'province' | 'city' | 'county'
export type RegionStatus = 'current' | 'historical' | 'unverified'
export type PathStatus = 'complete' | 'ambiguous' | 'partial' | 'unavailable'
export type Source = 'sqlite' | 'wikidata'
export type Coverage = 'fetched' | 'partial' | 'unknown' | 'not_applicable'

export interface Configuration {
  database?: string
  language?: string
  refreshInterval?: number | false
  offline?: boolean
  userAgent?: string
  requireExisting?: boolean
}

export interface CallOptions {
  language?: string
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ListOptions extends CallOptions {
  limit?: number
  cursor?: string
  sort?: 'name' | 'id'
}

export interface Scope {
  countryCode?: string
  withinId?: string
  role?: Role
  includeSelf?: boolean
}

export interface OptionQuery extends ListOptions, Scope {
  role: Role
  query?: string
  refresh?: boolean
}

export interface SearchOptions extends ListOptions, Scope {
  searchLanguage?: string
}

export interface DetailOptions extends CallOptions {
  includePath?: boolean
  format?: 'region' | 'option'
}

export interface RegionCode {
  scheme: 'ISO_3166_1_ALPHA2' | 'ISO_3166_2'
  code: string
  historical: boolean
}

export interface Region {
  id: string
  value: string
  name: string
  label: string
  countryCode: string | null
  parentId: string | null
  parentIds: string[]
  type: string
  roles: Role[]
  status: RegionStatus
  selectable: boolean
  hasChildren: boolean | null
  requestedLanguage: string
  resolvedLanguage: string | null
  fallback: boolean
  dataVersion: string
  codes: RegionCode[]
  successors: string[]
  relatedIds: string[]
  fetchedAt: string | null
}

export interface ListResult {
  items: Region[]
  nextCursor: string | null
  meta: {
    source: Source
    fetchedAt: string | null
    stale: boolean
    coverage: Coverage
    reason?: string
    issues?: {
      unresolvedCodes: string[]
      collisions: Record<string, { id: string; score: number }[]>
    }
  }
}

export interface PathFields {
  pathStatus: PathStatus
  path: Region[] | null
  paths: Region[][]
}

export type Detail = Region & Partial<PathFields> & { requestedId?: string }
export type Missing = { id: string; status: 'not_found' }
export type Unavailable = { id: string; status: 'unavailable'; reason: string; retryable: boolean; retryAfterMs?: number }
export type DetailResult = Detail | Missing | Unavailable
export type PathResult = PathFields & { id: string; status: RegionStatus | 'not_found' }

export interface CodeLookup extends CallOptions, Pick<Scope, 'countryCode' | 'withinId'> {
  scheme: string
  code: string
  type?: string
}
export type CodeResult =
  | { status: 'matched'; id: string; items: Region[] }
  | { status: 'ambiguous' | 'not_found' | 'unsupported_scheme' | 'unverified' | 'historical'; items: Region[]; reason?: string }

export type Selection = string | { id: string; dataVersion?: string }
export interface Constraints extends CallOptions, Scope {
  ancestorIds?: string[]
  requireFresh?: boolean
}
export type ValidationResult =
  | { status: 'valid'; id: string; dataVersion: string; stale: boolean; ancestorIds: string[] }
  | { status: 'invalid' | 'unverified'; id: string; reason: string; retryable?: boolean;
      dataVersion?: string; stale?: boolean; ancestorIds?: string[] }

export interface RefreshResult {
  status: 'updated' | 'not_found' | 'partial'
  scope: 'entity' | 'children' | 'countries'
  id?: string
  fetchedAt: string | null
  changes: { added: string[]; removed: string[]; changed: string[] }
}

export interface PreloadOptions extends CallOptions {
  countries: string[]
  depth: number
}
export interface PreloadResult {
  succeeded: { scope: string; id?: string; fetchedAt: string | null }[]
  failures: { scope: string; code: string; retryable: boolean }[]
}

export class RegionsError extends Error {
  readonly name: 'RegionsError'
  readonly code: string
  readonly retryable: boolean
  readonly retryAfterMs?: number
  constructor(code: string, message: string, options?: { retryable?: boolean; retryAfterMs?: number; cause?: unknown })
}

export interface Regions {
  readonly databasePath: string
  listCountries(options?: CallOptions): Promise<ListResult>
  listChildren(parentId: string, options?: ListOptions): Promise<ListResult>
  listOptions(options: OptionQuery): Promise<ListResult>
  search(query: string, options?: SearchOptions): Promise<ListResult>
  getById(id: string, options?: DetailOptions): Promise<Detail | Missing>
  getByIds(ids: string[], options?: DetailOptions): Promise<DetailResult[]>
  getPath(id: string, options?: CallOptions): Promise<PathResult>
  resolveCode(options: CodeLookup): Promise<CodeResult>
  validateSelection(selection: Selection, constraints: Constraints): Promise<ValidationResult>
  validateSelection(selection: Selection[], constraints: Constraints): Promise<ValidationResult[]>
  refresh(id: string, options?: CallOptions): Promise<RefreshResult>
  refreshChildren(parentId?: string, options?: CallOptions): Promise<RefreshResult>
  preload(options: PreloadOptions): Promise<PreloadResult>
  close(): Promise<void>
}

export function createRegions(options?: Configuration): Regions
