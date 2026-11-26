# Bluetooth speakers via the host's BlueZ over the system bus

Operators want to send Soloist's audio to Bluetooth speakers. This works in both modes.
A connected speaker is an Audio Output in Docker and the output device in standalone. Its
PipeWire sink (`bluez_output.<MAC>.*`) is an ordinary `Audio/Sink`, so the existing fan-out
(ADR-0011) and device picker (ADR-0019) already handle it. The open question was who drives
the Bluetooth adapter.

**The host's `bluetoothd` owns the adapter and every pairing.** Encore is a D-Bus client
of `org.bluez` on the host's system bus, which the container already mounts (`/run/dbus`,
for Avahi; ADR-0003). It uses the bus to discover, pair, trust, connect and forget devices,
and it registers a `KeyboardDisplay` pairing agent. In Docker, WirePlumber's bluez monitor
is turned back on, with logind seat monitoring off, so the container's PipeWire can open the
A2DP transport. This **amends ADR-0003**, which disabled the monitor because "we route no
Bluetooth".

## Considered Options

- **`bluetoothd` inside the container**: rejected. It needs `NET_ADMIN` and the HCI device,
  pairings would need their own persistent volume, and it would fight a host `bluetoothd`
  for the adapter.
- **Pairing left to the operator (`bluetoothctl` on the host)**: rejected. The sink would
  appear, but the Landing Page could not show or fix the most common failure, a speaker that
  isn't connected.

## Consequences

- Bluetooth needs BlueZ on the host. If the system bus has no `org.bluez` or no adapter, all
  Bluetooth UI is hidden and replaced by a one-line hint. There is no config flag.
- Pairings live in the host's `/var/lib/bluetooth`, not the Config File. The Config File
  still stores only the selected outputs, by `node.name`. "Forget" removes the device from
  BlueZ.
- Scope is A2DP output only: no HFP/HSP and no Bluetooth source. Only BlueZ's default
  adapter is used. There is no cap on how many Bluetooth outputs are selected at once.
- **Docker:** the host must not run a Bluetooth-enabled audio server (PipeWire or
  PulseAudio). Otherwise it registers A2DP endpoints too and can take the speaker away from
  the container. This is documented as an operator requirement rather than detected. The UI
  shows "connected, but no sink appeared" as its own status so the conflict can be
  diagnosed.
- **Standalone:** the host's PipeWire already handles Bluetooth audio, so only the pairing
  UI is new. If the chosen speaker drops out, playback goes silent; it is never moved to
  another sink.
- Selected Bluetooth outputs that are disconnected are retried on a slow backoff and shown
  as disconnected, not as errors. They don't raise the Menu badge.
- The Docker image gains PipeWire's Bluetooth SPA plugin. Bluetooth control is limited to a
  Web Session. Prompts during a Bluetooth Pairing go over the App-Control WebSocket.
