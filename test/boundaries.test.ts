// The boundary between the three modules (docs/design.md, "The three modules
// and their boundary"), checked on the source text. Guarantee 17: only the
// execute module reads the vault key and the `secrets` table.
//
// These are text checks, not a proof: they catch the import or the query that
// crosses the boundary by mistake, which is how a boundary usually erodes.

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Deps } from '../src/core/types.ts'
import { createExecutor } from '../src/execute/index.ts'
import { testConfig } from './helpers/config.ts'

const root = resolve(import.meta.dirname, '..')
const src = join(root, 'src')

function sourceFiles(dir: string): string[] {
  const files: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) files.push(...sourceFiles(path))
    else if (name.endsWith('.ts')) files.push(path)
  }
  return files
}

const all = sourceFiles(src)
/** Production files: tests next to the code may import across modules to build fixtures. */
const files = all.filter((file) => !file.endsWith('.test.ts'))
const rel = (file: string) => relative(src, file)
const text = (file: string) => readFileSync(file, 'utf8')

/** Every relative import or re-export of a file, as a path under src/. Also dynamic import(). */
function imports(file: string): string[] {
  const found: string[] = []
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"](\.{1,2}\/[^'"]+)['"]/g
  for (const match of text(file).matchAll(pattern)) {
    found.push(relative(src, resolve(dirname(file), match[1] as string)))
  }
  return found
}

const moduleOf = (path: string): string => (path.includes('/') ? (path.split('/')[0] as string) : path)

describe('the module boundary', () => {
  it('finds the source files', () => {
    expect(files.length).toBeGreaterThan(20)
    for (const module of ['core', 'submit', 'decide', 'execute']) {
      expect(files.some((file) => rel(file).startsWith(`${module}/`))).toBe(true)
    }
  })

  // What each module may import from, besides itself. `db.ts` is the pool and
  // the transaction helper; `config.ts` gives types (and holds no state).
  const allowed: Record<string, string[]> = {
    core: ['db.ts', 'config.ts'],
    submit: ['core', 'db.ts', 'config.ts'],
    decide: ['core', 'db.ts', 'config.ts'],
    execute: ['core', 'db.ts', 'config.ts'],
  }

  for (const [module, others] of Object.entries(allowed)) {
    it(`${module} imports only from itself and ${others.join(', ')}`, () => {
      const wrong: string[] = []
      for (const file of files.filter((item) => rel(item).startsWith(`${module}/`))) {
        for (const target of imports(file)) {
          const targetModule = moduleOf(target)
          if (targetModule !== module && !others.includes(targetModule)) wrong.push(`${rel(file)} imports ${target}`)
        }
      }
      expect(wrong).toEqual([])
    })
  }

  it('only create-app.ts wires the three modules together', () => {
    const wiring = files
      .filter((file) => !rel(file).includes('/'))
      .filter((file) => {
        const modules = new Set(imports(file).map(moduleOf))
        return modules.has('execute') && (modules.has('submit') || modules.has('decide'))
      })
      .map(rel)
    expect(wiring).toEqual(['create-app.ts'])
  })

  it('only config.ts reads process.env', () => {
    // cli.ts and node.ts read process.argv and exit codes, not the environment.
    const readers = files.filter((file) => /process\.env\b/.test(text(file))).map(rel)
    expect(readers).toEqual(['config.ts'])
  })

  it('the vault key and the Google client secret are named only in config.ts and the execute module', () => {
    const outside = files
      .filter((file) => /\b(vaultKey|clientSecret|ExecuteConfig)\b/.test(text(file)))
      .map(rel)
      .filter((file) => file !== 'config.ts' && !file.startsWith('execute/') && file !== 'create-app.ts')
    expect(outside).toEqual([])
    // create-app.ts hands the execute part on whole, and never reads into it.
    const wiring = text(join(src, 'create-app.ts'))
    expect(wiring).not.toMatch(/\b(vaultKey|clientSecret)\b/)
    expect(wiring.match(/config\.execute\b/g)?.length).toBe(1)
  })

  it('only execute/vault.ts touches the secrets table', () => {
    const sql = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE)\s+secrets\b/i
    expect(files.filter((file) => sql.test(text(file))).map(rel)).toEqual(['execute/vault.ts'])
  })

  it('only the execute module touches the sign-in flows', () => {
    const sql = /\b(?:FROM|INTO|UPDATE|JOIN)\s+oauth_flows\b/i
    const users = files.filter((file) => sql.test(text(file))).map(rel)
    // The daily job deletes expired rows, by time only.
    expect(users.filter((file) => !file.startsWith('execute/') && file !== 'core/prune.ts')).toEqual([])
  })

  it('every change of a call\'s status is in core/calls.ts', () => {
    const writers = files.filter((file) => /\b(?:UPDATE\s+calls\b|INSERT\s+INTO\s+calls\b|DELETE\s+FROM\s+calls\b)/i.test(text(file))).map(rel)
    expect(writers.sort()).toEqual(['core/calls.ts', 'core/prune.ts'])
    // The daily job clears sealed columns of finished calls and sweeps through
    // calls.ts; it sets no status itself.
    expect(text(join(src, 'core/prune.ts'))).not.toMatch(/\bstatus\s*=\s*'/)
  })

  it('the executor that the other modules get has exactly the six Executor methods, and no way to send a call directly', () => {
    const config = testConfig('postgres://unused@127.0.0.1:1/unused')
    const deps = { config: config.shared, pool: {} as Deps['pool'], log: {} as Deps['log'] }
    const executor = createExecutor(deps, config.execute)
    expect(Object.keys(executor).sort()).toEqual(['finishConnect', 'forget', 'refreshTools', 'run', 'setKey', 'startConnect'])
    expect(Object.getPrototypeOf(executor)).toBe(Object.prototype)
  })

  it('submit gets only the run method of the executor', () => {
    const wiring = text(join(src, 'create-app.ts'))
    expect(wiring).toMatch(/createSubmitRoutes\(deps, \{ run: /)
    for (const file of files.filter((item) => rel(item).startsWith('submit/'))) {
      expect(text(file)).not.toMatch(/\bExecutor\b/)
    }
  })

  it('the history key is not used by the execute module to seal secrets, nor the vault key by the others', () => {
    const vault = text(join(src, 'execute/vault.ts'))
    expect(vault).toMatch(/vaultKey/)
    expect(vault).not.toMatch(/historyKey/)
  })
})
