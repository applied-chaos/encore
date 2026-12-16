# dbus-native replaces dbus-next as the Node D-Bus client

Supersedes [ADR-0034](0034-dbus-next-for-bluez-client.md).

`dbus-next` has had no release since 2021 and is effectively abandoned. Its optional `usocket` native
addon pulled `node-gyp@7` into every install, which brings ten deprecated packages (`request`,
`tar@6`, `glob@7`, ...) and the `npm warn deprecated` noise in the Docker build. The addon was
already absent from the runtime image, so `dbus-next` was running on its plain-socket fallback anyway.

We moved to **`dbus-native`** (the `sidorares/dbus-native` project, published on npm under that unscoped
name): pure JavaScript, one dependency (`xml2js`), hand-written TypeScript types, and actively
maintained. It covers everything Encore needs: calling remote interfaces, `GetManagedObjects`, and
exporting local interfaces with `defineInterface`.

## Considered Options

- **Keep `dbus-next` and stub out `usocket`** (an npm `overrides` entry pointing at an empty package):
  removes the warnings but keeps an abandoned library. Rejected as a workaround, not a fix.
- **`npm ci --omit=optional`**: rejected. The optional set also holds TypeScript's native binary and
  Vite's rolldown bindings, so the build breaks.
- **`busctl` / `bluetoothctl` via `child_process`**: still rejected, for the reasons in ADR-0034.
- **`@homebridge/dbus-native`**: the older fork; `dbus-native` now carries its work and more.

## Consequences

- Variants come back as plain values, so `GetManagedObjects` results are read directly
  (`d.Paired === true`, not `d.Paired.value === true`). Values sent *to* BlueZ that need a type are
  still wrapped in `Variant(signature, value)`.
- Failed method calls surface a `DBusError` with the D-Bus error name on `dbusName` (it was `type`). A
  method handler fails a call by throwing an error that carries a `dbusName`.
- Connection errors are emitted on `bus.connection`, not on the bus, and `bus.close()` is async.
- Exported interfaces (the pairing agent) use `defineInterface` and are removed with the
  registration `bus.export()` returns.
- dbus-native answers `org.freedesktop.DBus.ObjectManager` itself, so the test fake serves
  `GetManagedObjects` from its fixture ahead of the library (`FakeObjectManager` in `selftest.ts`).
- The rest of ADR-0034 (short-lived connections, the scan holding its connection, tests against a
  fake `org.bluez` on a private `dbus-daemon`) still applies.
