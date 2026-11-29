// One-time setup links. A placeholder until the login piece lands.

import type { Deps } from '../core/types.ts'

/** `node src/cli.ts setup-link <profile> [--recover]`. Returns the exit code. */
export async function setupLinkCommand(_deps: Deps, _args: string[]): Promise<number> {
  console.error('setup-link is not built yet')
  return 1
}
