import type { Binding } from "@everything-connect/ir";

export function echoBinding(value: string): Binding<"exec"> {
  return { type: "exec", binary: process.execPath, argsTemplate: ["-e", "process.stdout.write(process.argv[1])", "--", value] };
}
