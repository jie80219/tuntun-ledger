import { readdirSync, readFileSync } from 'node:fs'
import initSqlJs from 'sql.js'
import { handle, type Database, type Env } from '../server/src/index'
import { makeApi } from '../src/sync/api'

/** 用 SQLite 模擬 D1，跑真正的中繼站程式和建表 SQL */
export async function makeServer() {
  const SQL = await initSqlJs()
  const raw = new SQL.Database()
  for (const f of readdirSync('server/migrations').sort()) raw.run(readFileSync(`server/migrations/${f}`, 'utf8'))
  const stmt = (sql: string, args: any[] = []): any => ({
    bind: (...v: unknown[]) => stmt(sql, v),
    exec() {
      const s = raw.prepare(sql)
      s.bind(args)
      const results: any[] = []
      while (s.step()) results.push(s.getAsObject())
      s.free()
      return { results, meta: { changes: raw.getRowsModified() } }
    },
    async all() { return this.exec() },
    async run() { return this.exec() },
    async first() { return this.exec().results[0] ?? null },
  })
  const DB: Database = {
    prepare: (sql) => stmt(sql),
    async batch(list) {
      raw.run('BEGIN')
      try {
        const out = list.map((s: any) => s.exec())
        raw.run('COMMIT')
        return out
      } catch (e) {
        raw.run('ROLLBACK')
        throw e
      }
    },
  }
  const env: Env = { DB, ALLOWED_ORIGINS: 'https://app.test' }
  const state = { offline: false, dropResponse: false, now: undefined as number | undefined, requests: 0 }
  const fetcher = (async (url: string, init?: RequestInit) => {
    state.requests++
    if (state.offline) throw new TypeError('offline')
    const res = await handle(new Request(url, init), env, state.now ?? Date.now())
    if (state.dropResponse) {
      state.dropResponse = false
      throw new TypeError('connection lost')
    }
    return res
  }) as typeof fetch
  return { raw, env, state, fetcher, api: makeApi('https://sync.test', fetcher) }
}
