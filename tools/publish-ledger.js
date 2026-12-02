#!/usr/bin/env node
/**
 * Publication du registre après le live (adresses tronquées), à partir des exports de la pool.
 *
 *   node tools/publish-ledger.js [--exports DB/reward] [--out <exports>/public] [--force]
 *
 * Lit totals.json, ledger.csv, current.json et blocks/*.hex.json, puis écrit dans --out :
 *   registre.json, registre.csv      registre par adresse tronquée (poids, part en %), empreinte SHA-256 du registre complet
 *   repartition-finale.json          dernière répartition calculée par la pool (sorties tronquées)
 *   blocs.json                       blocs soumis avec succès et sorties de leur coinbase (tronquées), hauteur et hash à vérifier sur un explorateur
 *   README.txt                       explication en français et méthode de vérification
 *
 * L'empreinte est recalculée depuis totals.json exactement comme la pool (`adresse:poids\n`, adresses triées) et comparée
 * à celle écrite par la pool : en cas d'écart, rien n'est publié et le script sort en erreur.
 * Le dossier --out est servi par l'agrégateur sous /exports/<fichier> une fois copié sur le VPS (conteneur link, toutes les 5 min).
 * Refuse de publier tant que la fenêtre du live n'est pas fermée, sauf --force.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const flag = name => args.includes(name);
const exportsDir = path.resolve(opt('--exports', 'DB/reward'));
const outDir = path.resolve(opt('--out', path.join(exportsDir, 'public')));
const force = flag('--force');

const fail = (m) => { console.error(`ERREUR : ${m}`); process.exit(1); };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const truncate = (a) => (!a ? null : a.length <= 12 ? a : `${a.slice(0, 6)}…${a.slice(-4)}`);
const ledgerHash = (totals) => {
  const h = crypto.createHash('sha256');
  for (const t of [...totals].sort((a, b) => (a.address < b.address ? -1 : 1))) h.update(`${t.address}:${t.weight}\n`);
  return h.digest('hex');
};

const totalsFile = path.join(exportsDir, 'totals.json');
const currentFile = path.join(exportsDir, 'current.json');
if (!fs.existsSync(totalsFile)) fail(`${totalsFile} introuvable`);
const totalsDoc = readJson(totalsFile);
const current = fs.existsSync(currentFile) ? readJson(currentFile) : null;

if (current && current.windowEnd && Date.parse(current.windowEnd) > Date.now() && !force) {
  fail(`la fenêtre du live se termine le ${current.windowEnd}, publication refusée avant (ajouter --force pour passer outre)`);
}

const totals = (totalsDoc.totals || []).filter(t => t && typeof t.address === 'string' && Number.isFinite(t.weight));
const recomputed = ledgerHash(totals);
if (totalsDoc.ledgerSha256 && recomputed !== totalsDoc.ledgerSha256) {
  fail(`empreinte recalculée ${recomputed} différente de celle de la pool ${totalsDoc.ledgerSha256} : totals.json altéré ou format changé, rien n'est publié`);
}
const totalWeight = totals.reduce((s, t) => s + t.weight, 0);
const entries = [...totals].sort((a, b) => b.weight - a.weight).map((t, i) => ({
  rank: i + 1,
  address: truncate(t.address),
  weight: t.weight,
  sharePercent: totalWeight > 0 ? Math.round((t.weight / totalWeight) * 10000) / 100 : 0,
}));

// blocs soumis avec succès
const blocksDir = path.join(exportsDir, 'blocks');
const blocks = [];
if (fs.existsSync(blocksDir)) {
  for (const f of fs.readdirSync(blocksDir).filter(n => n.endsWith('.hex.json')).sort()) {
    try {
      const b = readJson(path.join(blocksDir, f));
      const ok = typeof b.response === 'string' ? /success/i.test(b.response) : b.response === null || b.response === undefined;
      blocks.push({
        time: b.time, height: b.height, hash: b.hash, response: b.response, accepted: ok,
        coinbaseOutputs: (b.coinbaseOutputs || []).map(o => ({ address: truncate(o.address), value: o.value })),
        coinbaseTotal: (b.coinbaseOutputs || []).reduce((s, o) => s + (o.value || 0), 0),
      });
    } catch (e) { console.error(`bloc ignoré ${f} : ${e.message}`); }
  }
}

const publishedAt = new Date().toISOString();
const network = current ? current.network : null;
const registre = {
  publishedAt, network,
  ledgerTime: totalsDoc.time, ledgerSha256: recomputed,
  participants: entries.length, totalWeight,
  window: current ? { start: current.windowStart, end: current.windowEnd } : null,
  rule: current ? { minOutputSats: current.minOutput, maxOutputs: current.maxOutputs, fallbackAddress: current.fallbackAddress } : null,
  entries,
  note: 'Adresses tronquées (6 premiers et 4 derniers caractères). L’empreinte SHA-256 porte sur le registre complet, ligne par ligne « adresse:poids » triées par adresse. Chaque participant peut demander sa ligne complète à l’opérateur.',
};
const repartition = current ? {
  time: current.time, mode: current.mode, reason: current.reason, coinbaseValue: current.coinbaseValue,
  participants: current.participants, paidParticipants: current.paidParticipants,
  outputs: (current.outputs || []).map(o => ({ address: truncate(o.address), value: o.value })),
  excluded: (current.excluded || []).map(o => ({ address: truncate(o.address), owed: o.owed ?? o.value, reason: o.reason })),
  ledgerSha256: current.ledgerSha256,
} : null;

fs.mkdirSync(outDir, { recursive: true });
const write = (name, data) => { fs.writeFileSync(path.join(outDir, name), data); console.log(`écrit ${path.join(outDir, name)}`); };
write('registre.json', JSON.stringify(registre, null, 2) + '\n');
write('registre.csv', ['rang,adresse_tronquee,poids,part_pct', ...entries.map(e => `${e.rank},${e.address},${e.weight},${e.sharePercent}`)].join('\n') + '\n');
if (repartition) write('repartition-finale.json', JSON.stringify(repartition, null, 2) + '\n');
write('blocs.json', JSON.stringify({ publishedAt, network, blocks }, null, 2) + '\n');
write('README.txt', `Registre de la pool publique du live Cryptoast 24 h
Publié le ${publishedAt}${network ? ` (réseau ${network})` : ''}

Fichiers
- registre.json et registre.csv : travail accepté par adresse (difficulté cumulée) et part en %, adresses tronquées.
- repartition-finale.json : dernière répartition calculée par la pool (mode, sorties, adresses hors du bloc).
  Les parts sous la part minimale sont regroupées et versées à OpenSats (opensats.org). Les parts au-delà du nombre maximal de sorties sont payées à la main à l'adresse de minage.
- blocs.json : blocs soumis par la pool avec hauteur, hash et sorties de la coinbase. À vérifier sur n'importe quel explorateur.

Vérification
- Empreinte SHA-256 du registre complet : ${recomputed}
  Elle a été affichée en direct sur le dashboard pendant le live. Elle est calculée sur les lignes « adresse:poids » du registre complet, triées par adresse, 1 ligne par adresse, terminée par un saut de ligne.
- Chaque participant peut comparer sa part en % avec ce que la page « Mon adresse » affichait pendant le live. Recalculer l'empreinte demande le registre complet, adresses entières, gardé par l'opérateur (Marius Farashi).
- Si un bloc a été trouvé, la coinbase visible sur l'explorateur doit contenir exactement les sorties listées dans blocs.json.
`);
console.log(`registre : ${entries.length} adresses, poids total ${totalWeight}, empreinte ${recomputed}${blocks.length ? `, ${blocks.filter(b => b.accepted).length} bloc(s) accepté(s)` : ''}`);
