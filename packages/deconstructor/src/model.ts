import type { Capability, ConnectPackage, Evidence, EvidenceLayer } from "@everything-connect/ir";
import type { DriverExecutionContext } from "@everything-connect/drivers";

export interface DeconstructOptions extends Pick<DriverExecutionContext, "axProbeBinaryPath" | "timeoutMs" | "signal"> {
  onProbeProgress?: (layer: EvidenceLayer, status: "running" | ProbeStatus, report?: ProbeReport) => void;
  appPath: string;
  pid?: number;
  cdpPort?: number;
  axMaxDepth?: number;
  axMaxNodes?: number;
  maxJsFiles?: number;
  maxJsBytes?: number;
  sqlitePaths?: string[];
  plistPaths?: string[];
  l4Plugins?: readonly L4ProbePlugin[];
  includeZeroArgBridgeMethods?: boolean;
  includeDirectIpcCapabilities?: boolean;
  includeGenericAxTools?: boolean;
  includeMenuCapabilities?: boolean;
  autoDiscoverStorage?: boolean;
}
export type ProbeStatus = "ok" | "partial" | "skipped" | "error" | "permission-denied" | "not-running";
export interface ProbeReport<Data = unknown> {
  layer: EvidenceLayer;
  status: ProbeStatus;
  diagnostics: string[];
  data: Data;
  capabilities: Capability[];
}
export interface AppTarget { appPath: string; bundleId?: string; executablePath?: string; name: string; version?: string; pid?: number; listeningPorts?: number[] }
export interface DeconstructReport { target: AppTarget; probes: ProbeReport[]; capabilityCount: number }
export interface DeconstructResult { report: DeconstructReport; draftPackage: ConnectPackage }
export interface L4ProbePlugin {
  readonly id: string;
  probe(target: Readonly<AppTarget>, context: Pick<DriverExecutionContext, "signal">): Promise<{
    data?: unknown; capabilities?: Capability[];
  }>;
}
export function evidence(layer: EvidenceLayer, source: string, locator: string, confidence: number,
  notes?: string): Evidence {
  return { layer, source, locator, confidence, verifiedAt: new Date().toISOString(), notes };
}
