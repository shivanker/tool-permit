// The execute module: the only code that reads the vault key and the Google
// client secret. A placeholder until the execute piece lands. It runs nothing.

import type { ExecuteConfig } from '../config.ts'
import { ConnectError, type Deps, type Executor } from '../core/types.ts'

export function createExecutor(_deps: Deps, _config: ExecuteConfig): Executor {
  const notYet = async (): Promise<never> => {
    throw new ConnectError('not_configured', 'the execute module is not built yet')
  }
  return {
    run: async () => {},
    startConnect: notYet,
    finishConnect: notYet,
    refreshTools: notYet,
    forget: async () => {},
  }
}
