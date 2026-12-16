# dbus-next as the Node D-Bus client for BlueZ

**Superseded by [ADR-0036](0036-dbus-native-replaces-dbus-next.md).**

ADR-0033 makes Encore a D-Bus client of the host's `org.bluez`. Listing paired devices could be done by
shelling out to `busctl`, but the pairing agent (a later slice) must **export an object** on the bus
for BlueZ to call back into, which a CLI cannot do. So we need a real Node D-Bus library now.

We chose **`dbus-next`**: pure JavaScript (no native build, so the multi-arch Docker image and the
`npx` standalone install stay simple), ships TypeScript types, and supports both calling remote
interfaces and exporting local ones.

## Considered Options

- **`busctl` / `bluetoothctl` via `child_process`**: rejected. Cannot export the pairing agent, and
  parsing CLI output is brittle.
- **`@homebridge/dbus-native`**: viable fork, but its API is lower level and untyped.
- **`node-dbus`**: rejected. Native bindings need `libdbus` headers and a compiler per architecture.

## Consequences

- `dbus-next` is a runtime dependency. It has not had a release since 2022; the surface we use
  (connect, `GetManagedObjects`, export an interface) is small and stable, so we accept that.
- Its optional `usocket` dependency (native, for passing file descriptors) is not used by Encore and
  may fail to build; npm tolerates that.
- Each `/api/bluetooth` request opens a short-lived system-bus connection and closes it. A missing
  bus, missing `org.bluez` or missing adapter all read as "unavailable", never as an error.
- A scan is the one exception. BlueZ ties discovery to the D-Bus client that called
  `StartDiscovery` and ends it when that client disconnects, so a scan holds its connection for its
  duration (20 s). Starting a Bluetooth Pairing ends a running scan through that same connection;
  `StopDiscovery` from any other connection fails.
- Tests run against a fake `org.bluez` on a private `dbus-daemon`, so no Bluetooth hardware is needed.
