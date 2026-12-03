# Changelog

## [2.5.0](https://github.com/applied-chaos/encore/compare/v2.4.0...v2.5.0) (2026-12-03)


### Features

* let the Listener play Icecast from a different URL than Soloist publishes to ([2ef9f29](https://github.com/applied-chaos/encore/commit/2ef9f29013cdbf76686df0fee152f6bb0f2d8050))
* separate Icecast listen URL for the Listener ([8a4af63](https://github.com/applied-chaos/encore/commit/8a4af63db9f3b6490c6580560abf0e7a129b9b1f))

## [2.4.0](https://github.com/applied-chaos/encore/compare/v2.3.1...v2.4.0) (2026-12-03)


### Features

* Bluetooth speakers and Icecast streaming ([a324548](https://github.com/applied-chaos/encore/commit/a324548d1e4028165546a337f36025e699d1880b))
* cancel an in-progress Bluetooth Pairing ([#123](https://github.com/applied-chaos/encore/issues/123)) ([6668460](https://github.com/applied-chaos/encore/commit/666846097bc4d69f9830bebe189a16a4e88d0f8a))
* **docker:** expose host-connected Bluetooth speakers as Audio Outputs (A2DP only) ([e12c895](https://github.com/applied-chaos/encore/commit/e12c895a1848e415e5a43471bdd9bca3bc576678))
* list paired Bluetooth audio devices from the host's BlueZ ([#122](https://github.com/applied-chaos/encore/issues/122)) ([d58d443](https://github.com/applied-chaos/encore/commit/d58d4436dfe37209d2a9de5341e003c639904148))
* PIN, passkey and confirmation prompts for Bluetooth Pairing ([#125](https://github.com/applied-chaos/encore/issues/125)) ([d59fdbf](https://github.com/applied-chaos/encore/commit/d59fdbf8e4309a4ad4296f675938cd9d1a0fcd0a))
* reconnect selected Bluetooth outputs in the background and show their status ([#124](https://github.com/applied-chaos/encore/issues/124)) ([96b5608](https://github.com/applied-chaos/encore/commit/96b5608d52395eccdf19fd43b58da2b26773b532))
* scan, Just Works Bluetooth Pairing, connect and forget ([#123](https://github.com/applied-chaos/encore/issues/123)) ([b8e81ef](https://github.com/applied-chaos/encore/commit/b8e81ef28626c52990003795244c1e9e0e94ee24))
* **standalone:** go silent instead of falling back when the chosen output device drops out ([5b26b8f](https://github.com/applied-chaos/encore/commit/5b26b8f96eae87df3b59a875aa65dffa888c962e))
* stream to an external Icecast server and let the Listener play it ([7b90f99](https://github.com/applied-chaos/encore/commit/7b90f99e796230bad91aa4eb09c44f09a9d06858))
* **web:** show disconnected Bluetooth outputs and the multi-output warning per the mockup ([449a7e6](https://github.com/applied-chaos/encore/commit/449a7e6b5a763957c33e76e3e732e088e6ecf26e))


### Bug Fixes

* **docker:** disable WirePlumber seat monitoring so Bluetooth audio starts headless ([0fd46bb](https://github.com/applied-chaos/encore/commit/0fd46bb6a6f2a8ed454a9ae1d98473d7901a526e))
* hold manual Bluetooth disconnects, make pairing cancel and scan stop stick ([#123](https://github.com/applied-chaos/encore/issues/123), [#124](https://github.com/applied-chaos/encore/issues/124), [#121](https://github.com/applied-chaos/encore/issues/121), [#125](https://github.com/applied-chaos/encore/issues/125)) ([a2b0e32](https://github.com/applied-chaos/encore/commit/a2b0e32eb990b7fbe06b47c1389f1ece73502ad2))
* import PhInfo in the Bluetooth section so the pairing hint icon renders ([#123](https://github.com/applied-chaos/encore/issues/123)) ([13fe909](https://github.com/applied-chaos/encore/commit/13fe90968aa61e5480beb3a0bb53d81126bb6907))
* keep the pinned standalone stream alive while its sink is gone ([#121](https://github.com/applied-chaos/encore/issues/121)) ([969fcad](https://github.com/applied-chaos/encore/commit/969fcadc8668ba178cb7dd60d457d87b90721056))
* list only A2DP sink devices, per ADR-0033 scope ([c90bb07](https://github.com/applied-chaos/encore/commit/c90bb073752a315cd261415743c693f0b73b2304))
* list speakers in a Bluetooth scan before they advertise A2DP ([aa06b2a](https://github.com/applied-chaos/encore/commit/aa06b2ace42c5c0cbcb99c04a1b5d157a153ea11))
* live Bluetooth status and sink refresh; share Bluetooth types and MAC parsing ([#123](https://github.com/applied-chaos/encore/issues/123), [#124](https://github.com/applied-chaos/encore/issues/124)) ([666b102](https://github.com/applied-chaos/encore/commit/666b102460b36a131228770839210d13e6b7e95e))
* match Bluetooth status UI to the approved mockup in light and dark ([7fcaa8b](https://github.com/applied-chaos/encore/commit/7fcaa8b50d76540906777e89cd137f8b9d80e44e))
* settle a superseded Bluetooth prompt before starting the next ([#125](https://github.com/applied-chaos/encore/issues/125)) ([fb4f424](https://github.com/applied-chaos/encore/commit/fb4f424ad71399c8086e8f337859180ea8f7ecb1))
* **web:** give the Delay field the mockup's 160px width (a number input sizes itself from max) ([a986dc0](https://github.com/applied-chaos/encore/commit/a986dc048b97f3c23e0d8da73e3204fbf54d7bed))
* **web:** tidy the Bluetooth section's errors, empty states and guidance ([0c4b1a2](https://github.com/applied-chaos/encore/commit/0c4b1a2f3ada3166c3bfcdf9011358701bf9d49a))
* **web:** use the filled bluetooth-connected icon for connected speakers ([a3951c4](https://github.com/applied-chaos/encore/commit/a3951c4f54068698a02691cb70a20fa2512f1ce8))

## [2.3.1](https://github.com/applied-chaos/encore/compare/v2.3.0...v2.3.1) (2026-11-12)


### Bug Fixes

* **ci:** mirror images to ghcr.io/mintopia/encore with personal PAT ([aa26ce9](https://github.com/applied-chaos/encore/commit/aa26ce97ee12a1694fb69da155f415315840eaea))
* **ci:** mirror images to ghcr.io/mintopia/encore with personal PAT in its own docker config ([7f86254](https://github.com/applied-chaos/encore/commit/7f86254fe3b324a106a3fabaa5ac02a68d3136f4))
* **ci:** push images with GITHUB_TOKEN, mirror to mintopia namespace best-effort ([6c98d70](https://github.com/applied-chaos/encore/commit/6c98d7096cd09fb773c50e192632e05319ea1a86))
* **docs:** full-width footer divider, drop rule above disclaimer ([8a58169](https://github.com/applied-chaos/encore/commit/8a581693010e949d79df20a13e0b82fb6bdf820b))
* publish from applied-chaos/encore ([a66977c](https://github.com/applied-chaos/encore/commit/a66977c64ee1ec29ede652b1701c02d1e7c9a6fc))
* publish npm and images from applied-chaos/encore ([46d8a7c](https://github.com/applied-chaos/encore/commit/46d8a7c17e2ca9a6accfad5bcfd51707f429e4b5))

## [2.3.0](https://github.com/applied-chaos/encore/compare/v2.2.0...v2.3.0) (2026-11-12)


### Features

* Applied Entropy branding in console and docs footers ([9665642](https://github.com/applied-chaos/encore/commit/9665642c0c6a5bf587172ac7d375acc8f99e7f98))

## [2.2.0](https://github.com/mintopia/encore/compare/v2.1.1...v2.2.0) (2026-10-17)


### Features

* admin-set Listener accent colour with picker and listener link ([#106](https://github.com/mintopia/encore/issues/106)) ([2053064](https://github.com/mintopia/encore/commit/205306437f772dcc578f10b73ec0c67a31395e4a))
* clean-room Snapcast client with Start/Stop on /listen ([#99](https://github.com/mintopia/encore/issues/99)) ([5e0b4f6](https://github.com/mintopia/encore/commit/5e0b4f62e169a825d658b6ba1a790affb7b07cd4))
* custom Listener display name and Settings &gt; Listener section ([#105](https://github.com/mintopia/encore/issues/105)) ([505c18b](https://github.com/mintopia/encore/commit/505c18b99dbf2e19ae67918a66a3c31a8d92c73e))
* graceful idle/reconnecting/pre-Start states and theme toggle on /listen ([#103](https://github.com/mintopia/encore/issues/103)) ([c2405ef](https://github.com/mintopia/encore/commit/c2405ef8b8ed8a6e5b769b98979bf42e3bf09b5d))
* IP-named sticky Listener identity and scoped Own Volume via proxied /jsonrpc ([#101](https://github.com/mintopia/encore/issues/101)) ([2728131](https://github.com/mintopia/encore/commit/27281315eb9d36de371c16bf37130d27d6ba4eae))
* live now-playing metadata on /listen ([#98](https://github.com/mintopia/encore/issues/98)) ([bc74e11](https://github.com/mintopia/encore/commit/bc74e11b247212c23e556ed8c68701fecb245932))
* public Listener page at /listen with admin theming ([d3da766](https://github.com/mintopia/encore/commit/d3da766d222fa292c6afd93d36cc37abeaa2b7bd))
* read-only queue and inline lyrics on /listen ([#102](https://github.com/mintopia/encore/issues/102)) ([867f73b](https://github.com/mintopia/encore/commit/867f73bc462e220a4503595a52ebf9962943da97))
* redesign /listen as an immersive two-column desktop player ([#104](https://github.com/mintopia/encore/issues/104)) ([656d36c](https://github.com/mintopia/encore/commit/656d36cfeeef49ec1ca335af51a5f29e30c73f4b))
* Settings QR + link and hamburger 'Public listen' entry ([#100](https://github.com/mintopia/encore/issues/100)) ([31516fc](https://github.com/mintopia/encore/commit/31516fc56131150a37366e5716d99120491f038f))
* snapcast.listener flag and gated /listen page shell ([#97](https://github.com/mintopia/encore/issues/97)) ([985db35](https://github.com/mintopia/encore/commit/985db355411c1e570630d8bc509603275df3574d))


### Bug Fixes

* accent ink luminance threshold, stable HSL sliders, copy fallback ([#106](https://github.com/mintopia/encore/issues/106)) ([a6e4041](https://github.com/mintopia/encore/commit/a6e4041b732899dbdf6630653f3cc9e7e7cd5adf))
* align Listener and accent settings with the approved mockup ([32c1fb2](https://github.com/mintopia/encore/commit/32c1fb294d790c45d51154f2fbbada3309cfa25b))
* handle long track, artist and album names on the Listener ([de1fa94](https://github.com/mintopia/encore/commit/de1fa94718b516da563696d4c218d4325004ea72))
* load libflac after FLAC_SCRIPT_LOCATION is set so the wasm resolves ([#99](https://github.com/mintopia/encore/issues/99)) ([7eab834](https://github.com/mintopia/encore/commit/7eab834fa98c321c901b8fd802a74790a865ad48))
* Phosphor theme icons, reuse AudioContext on stream retry, correct theme comment ([#103](https://github.com/mintopia/encore/issues/103)) ([f479efd](https://github.com/mintopia/encore/commit/f479efdc38b196531eff23b531d47933e888745f))
* point footer credit link to pimusic.stream ([9bdb0e2](https://github.com/mintopia/encore/commit/9bdb0e2981ec227e7d8bb542e341841691c90ead))
* tint Listener dark mode and live indicator from the accent ([3f92bf0](https://github.com/mintopia/encore/commit/3f92bf0b5a193ced541fd9d7ce4609cf36fbc643))

## [2.1.1](https://github.com/mintopia/encore/compare/v2.1.0...v2.1.1) (2026-10-12)


### Bug Fixes

* address whole-repo audit findings ([5ad23b5](https://github.com/mintopia/encore/commit/5ad23b5d29d8c9bfc93097d8f3727b6cfa1800c4))
* **audio:** start hardware sinks at full volume ([3ba7333](https://github.com/mintopia/encore/commit/3ba7333b46204d610001a832b5d92db0c763c287))
* **docker:** quiet headless PipeWire errors and enable realtime audio ([e3c41c6](https://github.com/mintopia/encore/commit/e3c41c6d2ae537f54327599290d326110c33799c))
* full-volume outputs, quiet startup, audit fixes, and dependency updates ([b0cff40](https://github.com/mintopia/encore/commit/b0cff404bfa12ea1019489de5234f748047095c4))
* **proxy:** only dial Soloist while it is running ([e28f7e6](https://github.com/mintopia/encore/commit/e28f7e6ceeb6569b9ee2da6925037456fe3932a5))

## [2.1.0](https://github.com/mintopia/encore/compare/v2.0.1...v2.1.0) (2026-10-11)


### Features

* rebrand to Encore, add docs site, external Snapcast and port 80 default ([18c7f16](https://github.com/mintopia/encore/commit/18c7f1659d638400b3238f56cfa2ab967792641c))
