# OBS scenes for the live

Pages shown in OBS as browser sources, and the script that builds the scene collection. They read the public JSON of the pool site (`https://pool.offchain.media/data.json` and `/history.json`, both served with `Access-Control-Allow-Origin: *`) every 10 s. Nothing here is served by the site.

## Files

| File | Role |
| --- | --- |
| `habillage.html` | Bottom band (time left, pool hashrate, miners, block being mined, block found) and the full-screen block announcement. One single source, reused in every scene. `?demo=1` plays the announcement at load with a « Démonstration » label and never turns the band yellow. Small alerts take the band for 7 s (in the Xbox scene, where there is no band, they come up from the bottom): a machine seen for the first time, a new best share, a block found elsewhere in the network. They read `/live.json` of the site; `alertes: false` in `reglages.js` turns them off, `?alerte=machine`, `record` or `reseau` shows one still for a preview. |
| `capot.html` | « Sous le capot » for video: the block being mined, the latest shares with their hash, then in turn the 80-byte header of one machine and the coinbase. Reads `/live.json` every 2 s. Leaves the top right free for the camera; `?cam=0` uses the whole width. |
| `pilote.html` | Autopilot for the hours with nobody on camera: shows the dashboard, the ranking, « Sous le capot » and the join page in turn. `pilotePages` (list) and `piloteSecondes` in `reglages.js` set the order and the time per page (150 s by default). |
| `chat.local.js`, `Liens chat.txt` | Social Stream Ninja session (chat of Twitch, YouTube and X gathered by the extension on the Mac) and the link of its dock for OBS. Not in Git. `chat.html` shows the official featured overlay of that session (the message clicked in the dock, or every new one with AUTO on in the dock); `make-scenes.js` places one chat frame per scene (`CHAT_AT`, one browser source per frame size, shut down when not shown). No chat on the scenes before the start, phone, dashboard, demonstration and autopilot. |
| `rejoindre.html`, `img/qr-rejoindre.svg` | Join page with a large QR code to `pool.offchain.media/rejoindre` and the Stratum settings. |
| `dashboard.html` | Pool dashboard drawn for video: hashrate curve, miners, reward, odds, best share. |
| `classement.html` | Machine ranking: the 8 best machines by best share, with pseudo, device and hashrate (`?n=` for fewer). |
| `debut.html`, `pause.html` | Countdown before the start, break card. |
| `etiquette.html` | Name tag. `?qui=marius` or `invite1` to `invite4`, `&petit=1` for small frames. |
| `sujet.html` | Yellow card with the topic of the moment, hidden when empty. |
| `invite.html` | « Case invité vide », shown under each guest frame while nobody is connected. |
| `invites.local.json` | VDO.Ninja room name and password, generated once. Not in Git. |
| `Liens invités.txt` | Written by `make-scenes.js`: Marius's link and the 4 guest links. Not in Git, not to be published. |
| `reglages.js` | Names and topic, edited by hand during the live. Pages reload it every 5 s. |
| `make-scenes.js` | Writes `Live 24 h.json`, the scene collection to import in OBS. With `--windows` it adds « Musique (Spotify) », the sound of the Spotify app alone, at a low constant level in every scene but the demonstration. Scenes 23 to 25 (« Sous le capot », « Pilote automatique », « Rejoindre la pool ») come after the demonstration so that the older numbers do not move. |
| `son/alerte.wav` | Sound of the announcement. Not in Git, see below. |

## Install

1. Run `node make-scenes.js` on the computer that runs OBS. The collection stores the absolute path of this folder.
2. In OBS: Scene Collection, Import, pick `Live 24 h.json`, then switch to the « Live 24 h » collection.
3. Open the properties of « Caméra » and « Partage d'écran » once and choose the device and the display. Every scene reuses these 2 sources.
4. Canvas must be 1920x1080.

Scene « Xbox »: the game fills the screen through a USB HDMI capture dongle (MacroSilicon MS2109, seen as « USB Video », USB 2, so 1080p at 30 fps at most). On Windows the source « Xbox » carries the sound; on macOS the sound is the separate source « Son Xbox ». The camera sits on top at the right, with « Infos sous caméra » (`habillage.html?infos=1`, a 480 x 72 strip with the time and the pool hashrate, figures only) under it; both can be moved. « Habillage sans bande » (`habillage.html?bande=0`) plays the block announcement without the bottom band.

OBS on the Windows PC: run `node make-scenes.js --windows --dir=C:/Live24h` (the folder where the pages sit on the PC), with `invites.local.json` next to the script. Capture sources become `dshow_input`, `wasapi_input_capture` and `monitor_capture`; the « Écran » scenes capture a screen of the PC, the second one chosen in OBS.

Scene « Téléphone »: the phone joins as a second camera through the VDO.Ninja link « Téléphone » of `Liens invités.txt`, only when Marius wants to show something. Phone sound is off on both ends (`audiodevice=0`, `noaudio`). Without the phone, the scene shows the empty guest box.

Guest control panel, `regie.html`, opened in OBS as a custom browser dock (`file:///C:/Live24h/regie.html`). Every guest gets the same VDO.Ninja link (`&label` with no value: VDO.Ninja asks for a name). A hidden VDO.Ninja director in the panel watches the room through the IFRAME API (`push-connection`, `push-connection-info` with the label, `view-connection` false on leave); places 1 to 4 go to the guests in order of arrival, the next ones move up when someone leaves, and a guest who comes back under the same name within 2 min gets their place back. Marius's own link and the phone are never placed. Buttons move a guest up or off air. Checked on 2026-12-04 against the real VDO.Ninja in a throwaway room with 3 guests (WebKit), not yet inside OBS; through obs-websocket 5 (`ws://127.0.0.1:4455`, OBS password typed once in the panel, kept in the dock's localStorage) the panel sets the URL of « Invité n », « Étiquette invité n » (`etiquette.html?nom=`) and « Son des invités » (placed guests only). Room name and password come from `salle.local.js`, written by `make-scenes.js` and kept out of Git. Checked on 2026-12-03 in Brave against a fake obs-websocket server (wrong password refused, places applied, state kept after reload); not yet checked inside OBS.

Guests' voices: the guest tiles are muted (`&noaudio`). One audio-only source, « Son des invités » (`&scene&view=` the guest IDs, `&novideo`; without `&scene` VDO.Ninja waits on its « join the room » screen and plays nothing, found on 2026-12-04), sits under every on-air scene (all but « Avant le début », « Pause » and the demo), so a guest stays audible whatever the scene.

Scenes « Invité 1 en grand » to « Invité 4 en grand »: the guest (camera or shared screen) in the main frame, Marius smaller on the right.

Scenes « Écran + 1 invité » to « Écran + 4 invités »: the shared screen with Marius and the guests on the right. Up to 3 guests they stack in one column; with 4, the screen shrinks to 1280x720 and the tiles form 2 rows of 2 plus 1 centered below. Placement checked on 2026-12-03 by rendering the Windows collection.

Announcement music: `reglages.js` sets `musique` (a file in `son/`, `champions.mp3` by default), `musiqueDebut` and `musiqueDuree` in seconds, with a 3 s fade out. The music file is not in the repo: Marius supplies it. If it is missing, `son/alerte.wav` plays instead (checked on 2026-12-03 in Brave).

The block announcement plays by itself when the site reports a block found by the pool, on whatever scene is live, then the band stays yellow with the block number. A block older than 3 minutes when OBS starts is not replayed. The scene « DÉMO bloc trouvé » (last scene) replays the announcement each time it is selected.

## Guests (VDO.Ninja)

Each guest slot has a fixed stream ID: the guest who opens link N appears in « Invité N » in every scene, and gets the slot back after a reconnection. OBS views each guest with `&view=<id>&solo&videobitrate=4000` and sends its audio to the mixer. Marius opens his own link in Chrome with headphones so guests hear him and each other; choosing « OBS Virtual Camera » as camera there lets guests see the programme.

To change the room, delete `invites.local.json`, write a new one with `room` and `password`, and run `make-scenes.js` again (then re-import the collection and send the new links).

## Sound

`son/alerte.wav` is mixed from a sound pack bought by Marius (`~/Projects/sfx-bank/sources/x9-pack`: Whoosh Short, Hits Boom, Hits Boom 2, Encaissement) and is kept out of Git. Without the file the announcement plays silently. The source « Habillage » sends its audio to the OBS mixer.

## Checked and not checked

- Checked on 2026-12-02: every page against the live site in a Chromium browser, and the placement of the 12 scenes by rebuilding them from the generated JSON.
- Not checked: the import in OBS itself (OBS was not installed), the sound inside OBS, a real block.
- Fonts (Anton, Sora) load from Google Fonts. Offline, the pages fall back to Impact and Helvetica.
- Checked on 2026-12-02: a guest with a fake camera on link 1 reached the « Invité 1 » view link through vdo.ninja (Brave, headless).
- Not checked: guest audio and echo, image quality after a few minutes, VDO.Ninja inside OBS (transparent background or not when the slot is empty).
