/** A rule of the business said no. Mapped to HTTP by the exception filter. */
export class DomainError extends Error {
  constructor(readonly code: 'not_found' | 'conflict' | 'forbidden' | 'invalid', message: string) {
    super(message);
  }
}
export const notFound = (what: string, id: string) => new DomainError('not_found', `${what} ${id} does not exist`);
export const conflict = (message: string) => new DomainError('conflict', message);

export function assertVersion(row: { version: number }, expected: number) {
  if (row.version !== expected) throw conflict('Someone else changed this while you were looking at it. Review the latest state and try again.');
}
