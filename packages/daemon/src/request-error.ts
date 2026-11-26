export class DaemonRequestError extends Error {
  constructor(readonly status: number, message: string, readonly affectedInstallationId?: string) { super(message); }
}
