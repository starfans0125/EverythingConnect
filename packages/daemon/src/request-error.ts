import type { TaskReceiptState } from "./receipt-store.js";

export class DaemonRequestError extends Error {
  constructor(readonly status: number, message: string, readonly affectedInstallationId?: string) { super(message); }
}

export class TaskReceiptError extends DaemonRequestError {
  constructor(status: number, message: string, readonly receiptId: string, readonly receiptState?: TaskReceiptState,
    readonly auditId?: string, readonly receiptStoreUnavailable?: true) { super(status, message); }
}
