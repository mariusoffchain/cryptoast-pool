#!/usr/bin/env node
// Builds the OBS scene collection for the live: node make-scenes.js [--windows] [--dir=folder] [output.json]
// The collection points at the pages of this folder by absolute path, so run it on the computer that runs OBS.
// --windows: OBS runs on the Windows PC. Capture sources use the Windows ids, and the « Écran » scenes
// capture a screen of the PC (the second one, chosen in OBS).
// Canvas 1920x1080. Format checked against a collection saved by OBS 32.1.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { randomUUID } = require('crypto');

const DIR = __dirname;
const WIN = process.argv.includes('--windows');
const OUT = process.argv.slice(2).find(a => !a.startsWith('--')) || path.join(DIR, 'Live 24 h.json');
const W = 1920, H = 1080, VER = 536936450;
// --dir=C:/Live24h: folder where the pages will sit on the computer that runs OBS, when it is not this one.
const dirArg = process.argv.find(a => a.startsWith('--dir='));
const BASE = (dirArg ? dirArg.slice(6) : DIR).replace(/\\/g, '/').replace(/\/$/, '');
const page = (file, query) => 'file://' + (BASE.startsWith('/') ? '' : '/') + encodeURI(BASE) + '/' + file + (query ? '?' + query : '');

// Guests join through VDO.Ninja. invites.local.json holds the room name and password (kept out of Git).
// Each guest slot has a fixed stream ID, so « Invité 1 » always shows whoever opens link 1.
let vdo = null;
try { vdo = JSON.parse(fs.readFileSync(path.join(DIR, 'invites.local.json'), 'utf8')); } catch (e) { /* no room yet: slots show the placeholder */ }
const VDO = 'https://vdo.ninja/';
const enc = encodeURIComponent;
const vdoBase = () => '?room=' + enc(vdo.room) + '&password=' + enc(vdo.password);
const guestId = n => vdo.room + 'i' + n;
// quality=0 asks the guest's browser for 1080p; OBS pulls each guest alone at up to 8 Mb/s.
// One link for every guest: VDO.Ninja asks for a name, and regie.html places the guests in order of arrival.
const commonGuestLink = () => VDO + vdoBase() + '&quality=0&label';
const hostLink = () => VDO + vdoBase() + '&push=' + vdo.room + 'm' + '&label=' + enc('Marius');
const viewLink = n => VDO + vdoBase() + '&view=' + guestId(n) + '&solo&noaudio&videobitrate=8000';
// Guests' voices come from one audio-only source placed in every on-air scene, so a guest stays audible
// on a scene where his tile is not shown (Xbox, dashboard, another guest in the main frame…).
// &scene: without it VDO.Ninja shows its « join the room » screen and plays nothing.
const guestsAudioLink = () => VDO + vdoBase() + '&scene&view=' + [1, 2, 3, 4].map(guestId).join(',') + '&novideo';
// Phone as a second camera, only when Marius wants to show something. Its sound stays off: the voice goes through the main mic.
const phoneLink = () => VDO + vdoBase() + '&push=' + vdo.room + 'tel' + '&quality=0&audiodevice=0&label=' + enc('Téléphone');
const phoneView = () => VDO + vdoBase() + '&view=' + vdo.room + 'tel' + '&solo&noaudio&videobitrate=8000';

const sources = [];
const byName = {};
function source(name, id, settings, extra) {
  const s = Object.assign({
    prev_ver: VER, name, uuid: randomUUID(), id, versioned_id: id === 'color_source' ? 'color_source_v3' : id, settings,
    mixers: 255, sync: 0, flags: 0, volume: 1.0, balance: 0.5, enabled: true, muted: false,
    'push-to-mute': false, 'push-to-mute-delay': 0, 'push-to-talk': false, 'push-to-talk-delay': 0,
    hotkeys: {}, deinterlace_mode: 0, deinterlace_field_order: 0, monitoring_type: 0, private_settings: {},
  }, extra || {});
  sources.push(s); byName[name] = s;
  return s;
}
// css: '' matters: without it OBS injects a stylesheet that makes every page background transparent
const browser = (name, url, w, h, opt) => source(name, 'browser_source', Object.assign({ url, width: w, height: h, css: '', reroute_audio: false, restart_when_active: false, shutdown: false }, opt || {}));

const VIDEO = WIN ? 'dshow_input' : 'macos-avcapture';
source('Caméra', VIDEO, {}, { muted: true });
if (WIN) {
  source('Partage d\'écran', 'monitor_capture', { capture_cursor: true }, { muted: true });
} else {
  source('Partage d\'écran', 'screen_capture', { type: 0, show_cursor: true }, { muted: true });
}
// Xbox through a USB HDMI capture dongle (« USB Video »). On Windows the video device carries the sound,
// on macOS the sound is a separate audio input.
source('Xbox', VIDEO, WIN ? {} : { device_name: 'USB Video' }, { muted: !WIN });
if (!WIN) source('Son Xbox', 'coreaudio_input_capture', {});
source('Fond', 'color_source', { color: 4279571733, width: W, height: H });
source('Logo', 'image_source', { file: BASE + '/img/logo.png' });
browser('Habillage', page('habillage.html'), W, H, { reroute_audio: true });
browser('Habillage sans bande', page('habillage.html', 'bande=0'), W, H, { reroute_audio: true });
browser('Infos sous caméra', page('habillage.html', 'infos=1'), 480, 72);
browser('Démonstration bloc trouvé', page('habillage.html', 'demo=1'), W, H, { reroute_audio: true, restart_when_active: true });
browser('Page avant le début', page('debut.html'), W, H);
browser('Page pause', page('pause.html'), W, H);
browser('Page dashboard', page('dashboard.html'), W, H);
browser('Page classement', page('classement.html'), W, H);
browser('Page sous le capot', page('capot.html'), W, H);
browser('Page pilote automatique', page('pilote.html'), W, H);
browser('Page rejoindre', page('rejoindre.html'), W, H);
// Background music from the Spotify app (a playlist cleared for streaming, autoplay off), at a constant low level.
// On the PC only: OBS captures the sound of Spotify.exe alone, so no other sound of the computer goes on air.
if (WIN) source('Musique (Spotify)', 'wasapi_process_output_capture', { window: ':Chrome_WidgetWin_0:Spotify.exe', priority: 2 }, { volume: 0.18 });
browser('Case invité vide', page('invite.html'), 1280, 720);
browser('Téléphone', vdo ? phoneView() : page('invite.html'), W, H);
browser('Sujet du moment', page('sujet.html'), 408, 242);
browser('Étiquette Marius', page('etiquette.html', 'qui=marius'), 900, 60);
browser('Étiquette Marius (petite)', page('etiquette.html', 'qui=marius&petit=1'), 900, 60);
for (let n = 1; n <= 4; n++) {
  browser('Invité ' + n, vdo ? viewLink(n) : page('invite.html', 'n=' + n), 1280, 720);
  browser('Étiquette invité ' + n, page('etiquette.html', 'qui=invite' + n), 900, 60);
  browser('Étiquette invité ' + n + ' (petite)', page('etiquette.html', 'qui=invite' + n + '&petit=1'), 900, 60);
}

if (vdo) browser('Son des invités', guestsAudioLink(), 320, 180, { reroute_audio: true });

// Chat on screen, per scene: [x, y, width, height, text zoom]. The message sits at the bottom of its frame.
// Every scene has a chat frame, where the scene leaves room (asked by Marius on 2026-12-04).
const colonne = [1488, 720, 408, 240, 0.85];
const CHAT_AT = {
  'Avant le début': [80, 760, 1000, 200, 1],
  'Téléphone': [40, 500, 560, 440, 1],
  'Dashboard': [730, 50, 560, 260, 1],
  'DÉMO bloc trouvé': [36, 520, 700, 350, 1],
  // the autopilot pages all leave the bottom right free (the camera place of their scenes)
  'Pilote automatique': [1420, 660, 460, 300, 1],
  'Plein écran': [36, 520, 700, 350, 1],
  'Écran + caméra': colonne,
  // the column above the camera is 177 px wide, too narrow to read: the chat sits on the corner of the screen
  'Écran en grand': [1240, 540, 480, 236, 0.9],
  'Xbox': [1416, 378, 480, 330, 0.9],
  'Classement': [1468, 720, 408, 240, 0.85],
  'Moi + 1 invité': [40, 430, 640, 360, 1],
  'Moi + 2 invités': [40, 430, 576, 360, 0.95],
  'Moi + 3 invités': [160, 120, 640, 290, 0.9],
  'Moi + 4 invités': [40, 170, 576, 240, 0.85],
  'Invité 1 en grand': colonne, 'Invité 2 en grand': colonne, 'Invité 3 en grand': colonne, 'Invité 4 en grand': colonne,
  'Écran + 1 invité': [40, 560, 700, 320, 1], 'Écran + 2 invités': [40, 560, 700, 320, 1], 'Écran + 3 invités': [40, 560, 700, 320, 1],
  'Écran + 4 invités': [40, 520, 700, 320, 1],
  'Pause': [36, 560, 800, 380, 1],
  'Sous le capot': [1468, 720, 408, 240, 0.85],
  'Rejoindre la pool': [1100, 700, 620, 260, 1],
};
const chatSource = ([, , w, h, zoom]) => {
  const name = 'Chat à l\'écran ' + w + 'x' + h;
  // shut down when not shown: only the chat of the scene on air keeps a connection
  if (!byName[name]) browser(name, page('chat.html', 'zoom=' + zoom), w, h, { shutdown: true });
  return name;
};
const sceneOrder = [];
// box: [x, y] places the source at its own size, [x, y, w, h] fits it in a frame.
// mode 'cover' fills the frame and crops what sticks out (cameras), 'fit' shows everything (screen share).
const OFF_AIR = ['Avant le début', 'Pause', 'DÉMO bloc trouvé'];
function scene(title, items) {
  if (vdo && !OFF_AIR.includes(title)) items = [['Son des invités', [0, 0, 2, 2], 'stretch'], ...items];
  if (WIN && title !== 'DÉMO bloc trouvé') items = [['Musique (Spotify)', [0, 0]], ...items];
  // the chat goes under the overlay, so that the band and its alerts stay on top
  if (CHAT_AT[title]) {
    const at = CHAT_AT[title], top = items.length - 1;
    items = [...items.slice(0, top), [chatSource(at), [at[0], at[1]]], ...items.slice(top)];
  }
  const name = String(sceneOrder.length + 1).padStart(2, '0') + ' ' + title;
  items = items.flatMap(it => Array.isArray(it[0]) ? it : [it]);
  let id = 0;
  const list = items.map(([src, box, mode]) => {
    const [x, y, w, h] = box;
    const framed = w != null;
    return {
      name: src, source_uuid: byName[src].uuid, visible: true, locked: src !== 'Caméra' && src !== 'Partage d\'écran' && src !== 'Xbox' && src !== 'Téléphone' && src !== 'Infos sous caméra' && !/^Invité \d$/.test(src),
      rot: 0.0, scale_ref: { x: W, y: H }, align: 5,
      bounds_type: framed ? (mode === 'fit' ? 2 : mode === 'stretch' ? 1 : 3) : 0, bounds_align: 0, bounds_crop: framed && mode !== 'fit' && mode !== 'stretch',
      crop_left: 0, crop_top: 0, crop_right: 0, crop_bottom: 0, id: ++id, group_item_backup: false,
      pos: { x, y }, pos_rel: { x: (2 * x - W) / H, y: (2 * y - H) / H },
      scale: { x: 1.0, y: 1.0 }, scale_rel: { x: 1.0, y: 1.0 },
      bounds: { x: framed ? w : 0, y: framed ? h : 0 }, bounds_rel: { x: framed ? 2 * w / H : 0, y: framed ? 2 * h / H : 0 },
      scale_filter: 'disable', blend_method: 'default', blend_type: 'normal',
      show_transition: { duration: 0 }, hide_transition: { duration: 0 }, private_settings: {},
    };
  });
  source(name, 'scene', { id_counter: id, custom_size: false, items: list }, { mixers: 0, hotkeys: { 'OBSBasic.SelectScene': [] }, canvas_uuid: '6c69626f-6273-4c00-9d88-c5136d61696e' });
  sceneOrder.push({ name });
}
const tag = (who, x, y, h, small) => ['Étiquette ' + who + (small ? ' (petite)' : ''), [x, y + h - 60]];
const habillage = ['Habillage', [0, 0]];
const fond = ['Fond', [0, 0]];
const cam = (x, y, w, h) => ['Caméra', [x, y, w, h], 'cover'];
const guest = (n, x, y, w, h) => [['Case invité vide', [x, y, w, h], 'cover'], ['Invité ' + n, [x, y, w, h], 'cover']];
const screen = (x, y, w, h) => ['Partage d\'écran', [x, y, w, h], 'fit'];

// items are listed from the bottom layer to the top one
scene('Avant le début', [['Page avant le début', [0, 0]], habillage]);
scene('Plein écran', [cam(0, 0, W, H), ['Étiquette Marius', [36, 888]], habillage]);
scene('Écran + caméra', [fond, screen(24, 83, 1440, 810), cam(1488, 83, 408, 544), tag('Marius', 1488, 83, 544, true), ['Sujet du moment', [1488, 651]], habillage]);
scene('Écran en grand', [fond, screen(0, 0, 1735, 976), ['Logo', [1779, 40, 96, 96], 'stretch'], cam(1735, 791, 185, 185), habillage]);
// Xbox: the game fills the screen, the camera sits on top at the right with the band figures under it.
// Both can be moved in OBS. The announcement still plays over everything.
scene('Xbox', [fond, ['Xbox', [0, 0, W, H], 'fit'], ...(WIN ? [] : [['Son Xbox', [0, 0]]]), cam(1416, 24, 480, 270), ['Infos sous caméra', [1416, 294]], ['Habillage sans bande', [0, 0]]]);
scene('Téléphone', [fond, ['Case invité vide', [0, 0, 1735, 976], 'cover'], ['Téléphone', [0, 0, 1735, 976], 'fit'], ['Logo', [1779, 40, 96, 96], 'stretch'], cam(1735, 791, 185, 185), habillage]);
scene('Dashboard', [['Page dashboard', [0, 0]], cam(1340, 676, 500, 264), tag('Marius', 1340, 676, 264, true), habillage]);
scene('Classement', [['Page classement', [0, 0]], cam(1468, 44, 408, 544), tag('Marius', 1468, 44, 544, true), ['Sujet du moment', [1468, 612]], habillage]);
scene('Moi + 1 invité', [fond, cam(24, 108, 924, 760), guest(1, 972, 108, 924, 760), tag('Marius', 24, 108, 760), tag('invité 1', 972, 108, 760), habillage]);
scene('Moi + 2 invités', [fond, cam(24, 108, 608, 760), guest(1, 656, 108, 608, 760), guest(2, 1288, 108, 608, 760),
  tag('Marius', 24, 108, 760), tag('invité 1', 656, 108, 760), tag('invité 2', 1288, 108, 760), habillage]);
scene('Moi + 3 invités', [fond, cam(144, 24, 804, 452), guest(1, 972, 24, 804, 452), guest(2, 144, 500, 804, 452), guest(3, 972, 500, 804, 452),
  tag('Marius', 144, 24, 452), tag('invité 1', 972, 24, 452), tag('invité 2', 144, 500, 452), tag('invité 3', 972, 500, 452), habillage]);
scene('Moi + 4 invités', [fond, cam(24, 134, 608, 342), guest(1, 656, 134, 608, 342), guest(2, 1288, 134, 608, 342), guest(3, 340, 500, 608, 342), guest(4, 972, 500, 608, 342),
  tag('Marius', 24, 134, 342, true), tag('invité 1', 656, 134, 342, true), tag('invité 2', 1288, 134, 342, true), tag('invité 3', 340, 500, 342, true), tag('invité 4', 972, 500, 342, true), habillage]);
// A guest in the main frame (camera or shared screen) with Marius smaller on the side.
for (let n = 1; n <= 4; n++) scene('Invité ' + n + ' en grand', [fond, ['Case invité vide', [24, 83, 1440, 810], 'cover'], ['Invité ' + n, [24, 83, 1440, 810], 'fit'],
  cam(1488, 83, 408, 544), tag('invité ' + n, 24, 83, 810), tag('Marius', 1488, 83, 544, true), ['Sujet du moment', [1488, 651]], habillage]);
// Shared screen with Marius and 1 to 3 guests stacked on the right (16 px between tiles).
const column = (count) => {
  const gap = 16, top = 83, total = 810, h = Math.floor((total - gap * (count - 1)) / count);
  return Array.from({ length: count }, (_, i) => [top + i * (h + gap), i === count - 1 ? total - (count - 1) * (h + gap) : h]);
};
for (let g = 1; g <= 3; g++) {
  const tiles = column(g + 1), items = [fond, screen(24, 83, 1440, 810)], small = g > 1;
  tiles.forEach(([y, h], i) => items.push(i === 0 ? cam(1488, y, 408, h) : guest(i, 1488, y, 408, h)));
  tiles.forEach(([y, h], i) => items.push(tag(i === 0 ? 'Marius' : 'invité ' + i, 1488, y, h, small)));
  scene('Écran + ' + g + ' invité' + (g > 1 ? 's' : ''), [...items, habillage]);
}
// 4 guests: the screen is smaller, Marius and the guests fill 2 rows of 2 on the right, plus 1 centered below.
{
  const items = [fond, screen(24, 128, 1280, 720)], cells = [];
  for (let r = 0; r < 2; r++) for (let c = 0; c < 2; c++) cells.push([1328 + c * 292, 83 + r * 275]);
  cells.push([1474, 633]);
  cells.slice(0, 5).forEach(([x, y], i) => items.push(i === 0 ? cam(x, y, 276, 259) : guest(i, x, y, 276, 259)));
  cells.slice(0, 5).forEach(([x, y], i) => items.push(tag(i === 0 ? 'Marius' : 'invité ' + i, x, y, 259, true)));
  scene('Écran + 4 invités', [...items, habillage]);
}
scene('Pause', [['Page pause', [0, 0]], habillage]);
scene('DÉMO bloc trouvé', [cam(0, 0, W, H), ['Démonstration bloc trouvé', [0, 0]]]);
// Added on 2026-12-04, after the demonstration so that the existing numbers stay the same.
scene('Sous le capot', [['Page sous le capot', [0, 0]], cam(1468, 44, 408, 544), tag('Marius', 1468, 44, 544, true), ['Sujet du moment', [1468, 612]], habillage]);
scene('Pilote automatique', [['Page pilote automatique', [0, 0]], habillage]);
scene('Rejoindre la pool', [['Page rejoindre', [0, 0]], cam(1735, 791, 185, 185), habillage]);

const collection = {
  // On the PC the name carries the build time, so the collection loaded in OBS can be told apart from an older one.
  name: WIN ? 'Live 24 h ' + new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date()).replace(' ', ' à ').replace(':', ' h ') : 'Live 24 h',
  sources, groups: [], scene_order: sceneOrder,
  current_scene: sceneOrder[0].name, current_program_scene: sceneOrder[0].name,
  canvases: [], current_transition: 'Fade', transition_duration: 300, transitions: [],
  quick_transitions: [
    { name: 'Cut', duration: 300, hotkeys: [], id: 1, fade_to_black: false },
    { name: 'Fade', duration: 300, hotkeys: [], id: 2, fade_to_black: false },
  ],
  saved_projectors: [], preview_locked: false, scaling_enabled: false, scaling_level: 0, scaling_off_x: 0.0, scaling_off_y: 0.0,
  'virtual-camera': { type2: 3 }, modules: {}, resolution: { x: W, y: H }, version: 2,
};

// On the PC, the collection brings its own microphone: the default recording device of Windows. Without it
// an imported collection has no microphone until one is picked in Settings → Audio.
if (WIN) collection.AuxAudioDevice1 = {
  prev_ver: VER, name: 'Mic/Aux', uuid: randomUUID(), id: 'wasapi_input_capture', versioned_id: 'wasapi_input_capture',
  settings: { device_id: 'default' }, mixers: 255, sync: 0, flags: 0, volume: 1.0, balance: 0.5, enabled: true, muted: false,
  'push-to-mute': false, 'push-to-mute-delay': 0, 'push-to-talk': false, 'push-to-talk-delay': 0,
  hotkeys: {}, deinterlace_mode: 0, deinterlace_field_order: 0, monitoring_type: 0, private_settings: {},
};
// Keeps the microphone already chosen in OBS on this Mac, when a previous collection has one.
if (!WIN) try {
  const dir = path.join(os.homedir(), 'Library', 'Application Support', 'obs-studio', 'basic', 'scenes');
  for (const f of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
    const old = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (old.AuxAudioDevice1 && old.name !== collection.name) { collection.AuxAudioDevice1 = Object.assign({}, old.AuxAudioDevice1, { uuid: randomUUID() }); break; }
  }
} catch (e) { /* no OBS profile on this computer yet */ }

fs.writeFileSync(OUT, JSON.stringify(collection, null, 2));

if (vdo) {
  // Room name and password for the guest control panel (regie.html). Kept out of Git like invites.local.json.
  fs.writeFileSync(path.join(DIR, 'salle.local.js'), 'window.SALLE = ' + JSON.stringify({ room: vdo.room, password: vdo.password }) + ';\n', { mode: 0o600 });
  const lines = ['Liens VDO.Ninja du live 24 h. Ne pas publier : ils donnent accès aux cases d\'invités.', '',
    'Ton lien (à ouvrir dans Chrome, avec ton casque) :', hostLink(), '',
    'Téléphone comme 2e caméra (à ouvrir sur le téléphone, puis passer sur la caméra arrière) :', phoneLink(), '',
    ];
  lines.push('Lien unique pour tous les invités (chacun tape son nom en arrivant ; la régie, ouverte dans OBS, les place dans l\'ordre d\'arrivée) :', commonGuestLink(), '');
  fs.writeFileSync(path.join(DIR, 'Liens invités.txt'), lines.join('\n'), { mode: 0o600 });
}
console.log(OUT + ' : ' + sceneOrder.length + ' scènes, ' + (sources.length - sceneOrder.length) + ' sources' + (collection.AuxAudioDevice1 ? ', micro repris de la collection existante' : ''));
