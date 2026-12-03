# Streaming to Icecast

If you run an [Icecast](https://icecast.org/) server, Encore can stream Soloist's audio to it,
so people can listen from anywhere: in a browser, a media player or a smart speaker. Encore
only sends the stream. Your server handles the listeners, and Encore doesn't run Icecast
itself.

Set it up under **Settings → Audio Outputs → Icecast**. Changes apply as soon as you save,
with no restart.

## Server

| Field | What to enter |
|---|---|
| **Server host** and **Port** | Your Icecast server, as Encore reaches it. Port `8000` is Icecast's default. |
| **Mount point** | The stream's path, such as `/soloist`. Listeners play `http://host:port/soloist`. |
| **TLS** | Tick it if the server takes sources over HTTPS. |
| **Source username** and **Source password** | The server's source credentials, usually `source` and the `<source-password>` from `icecast.xml`. |

The row's status pill shows **Live** with the listener count, **Connecting…** or **Not
connected**. When it can't connect, the server's reply appears under the row, for example
`401 Authentication Required` for a wrong password. The same status is in the console's
[status menu](/features/console#status-menu).

## Encoding

Choose **MP3**, **AAC**, **Ogg Opus** or **Ogg Vorbis**, and a bitrate from 96 to 320 kbps.
MP3 at 192 kbps plays everywhere. Opus sounds better at the same bitrate, but some older
players can't play it.

## Stream details

**Name**, **Genre** and **Description** are sent to the server and shown in players.
**Send track titles** updates the stream's now-playing title on every track change. Icecast
only accepts title updates from Encore for MP3 and AAC streams, not Ogg.
**List in public directory** asks the server to list the stream in its public directory.

The **Listen URL** is the address to share.

## Listener page over Icecast

The [Listener](/features/listener) can play the Icecast stream instead of Snapcast: choose
**Icecast** as the **Audio source** in **Settings → Listener**. Guests then play from your
Icecast server, so it also works away from your network, but they hear the music a few
seconds after the room.

Guests play from the address Encore sends the stream to. If listeners reach the server
somewhere else, such as through a reverse proxy or under a different hostname, set
**Stream URL** in **Settings → Listener** (`listen_url` in the config) to that address.

Lyrics are timed to Spotify, so Encore delays them to match the stream:

- Encore measures how far behind live a new listener starts on your server and shows it as
  **Stream lag**.
- Each guest's browser adds the time it spent buffering.
- Guests can fine-tune the timing with **Lyrics timing** on the page. The setting is saved
  in their own browser.

::: warning Mixed content
Guests play the stream straight from your Icecast server. If the Listener page is served over
`https://`, the stream must be `https://` too, or browsers will block it.
:::

## Limitations

- **Docker only**, like all audio outputs.
- **Best effort.** While the server is unreachable, audio is dropped, and Encore reconnects
  with backoff from half a second up to 30 seconds.

```yaml
audio:
  icecast:
    enabled: true
    host: "radio.example.net"
    port: 8000
    tls: false
    mount: /soloist
    username: source
    password: "hackme"
    format: mp3           # mp3 | aac | opus | vorbis
    bitrate: 192          # 96 | 128 | 160 | 192 | 256 | 320
    name: "Party radio"
    genre: ""
    description: ""
    send_titles: true
    public: false
    listen_url: ""        # optional: where the Listener plays it from
snapcast:
  listener_source: icecast   # snapcast | icecast
```
