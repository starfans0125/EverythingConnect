import type { DriverDispatcher, DriverExecutionContext, DriverExecutionResult } from "@everything-connect/drivers";
import type { ConnectPackage, Inputs } from "@everything-connect/ir";

export type CapabilityExecutor = (pkg: ConnectPackage, capabilityId: string, args: Inputs,
  context: DriverExecutionContext) => DriverExecutionResult | Promise<DriverExecutionResult>;
export interface GatewayOptions { executor?: CapabilityExecutor; context?: DriverExecutionContext }

export function executeGatewayCommand(dispatcher: DriverDispatcher, executor: CapabilityExecutor | undefined,
  pkg: ConnectPackage, capabilityId: string, input: Inputs, context: DriverExecutionContext) {
  if (!executor) return dispatcher.executeCapability(pkg, capabilityId, input, context);

  const copy = structuredClone(pkg);
  const resolve = context.resolvePackage;
  if (!resolve) return executor(copy, capabilityId, input, context);
  const copies = new WeakMap<ConnectPackage, ConnectPackage>([[pkg, copy]]);
  return executor(copy, capabilityId, input, { ...context, resolvePackage(id) {
    const source = resolve.call(context, id);
    if (!source) return undefined;
    let local = copies.get(source);
    if (!local) {
      local = structuredClone(source);
      copies.set(source, local);
    }
    return local;
  } });
}
