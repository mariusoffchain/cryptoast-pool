# Live Cryptoast 24 h, bilan de la pool

Ce document raconte ce qui s'est passé sur la pool publique du live Cryptoast de 24 h, ce qui a été changé dans le code et pourquoi. Il couvre la pool, son site et les relais ajoutés pendant le live. Les chiffres viennent de `aggregator/public/bilan.json`. L'article du bilan est sur [offchain.media](https://offchain.media/fr/article/live-cryptoast-24h-pool-bitcoin-bilan).

## En bref

- Le live a duré du samedi 2026-12-05 à 10 h au dimanche 2026-12-06 à 10 h, heure de Paris. Aucun bloc n'a été trouvé.
- La pool a tourné sur l'Umbrel de Marius, derrière un relais loué (VPS) qui portait le site et les entrées des mineurs.
- Elle est partie de 6 PH/s et a atteint 531 PH/s dans la nuit, quand la ferme de Thomas Charbonnel (Hashblocks) a branché 1 891 machines.
- 2 pannes ont eu lieu, 1 la veille (Umbrel figé 14 min) et 1 pendant le live (pool saturée par la ferme, 3 fois en 35 min). Le registre des shares n'a jamais été perdu.
- Le code compte plus de 110 commits au-dessus de [Lido](https://github.com/KevinGuest/lido), le logiciel de départ.
- La pool est fermée depuis le mardi 2026-12-08 à minuit, heure de Paris. L'article du bilan et le registre restent en ligne.

## Les chiffres du live

| Mesure | Valeur |
|---|---|
| Hashrate au plus haut | 530,7 PH/s, dimanche à 2 h 32 |
| Hashrate moyen sur 24 h | 36,2 PH/s (médiane 15,3 PH/s) |
| Minutes au-dessus de 100 PH/s | 117 |
| Shares acceptées | 7 869 804 |
| Adresses au registre | 142 (85 au début du live) |
| Machines nommées différentes | 204 |
| Connexions au plus haut | 528, dimanche à 10 h |
| Connexions en moyenne | 309 |
| Part du Stratum V2 dans le travail | 7,9 % |
| Part de la plus grosse adresse dans le travail | 45 % |
| Chance cumulée de trouver un bloc sur les 24 h | 0,49 %, soit environ 1 sur 203 |
| Meilleure share | 2,38 T, pour une difficulté du réseau de 145 T |
| Récompense qu'aurait eue le bloc | 3,17177124 BTC, partagée entre 50 adresses |
| Blocs trouvés | 0 |

Les pics écartent la 1re minute après un trou de l'historique, qui compte les reconnexions en double.

## Ce qui s'est passé, dans l'ordre

### Avant le live

- **2026-10-14.** Création de la pool sur la base de Lido, avec la répartition automatique de la récompense dans le bloc, le registre des shares et les tests sur une chaîne d'essai.
- **2026-11-30.** Reprise après le report du live, dates recalées.
- **2026-12-02.** Mise en place réelle en 1 journée. Relais installé, DNS et certificat, tunnel entre l'Umbrel et le relais, pool démarrée sur le vrai réseau, 1re machine de Marius branchée, port chiffré et Stratum V2 ouverts, 2 répétitions avec un partage vérifié au satoshi.
- **2026-12-03.** Site complété (classement par pseudo, mentions légales) et scènes OBS du live.
- **2026-12-04, matin.** 3 défauts trouvés et corrigés, puis un audit complet et 2 relectures extérieures. Le dépôt passe en public.
- **2026-12-04, 20 h 29.** L'Umbrel se fige, la pool est absente 14 min. Marius le débranche et le rebranche. Cause probable, non prouvée, un manque de mémoire.

### Pendant le live

- **Samedi 10 h.** Départ à 6 PH/s, 85 adresses déjà inscrites.
- **Samedi 14 h 50.** La ferme de Thomas tente d'ouvrir des centaines de connexions. La limite de 20 connexions par adresse IP la bloque, elle réessaie 400 fois toutes les 10 s. La limite est levée à la demande de Marius, la ferme ouvre environ 550 connexions et la pool ne répond plus pendant 3 min.
- **Samedi 15 h 10 à 15 h 47.** Après 3 saturations, 3 relais sont écrits et branchés en direct sur le VPS pour que les grosses machines démarrent à une difficulté adaptée.
- **Dimanche 0 h 13 à 2 h 47.** La ferme passe par un regroupeur, qui réunit 100 machines par connexion. 1 891 machines tiennent sur 19 connexions, la pool répond en 0,09 s pendant toute la montée. Pic à 531 PH/s à 2 h 32. Thomas retire ses machines vers 2 h 47.
- **Dimanche matin.** Échelle logarithmique ajoutée aux courbes à la demande de Marius, à l'antenne.
- **Dimanche 10 h.** Fin du live, 528 connexions, pas de bloc.

### Après le live

- **Dimanche 2026-12-06.** Marius décide de laisser la pool ouverte. Le site affiche « Live terminé », renvoie vers Les Chauffagistes et gagne une page Bilan.
- **Lundi 2026-12-07.** Pool ouverte sans date de fin, partage calculé sur les 24 dernières heures, archive complète des données, bilan enrichi et registre du live publié. L'article du bilan sort sur offchain.media vers 20 h, et pool.offchain.media y renvoie depuis 21 h.
- **Mardi 2026-12-08.** Courbe de l'article tracée minute par minute. À minuit, les entrées des mineurs se ferment comme programmé.

## Ce qui a été mis à jour et pourquoi

### Pour qu'un bloc trouvé soit valide et bien partagé

| Changement | Pourquoi | Date |
|---|---|---|
| La pool retire des transactions du bloc tant que la liste des paiements ne tient pas | Le nœud Bitcoin ne laissait de la place que pour environ 40 paiements. Au-delà, un bloc trouvé aurait été refusé | 2026-12-04 |
| Plafond de 50 adresses payées dans le bloc, le reste payé à la main | En Stratum V1, chaque machine reconstruit toute la liste. Un Bitaxe plante probablement au-delà d'environ 140 adresses, un NerdMiner n'en lit même pas 5 | 2026-12-04 |
| Shares du Stratum V2 en canal étendu enfin comptées | Un Bitaxe en V2 avait du hashrate et 0 part. Repéré par Marius sur le dashboard | 2026-12-04 |
| Audit complet, 4 relectures indépendantes | Après ces 3 défauts le même matin. Corrigé entre autres : une adresse mal formée bloquait tous les mineurs, une share pouvait être créditée plusieurs fois, le processus pouvait être arrêté à distance | 2026-12-04 |
| Fichier écrit à chaque bloc avec ce que le bloc a payé et ce qui reste dû | Les paiements à la main doivent partir de ce que le bloc a réellement versé | 2026-12-04 |
| Corrections issues de 2 relectures extérieures du dépôt public | Fermer un rejeu de shares à basse difficulté, refuser les modifications de la pool venues du réseau | 2026-12-04 |
| Plusieurs machines sous le même nom comptées ensemble | La pool, pensée pour un mineur seul, ne gardait qu'une session par nom. Les parts étaient justes, l'affichage et le total étaient faux | 2026-12-04 |
| Parts sous 2 100 sats versées à OpenSats | Choix de Marius | 2026-12-02 |

### Pour que la pool tienne la charge

| Changement | Pourquoi | Date |
|---|---|---|
| Applis de l'Umbrel arrêtées, cache disque limité à 4 Go, Umbrel branché par câble | Après le gel du 2026-12-04, pour rendre de la mémoire à la pool | 2026-12-04 |
| Alertes Telegram plus larges et point de situation chaque heure | Savoir sans regarder l'écran qu'aucune share n'est comptée ou que l'Umbrel sature | 2026-12-04 |
| 2 relais qui fixent la difficulté de départ des grosses machines | Une ferme qui se reconnecte à la difficulté 1 000 envoie environ 20 shares par seconde et par machine | 2026-12-05 |
| Regroupeur de ferme, 100 machines par connexion | La pool tient environ 430 connexions et lâche vers 550. Une ferme doit arriver par une poignée de connexions | 2026-12-05 et 2026-12-06 |
| Seuil de l'alerte mémoire passé de 1 200 à 1 800 Mo | Après les saturations, la pool garde environ 1 450 Mo sans que ce soit une fuite | 2026-12-05 |
| Agrégateur du site à 60 s entre 2 relevés, 20 s d'attente | Moins solliciter la pool pendant les saturations | 2026-12-05 |

### Sur le site, à la demande de Marius

| Changement | Pourquoi | Date |
|---|---|---|
| Site refait, accueil avec le direct, pages Rejoindre, Dashboard et Mon adresse | Demande de Marius, à l'esthétique de cryptoast.fr | 2026-12-02 |
| Registre ouvert dès le vendredi 7 h | Demande de Marius, sans remise à zéro le samedi | 2026-12-04 |
| Page « Sous le capot » | Demande de Marius, pour montrer le bloc en cours de minage et les shares champ par champ | 2026-12-04 |
| Machine qui trouve le bloc mise en avant | Demande de Marius. Le trouveur est nommé mais n'a pas de prime | 2026-12-04 |
| Dashboard réagencé, menu sur téléphone, choix de la période | Demande de Marius | 2026-12-04 |
| Classement complet des machines, tri par hashrate, lien du direct X | Demandes du matin du live | 2026-12-05 |
| Échelle logarithmique sur les courbes | Demande de Marius à l'antenne | 2026-12-06 |

### Après le live

| Changement | Pourquoi | Date |
|---|---|---|
| Variable `POOL_END`, textes « Live terminé, pool ouverte » | Marius ne voulait pas couper la pool à la fin du compte à rebours | 2026-12-06 |
| Bouton « Miner avec Les Chauffagistes » | Donner une suite aux participants, sur la pool partenaire du live | 2026-12-06 |
| Page Bilan et fichier `bilan.json` figé | L'agrégateur ne garde que 72 h d'historique, et Marius avait besoin des chiffres pour son thread | 2026-12-06 |
| Partage sur les 24 dernières heures | Décision de Marius, les grosses machines du live étaient parties | 2026-12-07 |
| Bilan enrichi et registre du live publié, adresses masquées | Transparence promise pendant le live | 2026-12-07 |
| Article du bilan sur offchain.media, et pool.offchain.media qui y renvoie | L'article devient la page principale, pour le référencement et le lien du thread | 2026-12-07 |
| Annonce de fermeture, script `close-pool.sh`, variable `POOL_CLOSED` | Marius passe ses machines chez Les Chauffagistes. Le script ferme les entrées des mineurs sans rien supprimer | 2026-12-08 |
| Relevés de hashrate à la minute dans le bilan | La moyenne sur 5 min plafonnait à 525 PH/s, le pic de 531 PH/s ne se voyait pas | 2026-12-08 |
| Scripts des relais du live ajoutés au dépôt | Ils n'existaient que sur le relais | 2026-12-08 |

## Où en est chaque élément au 2026-12-08

| Élément | État |
|---|---|
| Article du bilan sur offchain.media | En ligne |
| pool.offchain.media | Renvoie vers l'article. `/rejoindre` et le registre du live (`/registre-live.csv`) restent servis |
| Entrées des mineurs | Fermées le mardi 2026-12-08 à minuit, heure de Paris. Vérifié le lendemain : ports 3333, 3339, 3443 et 4444 fermés, plus aucune machine connectée |
| Réglages du relais | Hors du dépôt. Les fichiers d'exemple sont dans `deploy/vps/` |

## Ce qui n'a pas été vérifié

- La cause du gel de l'Umbrel du 2026-12-04. Le manque de mémoire est probable, pas prouvé.
- Le redémarrage automatique de l'Umbrel par sa surveillance matérielle, jamais essayé en vrai.
- Le Stratum V2 de bout en bout sur une chaîne d'essai. Il a marché en vrai pendant le live, 7,9 % du travail.
- Les shares envoyées entre dimanche 10 h et lundi vers 9 h ne sont pas au registre, la fenêtre de comptage était fermée sur l'Umbrel.
- Laissé tel quel : 22 avis de sécurité sur les dépendances, image Docker lancée en root. À reprendre avant tout nouvel usage du code.

## À retenir pour une prochaine fois

- Une pool de ce type ne tient pas des centaines de connexions venues d'une seule ferme. Il faut un regroupeur prêt avant le live, pas écrit pendant.
- Les relais ajoutés en direct ne survivaient pas à un redémarrage du VPS. À installer comme de vrais services.
- L'Umbrel partagé avec 20 applis est le point faible. Une machine réservée à la pool éviterait le gel de la veille.
- Les 3 défauts du 2026-12-04 auraient rendu un bloc invalide ou mal partagé. Les essais avec de vraies machines et le vrai nœud doivent se faire plusieurs jours avant, pas la veille.

## Annexe technique

Cette partie s'adresse à un lecteur qui connaît le minage et Stratum. Les commits cités sont sur la branche `cryptoast` de ce dépôt.

### Architecture

```mermaid
flowchart LR
  M[Mineurs] -->|Stratum V1 3333, V1 chiffré 3443, V2 4444| H[HAProxy sur le relais]
  V[Visiteurs] -->|HTTPS| N[nginx + agrégateur Node]
  H -->|tunnel WireGuard| P[Pool, conteneur sur l'Umbrel]
  N -->|API de la pool, lecture| P
  P -->|RPC et ZMQ| B[Bitcoin Core 32.1]
  P -->|exports toutes les 5 min| N
```

- **Pool.** Lido 0.1.23 (fork de Public Pool avec Stratum V2), NestJS, base SQLite. 2 conteneurs sur l'Umbrel : `cryptoast-pool` et `cryptoast-link` (tunnel, pare-feu, copie des exports). Rien n'est installé sur l'hôte, umbrelOS remplace sa racine à chaque mise à jour.
- **Relais.** VPS Debian 12. HAProxy porte les entrées Stratum et limite les connexions par adresse IP. nginx sert le site. L'agrégateur est 1 processus Node sans dépendance, qui lit l'API de la pool, masque les adresses à la source et garde 72 h d'historique à la minute.
- **Principe.** Le public ne touche jamais l'Umbrel. Si le relais tombe, la pool garde son registre. Si l'Umbrel tombe, les mineurs restent connectés au relais mais aucune share n'est comptée.

### Le partage dans la coinbase

- **Règle.** 100 % au prorata de la difficulté des shares acceptées pendant la fenêtre, sans commission ni prime au trouveur. Tous les mineurs reçoivent donc la même liste de sorties, calculée 1 fois par modèle de bloc.
- **Calcul.** Montants en sats entiers (`BigInt`), le reste d'arrondi va à l'adresse de repli. Part minimale de 2 100 sats, en dessous la part va à OpenSats. Au plus 51 sorties, ligne de repli comprise.
- **Garde-fous.** Chaque liste est revalidée avant l'envoi d'un job, et un échec ramène à 1 seule sortie vers le repli. L'adresse de repli est épinglée par son SHA-256, la pool refuse de démarrer si elle diffère. Un fichier `FORCE_FALLBACK` coupe le partage en 1 s sans redémarrage.
- **Registre.** Table `share_ledger` à part, par adresse, machine et tranche de 5 min, jamais purgée. Exports `current.json` toutes les 30 s, `ledger.csv` et `totals.json` toutes les 5 min, copie brute de chaque bloc écrite avant l'appel `submitblock`.
- **Redistribution à la main.** `tools/repartition.py` est un port exact de la règle en Python, vérifié identique au sat contre la pool.

### Les défauts trouvés avant le live

| Défaut | Cause | Correction | Preuve |
|---|---|---|---|
| Bloc invalide au-delà d'environ 40 sorties | Bitcoin Core 32 ne réserve qu'environ 8 000 unités de poids à la coinbase (7 689 mesurées) | `src/utils/template-fit.utils.ts` retire les dernières transactions du modèle jusqu'à ce que la coinbase la plus lourde tienne, en poids et en sigops. Coût pour 250 sorties : environ 72 transactions et 1 100 à 1 250 sats. Commit `79e5738` | Blocs complets soumis au nœud en mode `proposal` sur le vrai modèle : 250 sorties refusées sans le retrait (`bad-blk-weight`), acceptées avec |
| Coinbase trop longue pour les petits firmwares | En V1 la machine reconstruit toute la coinbase. ESP-Miner 2.15.4 la copie sur une pile de 8 192 octets, NerdMiner 1.8.3 ne lit que 255 octets | `REWARD_MAX_OUTPUTS=51`, coinbase d'environ 2,3 Ko. NerdMiner déclaré non compatible. Commit `26e2f1c` | Lecture du code source des 2 firmwares. Limites Avalon et Braiins non vérifiées |
| Shares V2 en canal étendu absentes du registre | Ce chemin comptait la share dans les statistiques sans appeler `recordShare` | Commit `92b9174` | Test `StratumV2Client.ledger.spec.ts`, qui échoue sans le correctif |
| Une adresse valide en apparence bloquait les jobs de tous | Validation différente de l'encodeur de la coinbase | Même encodeur des 2 côtés, `src/utils/payable-address.utils.ts`. Commit `5439ab8` | Audit du 2026-12-04, suite de tests et essai de bout en bout sur regtest |
| Share créditée plusieurs fois | Clé anti-doublon contournable (champs réécrits, job d'un autre client, vidage de l'ensemble) | La clé devient l'en-tête de 80 octets, mémorisée après acceptation. L'ensemble plein refuse au lieu d'oublier. Commits `5439ab8` et `90970c3` | Audit du 2026-12-04, suite de tests et essai de bout en bout sur regtest |
| Difficulté choisie après coup | `d=`, `suggest_difficulty` et `UpdateChannel` s'appliquaient à des shares déjà en vol | Share validée et créditée à la difficulté du job tel qu'il a été envoyé, en V1 et en V2 | Audit du 2026-12-04, suite de tests et essai de bout en bout sur regtest |
| Arrêt du processus à distance | Arrondi du vardiff en boucle sur une grande valeur, minuteries sans `catch`, pas de gestionnaire `unhandledRejection` | Commit `5439ab8` | Audit du 2026-12-04, suite de tests et essai de bout en bout sur regtest |
| Bloc V1 annoncé au mineur avant l'envoi au nœud | Ordre des appels | Envoi au nœud d'abord, `submitblock` avec 60 s de délai et 10 essais, relevé du nœud toutes les 5 s en plus de ZMQ | 4 blocs acceptés sur regtest, 4 fichiers `settlement` conformes |
| 1 seule session par `adresse.nom` | Hérité d'un logiciel pour mineur seul | Session retirée seulement après 2 min de silence, hashrate additionné par identifiant. Commit `e3ebae9` | 3 tests dans `client.service.spec.ts` |

Dernier état des tests avant le live : 27 suites, 264 tests passés. L'essai regtest du 2026-12-04 a tourné avec 3 mineurs simulés en V1. Le Stratum V2 n'a pas été rejoué de bout en bout sur une chaîne d'essai.

### La panne de l'Umbrel du 2026-12-04

- **Matériel.** Intel i3-N300, 16 Go, données sur ZFS (2 SSD NVMe), une vingtaine d'applis.
- **Constat.** Journal système arrêté net à 20 h 31 min 47 s, sans OOM ni erreur du noyau, des disques ou de ZFS. Le tunnel gardait sa poignée de main, les ports acceptaient le TCP, l'API et SSH ne répondaient plus.
- **Mesures 10 min après le redémarrage.** Cache ZFS autorisé jusqu'à 15,4 Go, 7,8 Go pris par les applis, 2 Go déjà en mémoire d'échange compressée. Bitcoin Core 4,9 Go et en hausse, Mempool 2,2 Go, la pool 330 Mo.
- **Parade.** Applis arrêtées, `zfs_arc_max` à 4 Go (non gardé après un redémarrage), surveillance par le watchdog matériel `iTCO_wdt` préparée (30 s de délai, redémarrage si la pool ne répond plus depuis 150 s), non lancée.

### La saturation du 2026-12-05

- **Limites d'origine de HAProxy.** 20 connexions simultanées et 40 nouvelles par 10 s par adresse IP, `maxconn 2000`.
- **Ce que la pool supporte.** Environ 430 connexions à 99 ms de réponse, elle lâche vers 550. Au-delà de 2 s de retard, elle ferme elle-même ses ports Stratum V1 (« Pausing Stratum accepts ») et HAProxy la voit hors service.
- **Pourquoi une ferme la noie.** Une machine de ferme qui se connecte à la difficulté de départ 1 000 envoie environ 20 shares par seconde avant que le vardiff ne la rattrape.
- **Mémoire.** 765 Mo avant, 1 345 Mo après la 1re saturation, stable vers 1 450 Mo ensuite. La pool ne refuse des connexions qu'à 2 500 Mo.

### Les 3 relais écrits pendant le live

Ils sont dans `deploy/vps/relais-live/`, en Node sans dépendance, et écoutent sur la boucle locale derrière HAProxy.

- **`big-diff-proxy.js`.** Relaie chaque octet tel quel. Il lit l'agent du `mining.subscribe` et, pour un Antminer, un Braiins ou un Whatsminer, ajoute `d=65536` au mot de passe du `mining.authorize`. Toutes les nouvelles sessions V1 y passaient.
- **`tom-diff-proxy.js`.** Même principe pour les sessions de la ferme, à `d=262144`.
- **`farm-aggregator.js`.** Regroupe jusqu'à 100 machines par connexion vers la pool.
  - Chaque machine reçoit `extranonce1` = celui de la pool + un préfixe de 2 octets, et un `extranonce2` raccourci de 2 octets. Les machines d'une même connexion cherchent donc des espaces disjoints des mêmes jobs.
  - Chaque machine a sa propre difficulté, 524 288 au départ, ajustée vers 1 share toutes les 10 s.
  - Le regroupeur recalcule le hash de l'en-tête, répond tout de suite à la machine, et ne transmet à la pool que les shares qui atteignent la difficulté de la connexion partagée (4 194 304).
  - La 1re version donnait à chaque machine la difficulté du groupe, et les machines ne trouvaient presque aucune share.
- **Résultat mesuré.** 1 891 machines sur 19 connexions, API de la pool à 0,09 s pendant la montée, plus de 99 % de shares acceptées, 531 PH/s.
- **Limites.** Unités créées par `systemd-run`, perdues au redémarrage du VPS. Le Stratum V2 a été fermé à la ferme, ses machines sous Braiins OS y arrivaient en direct. Avant la nuit du live, le regroupeur n'avait été essayé qu'avec 3 mineurs simulés.

### Après le live

- **Fenêtre glissante.** `REWARD_SLIDING_WINDOW_HOURS` ne compte que les tranches de 5 min des N dernières heures, purgées de la mémoire chaque minute, sans rien supprimer de la base. Le PPLNS classique compte en nombre de shares à l'échelle de la difficulté du réseau, inutilisable à ce hashrate. Commit `929762e`, 34 tests.
- **Bilan figé.** `scripts/bilan-live.py`, `bilan-details.py` puis `bilan-minutes.py` produisent `bilan.json` à partir de l'état de l'agrégateur, de la base SQLite et d'un instantané de la répartition. 2 sortes de relevés sont écartées : la 1re minute après un trou de l'historique, et un relevé pris pendant un redémarrage (moins de 30 % de la médiane des 10 minutes autour).
- **Redirection.** `ARTICLE_REDIRECT=on` renvoie `/`, `/bilan` et `/verifier` en 301 vers l'article. `POOL_CLOSED=on` renvoie `/dashboard` et `/capot` en 302, pour qu'une réouverture ne demande que de retirer la variable.
- **Fermeture.** `deploy/vps/close-pool.sh`, lancé 1 fois par une minuterie systemd. Il copie le dernier état, arrête les alertes, HAProxy et les relais, retire les 4 ports du pare-feu, pose `POOL_CLOSED=on`. Il ne supprime rien et ne touche pas à l'Umbrel. `DRY_RUN=1` affiche les commandes sans les lancer.

### Dette technique connue

- Image Docker lancée en root, 22 avis `npm audit` sur les dépendances.
- Routes de modification de l'API de la pool sans authentification, joignables seulement depuis la machine et le tunnel.
- Plusieurs `mining.authorize` sur 1 connexion créditent la 1re adresse.
- nginx n'est pas surveillé par le contrôle de santé du relais.
- Aucune reconstruction complète sur une machine vierge n'a été testée.
