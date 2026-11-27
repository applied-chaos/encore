export interface PwSink { name: string; description: string; bluetooth?: boolean; gone?: boolean }

const BLUEZ_MAC = /^bluez_output\.([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})/;

// Reported sinks plus a row for each switched-on output PipeWire no longer reports, so it
// can be switched off; a vanished bluez_output.* node becomes a disconnected Bluetooth row.
export function buildOutputRows(sinks: PwSink[], outputs: string[], snapcastKey: string): PwSink[] {
  const seen = new Set(sinks.map((s) => s.name));
  const missing = outputs
    .filter((n) => n !== snapcastKey && !seen.has(n))
    .map((n): PwSink => {
      const mac = BLUEZ_MAC.exec(n);
      return mac
        ? { name: n, description: mac[1].replace(/_/g, ":"), bluetooth: true, gone: true }
        : { name: n, description: `${n} (not detected)` };
    });
  return [...sinks, ...missing];
}
