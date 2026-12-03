# Icecast output is a source client; listener lag is measured from the burst

An operator can send Soloist's audio to an Icecast server they already run. Encore never
bundles Icecast. The feeder follows ADR-0024: a Proxy-supervised `pw-record` capture node
(`soloist-icecast`, `node.autoconnect = false`) is linked from `soloist-sink:monitor` by
`reconcileOutputs`. Its raw PCM goes to an `ffmpeg` child, which encodes MP3, AAC, Ogg Opus
or Ogg Vorbis. The Proxy streams ffmpeg's output to the server itself, as an HTTP
`PUT /mount` with Basic auth, `ice-*` headers and `Expect: 100-continue`, over TCP or TLS.
That is the same wire format libshout uses (Icecast 2.4+).

Track titles go to `/admin/metadata?mode=updinfo` with the source credentials on every
`track_changed`. Icecast only takes that for non-Ogg streams, so it is skipped for Opus and
Vorbis.

The Listener can play the Icecast mount instead of Snapcast. Lyrics are timed against
Spotify's position, so they have to wait for the Icecast lag:

- **Server lag** (measured by the Proxy): Icecast starts each new listener with its
  burst-on-connect backlog, then sends at the live rate. The Proxy connects to its own mount
  as a listener for a few seconds and reads `received − rate × elapsed`, where `rate` is the
  byte rate we are pushing. Divided by `rate`, that is how far behind live a new listener
  starts. It is re-measured on connect and every 10 minutes.
- **Player lag** (measured by the browser): `(now − connectedAt) − audio.currentTime`.
  This is the time the `<audio>` element has spent buffering or stalled since it opened the
  stream.

Lyrics offset = server lag + player lag + the listener's own nudge. The nudge is kept in
`localStorage`.

## Considered Options

- **ffmpeg's `icecast://` output**: rejected. It needs ffmpeg built with libshout, and it
  can't tell us how many bytes we've pushed, which the lag measurement needs.
- **Node's `http.request` for the PUT**: rejected. With no Content-Length it sends chunked
  transfer encoding. We send a raw body, the same as libshout, because that is what Icecast
  is known to accept.
- **Proxying the listener stream through the Proxy**: rejected. Icecast is there so that
  listeners don't need to reach the Pi.
- **Comparing decoded audio for lag**: rejected as too heavy for a Pi. On the test Pi the
  burst arithmetic measured 2.7 s at 192 kbps, which matches Icecast's default 64 KB
  burst.

## Consequences

The image gains `ffmpeg`. If ffmpeg or `pw-record` exits, both are respawned after 2s.
The PUT redials with backoff from 0.5s to 30s. A 401 or 403 is shown as an error and also
retried at the backoff cap. While the server is unreachable, audio is dropped. The browser
plays the mount directly, so an `http://` Icecast URL won't play on an `https://` Listener
page (mixed content). Docker only, like every Audio Output. Applies live on save.
