# OBS scenes for the live

Pages shown in OBS as browser sources, and the script that builds the scene collection. They read the public JSON of the pool site (`https://pool.offchain.media/data.json` and `/history.json`, both served with `Access-Control-Allow-Origin: *`) every 10 s. Nothing here is served by the site.

## Files

| File | Role |
| --- | --- |
| `habillage.html` | Bottom band (time left, pool hashrate, miners, block being mined, block found) and the full-screen block announcement. One single source, reused in every scene. `?demo=1` plays the announcement at load with a « Démonstration » label and never turns the band yellow. |
| `dashboard.html` | Pool dashboard drawn for video: hashrate curve, miners, reward, odds, best share. |
| `debut.html`, `pause.html` | Countdown before the start, break card. |
| `etiquette.html` | Name tag. `?qui=marius` or `invite1` to `invite4`, `&petit=1` for small frames. |
| `sujet.html` | Yellow card with the topic of the moment, hidden when empty. |
| `invite.html` | Placeholder shown in a guest frame until a real feed replaces it. |
| `reglages.js` | Names and topic, edited by hand during the live. Pages reload it every 5 s. |
| `make-scenes.js` | Writes `Live 24 h.json`, the scene collection to import in OBS. |
| `son/alerte.wav` | Sound of the announcement. Not in Git, see below. |

## Install

1. Run `node make-scenes.js` on the computer that runs OBS. The collection stores the absolute path of this folder.
2. In OBS: Scene Collection, Import, pick `Live 24 h.json`, then switch to the « Live 24 h » collection.
3. Open the properties of « Caméra » and « Partage d'écran » once and choose the device and the display. Every scene reuses these 2 sources.
4. Canvas must be 1920x1080.

The block announcement plays by itself when the site reports a block found by the pool, on whatever scene is live, then the band stays yellow with the block number. A block older than 3 minutes when OBS starts is not replayed. The scene « 12 DÉMO bloc trouvé » replays the announcement each time it is selected.

## Sound

`son/alerte.wav` is mixed from a sound pack bought by Marius (`~/Projects/sfx-bank/sources/x9-pack`: Whoosh Short, Hits Boom, Hits Boom 2, Encaissement) and is kept out of Git. Without the file the announcement plays silently. The source « Habillage » sends its audio to the OBS mixer.

## Checked and not checked

- Checked on 2026-12-02: every page against the live site in a Chromium browser, and the placement of the 12 scenes by rebuilding them from the generated JSON.
- Not checked: the import in OBS itself (OBS was not installed), the sound inside OBS, a real block.
- Fonts (Anton, Sora) load from Google Fonts. Offline, the pages fall back to Impact and Helvetica.
- Guest frames show a placeholder. How guests join is not decided.
