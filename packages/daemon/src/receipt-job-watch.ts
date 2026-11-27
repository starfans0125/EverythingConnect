import type { BoundJobMonitor } from "./receipt-job-monitors.js";
import { ReceiptWatches, type ReceiptDataVersion } from "./receipt-watches.js";
export type { ReceiptDataVersion } from "./receipt-watches.js";

export interface JobWaitLoad { subscriptions: number; monitorGroups: number; registrationGroups: number; versionReaders: number }
const watchKey = (path: string | undefined, receipt: string, monitor: string | undefined, registration: boolean) =>
  JSON.stringify([path, receipt, monitor, registration]);

export class ReceiptJobWatches {
  private readonly watches: ReceiptWatches<BoundJobMonitor>;
  constructor(isBusy: (error: unknown) => boolean, openVersion: (path: string) => ReceiptDataVersion) {
    this.watches = new ReceiptWatches(isBusy, openVersion, item => item.observationRevision, "Receipt store closed while waiting for job evidence");
  }
  load(): JobWaitLoad {
    const load = this.watches.load();
    return { subscriptions: load.subscriptions, monitorGroups: load.groups - load.firstGroups, registrationGroups: load.firstGroups, versionReaders: load.versionReaders };
  }
  next(path: string | undefined, receiptId: string, monitorId: string | undefined, current: BoundJobMonitor | undefined,
    read: () => BoundJobMonitor | undefined, signal: AbortSignal): Promise<BoundJobMonitor> {
    return this.watches.next(path, watchKey(path, receiptId, monitorId, !current), current && { revision: current.observationRevision }, read, signal);
  }
  committed(path: string | undefined, receipt: string, monitor: string): void { this.watches.wake(watchKey(path, receipt, monitor, false)); }
  registered(path: string | undefined, receipt: string, monitor: string): void {
    this.watches.wake(watchKey(path, receipt, monitor, true));
    this.watches.wake(watchKey(path, receipt, undefined, true));
  }
  close(): void { this.watches.close(); }
}
