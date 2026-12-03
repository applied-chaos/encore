import { bluezSinkMac, type PwSink } from "../../wire-contract.ts";

export interface OutputRow extends PwSink { mac?: string; gone?: true }

export function buildOutputRows(sinks: PwSink[], outputs: string[], snapcastKey: string): OutputRow[] {
  const seen = new Set(sinks.map((s) => s.name));
  const missing = outputs
    .filter((n) => n !== snapcastKey && !seen.has(n))
    .map((n): OutputRow => {
      const mac = bluezSinkMac(n);
      return mac
        ? { name: n, description: mac, mac, bluetooth: true, gone: true }
        : { name: n, description: `${n} (not detected)` };
    });
  return [...sinks, ...missing];
}
