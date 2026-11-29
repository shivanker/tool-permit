// The command line: node src/cli.ts <command>
//
//   migrate                          run the SQL migrations and sync the profiles
//   setup-link <profile> [--recover] print a one-time link to register a passkey
//   prune                            expire, sweep and prune calls (the daily job)

import { loadConfig } from './config.ts'
import { createLogger } from './core/log.ts'
import { createPool } from './db.ts'
import { migrate, syncProfiles } from './migrate.ts'

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2)
  const config = loadConfig()
  const log = createLogger()

  if (command === 'migrate') {
    // Migrations use the direct URL: PgBouncer's transaction mode is fine for
    // them too, but a direct connection has no statement timeout of a pooler.
    const pool = createPool(config.shared.databaseUrlUnpooled)
    try {
      const applied = await migrate(pool)
      await syncProfiles(pool, config.shared.profiles)
      log.info('migrated', { applied: applied.join(',') || 'nothing new', profiles: config.shared.profiles.length })
    } finally {
      await pool.end()
    }
    return 0
  }

  if (command === 'setup-link' || command === 'prune') {
    const pool = createPool(config.shared.databaseUrl)
    try {
      if (command === 'setup-link') {
        const { setupLinkCommand } = await import('./decide/setup.ts')
        return await setupLinkCommand({ config: config.shared, pool, log }, args)
      }
      const { prune } = await import('./core/prune.ts')
      const { pruneLogin } = await import('./decide/auth.ts')
      const deps = { config: config.shared, pool, log }
      log.info('pruned', await prune(deps))
      log.info('pruned_login', { ...(await pruneLogin(deps)) })
      return 0
    } finally {
      await pool.end()
    }
  }

  console.error('usage: node src/cli.ts migrate | setup-link <profile> [--recover] | prune')
  return 2
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    // A ConfigError's message names the variable and never its value.
    console.error(error instanceof Error ? error.message : 'failed')
    process.exit(1)
  },
)
