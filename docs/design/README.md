# Design mockups

Static, self-contained HTML mockups for web UI surfaces that don't exist yet. `DESIGN.md`
is the visual source of truth; a mockup shows how one new surface applies it. Once the build
matches its mockup and the maintainer has checked them side by side, the mockup is removed.

Each mockup:

- lifts its token values verbatim from `src/web-vue/styles/tokens.css` (the CSS behind
  `DESIGN.md`), and approximates the class names and markup of the components it sits beside
  (`SectionCard`, the Audio Outputs rows, the `.confirm` dialog). The build reuses the real
  components rather than copying the mockup's CSS;
- uses Phosphor icons (ADR-0021) at `fill` weight, as `DESIGN.md` › Icons requires, with the
  bold brand mark as the only exception. They load from the `@phosphor-icons/web` CDN because
  the file is standalone; the build uses `@phosphor-icons/vue`;
- has a dark scaffolding bar at the top with placement, theme and state toggles. The bar
  isn't part of the design. States can be deep-linked with the URL hash, for example
  `#placement=standalone&theme=dark&state=pin`. Add `&chrome=0` to hide the bar for screenshots.

Open a mockup straight from disk in a browser; it needs no build.

## Mockups

| File | Surface | Issue |
| --- | --- | --- |
| [`bluetooth-mockup.html`](bluetooth-mockup.html) | Bluetooth section: a card below Audio Outputs (Docker) and a block below the PipeWire output-device dropdown on Settings › Soloist (standalone) | #120 |
| [`icecast-output-mockup.html`](icecast-output-mockup.html) | Icecast row in Audio Outputs: push to an external Icecast server (host, port, mount, source credentials, encoding, stream details) | — |
| [`listener-source-mockup.html`](listener-source-mockup.html) | Settings › Listener audio source (Snapcast or Icecast) and the /listen lyrics-timing control for Icecast | — |
