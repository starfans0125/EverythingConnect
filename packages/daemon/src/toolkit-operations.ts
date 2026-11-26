import { randomUUID } from "node:crypto";
import { DaemonRequestError } from "./registry.js";

interface Ticket { authority: string; expires: number; active?: AbortController }

/** Optional, single-use cancellation handles for HTTP clients that may keep their socket alive. */
export class ToolkitOperations {
  private readonly tickets = new Map<string, Ticket>();

  reserve(authority: string): { id: string } {
    const now = performance.now();
    for (const [id, ticket] of this.tickets) if (!ticket.active && ticket.expires <= now) this.tickets.delete(id);
    if (this.tickets.size >= 1024) throw new DaemonRequestError(503, "Toolkit operation handle capacity reached");
    const id = randomUUID();
    this.tickets.set(id, { authority, expires: now + 60_000 });
    return { id };
  }

  async run<T>(id: string | string[] | undefined, authority: string, signal: AbortSignal | undefined,
    run: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    if (id === undefined) return run(signal);
    if (typeof id !== "string") throw new DaemonRequestError(400, "Expected one toolkit operation handle");
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.authority !== authority || ticket.active || ticket.expires <= performance.now()) {
      throw new DaemonRequestError(409, "Toolkit operation handle is unavailable");
    }
    const active = new AbortController();
    ticket.active = active;
    try {
      return await run(signal ? AbortSignal.any([signal, active.signal]) : active.signal);
    } catch (error) { active.signal.throwIfAborted(); throw error; }
    finally { this.tickets.delete(id); }
  }

  cancel(id: string, authority: string) {
    const ticket = this.tickets.get(id);
    if (!ticket || ticket.authority !== authority) return { state: "not-active" };
    if (!ticket.active) {
      this.tickets.delete(id);
      return { state: ticket.expires > performance.now() ? "cancelled-before-start" : "not-active" };
    }
    ticket.active.abort(new DaemonRequestError(409, "Toolkit operation cancelled"));
    return { state: "cancellation-requested" };
  }
}
