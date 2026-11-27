export const maxDaemonEventBytes = 512 * 1024;

/** Deliver already-observed state. Each subscriber owns its payload and cannot block later subscribers by throwing. */
export function notifyObservers(listeners: readonly Function[], owner: object, args: () => unknown[], failed: () => void): void {
  for (const listener of listeners) {
    try {
      const delivery = Reflect.apply(listener, owner, args());
      if (delivery && typeof delivery.then === "function") void Promise.resolve(delivery).catch(failed);
    } catch { failed(); }
  }
}
