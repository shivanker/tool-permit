// The log: one JSON object per line on stdout.
//
// A log line holds an event name and a few short fields: ids, names, sizes,
// statuses. It never holds arguments, results, keys or tokens. The type of
// `fields` allows only short scalar values to make that harder to get wrong,
// and test/flow checks the output of a whole send.

export type LogFields = Record<string, string | number | boolean | null | undefined>

export interface Logger {
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
}

/** Makes a logger that hands each line to `write`. Tests pass their own `write` to capture the log. */
export function createLogger(write: (line: string) => void = (line) => console.log(line)): Logger {
  const emit = (level: string, event: string, fields: LogFields = {}) => {
    write(JSON.stringify({ time: new Date().toISOString(), level, event, ...fields }))
  }
  return {
    info: (event, fields) => emit('info', event, fields),
    warn: (event, fields) => emit('warn', event, fields),
    error: (event, fields) => emit('error', event, fields),
  }
}

/** The name of an error's class, for a log line. An error's message can hold data, so it is not logged. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.constructor.name : typeof error
}
