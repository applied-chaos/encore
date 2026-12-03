# Web console

Everything is configured from the browser at `http://<your-pi>`. Settings are written
back to `config.yaml`, keeping any comments you've added by hand. It has light and dark
themes.

## Now Playing

The current track with artwork, a seek bar, transport and volume controls, and the up-next
queue. A mini-player follows you around the other pages.

<img class="shot" src="/screenshots/landing.png" alt="Now Playing page">

## Settings

| Section | What's there |
|---|---|
| **Soloist** | Device name, Soloist API key, the control WebSocket token, autoplay, PipeWire output device (standalone) |
| **Audio Outputs** (Docker only) | Which speakers to play through, per-output delay, Snapcast stream name, [Icecast](/audio/icecast) |
| **Snapcast** (Docker only) | Snapweb, the snapserver.conf template, sending to an external server |
| **Listener** | The public `/listen` page, its audio source, display name, accent colour, link and QR code |
| **Webhooks** | Default URL, per-event overrides, minimum interval, bearer secret |
| **WebSocket Relay** | Outbound relay URL, auth header, Pusher channel and keys |
| **Web Access** | Console username and password |

Secrets are hidden after saving. Each shows whether it's set and has a Replace action. The
Soloist API key, auth token and relay credentials also have a View button.

To clear a secret, choose **Replace**, leave the field empty and save. The console password,
the WebSocket auth token and the read-only token can't be cleared, only replaced. A new
password needs at least 8 characters, and the username can't be blank.

After 5 wrong passwords in a row, the login page refuses that device for 30 seconds. When
the [Listener](/features/listener) is on, the login page links to it, so guests who land
there can reach the music without signing in.

## Status menu

The menu button in the top corner shows a coloured dot for the worst current status, and
the menu lists each one:

| Line | Shows |
|---|---|
| **Soloist** | Logged in, waiting for login, starting, down or disconnected |
| **Client Count** | WebSocket clients connected to Encore |
| **Relay** | Connected, disconnected or disabled |
| **Icecast** (Docker only) | Live with the listener count, connecting, not connected or off. Hover for the server's error. |
| **Webhook Status** | The last delivery's result and HTTP status |

A relay, Icecast stream or webhook that's failing turns the dot amber. Soloist down or the
console losing its connection turns it red.

<img class="shot" src="/screenshots/settings-audio.png" alt="Audio Outputs settings listing Snapcast and hardware sinks">

## Debug

A live stream of Soloist's frames, every connected client with its access level and
uptime, and a log of webhook deliveries with status and latency.

<img class="shot" src="/screenshots/debug.png" alt="Debug page with frame stream, client list and webhook log">
