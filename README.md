# BTC5M Polymarket Alpha Bot

Bot autonome pour les marchés `btc-updown-5m-*` Polymarket.

## Ce que le bot fait

- Découvre les marchés BTC 5 minutes par slug Gamma.
- Lit BTC Chainlink via RTDS websocket.
- Lit le carnet CLOB via websocket `market`.
- Exécute via SDK Polymarket CLOB V2.
- Calcule la bankroll réelle via `pUSD.balanceOf(DEPOSIT_WALLET_ADDRESS)` on-chain.
- Lit aussi `getBalanceAllowance(COLLATERAL)` côté CLOB comme diagnostic d'auth/allowance.
- Garde un historique court des ticks Chainlink RTDS pour ne pas rater le target d'un marché quand le précédent vient de finir.
- Précharge le marché suivant, le cache SDK CLOB, et la version d'API avant la rotation 5 minutes.
- Rafraîchit la bankroll on-chain en arrière-plan; aucun appel RPC/CLOB ne bloque la boucle de décision.
- Dimensionne avec Kelly fractionné et cap de bankroll.
- Bloque le trading seulement si le PnL réalisé passe sous la limite de drawdown configurée depuis la bankroll initiale persistée.
- Notifie Telegram au lancement, à chaque trade, aux settlements locaux, et répond à `/status`, `/balance`, `/report`, `/stop`.
- `/stop` pose un lock persistant avec `PERSISTENT_STOP_LOCK=true`; au redémarrage Docker, le conteneur reste idle et ne trade pas.

## Stratégie

Profil par défaut `core`:

- Ne trade pas avant `t >= 60s`.
- Capture le target uniquement depuis le premier tick Chainlink RTDS `sourceTimestamp >= market.startMs`.
- Skip le marché si le target n'a pas été capturé localement.
- Signal directionnel: `abs(BTC - target) >= 10`.
- Côté acheté: `Up` si `BTC > target`, sinon `Down`.
- Prix exécutable simulé sur le carnet pour la taille de référence `100 shares`.
- Entrée si `averagePrice <= 0.70` et `edge >= 2.5%`.
- Ordre: marketable SDK `FOK` par défaut, avec worst-price limit.

Profils:

- `core`: règle robuste du backtest.
- `tight`: prix max `0.55`, moins de trades, meilleur edge par share.
- `selective`: `t >= 30s`, `absDelta >= 30`, prix max `0.55`, très rare.

## Installation locale

```bash
cd /Users/Thomas/Desktop/DataBTC/data/BTC5M
npm install
cp .env.example .env
npm run build
npm start
```

Par défaut `TRADING_MODE=paper`.

Modes disponibles:

- `paper`: simulation avec bankroll fictive.
- `dry_run`: vraie bankroll pUSD, vrai client Polymarket, même alpha, ordre signé mais non envoyé au CLOB. Le risk stop et les blocages balance/allowance sont désactivés uniquement dans ce mode.
- `live`: vrais ordres envoyés au CLOB.

Pour le dry-run réaliste ou le live, renseigner au minimum:

```bash
TRADING_MODE=dry_run
PRIVATE_KEY=0x...
DEPOSIT_WALLET_ADDRESS=0x...
POLYMARKET_SIGNATURE_TYPE=1
PUSD_TOKEN_ADDRESS=0xC011a7E12a19f7B1f670d46F03B03f3342E82DFB
TELEGRAM_BOT_TOKEN=...
TELEGRAM_ALLOWED_CHAT_ID=8756361545
ALLOWED_TELEGRAM_IDS=8756361545
PERSISTENT_STOP_LOCK=true
```

`DEPOSIT_WALLET_ADDRESS` est le funder Polymarket. Le bot accepte aussi `EXECUTOR_FUNDER_ADDRESS` comme alias. Pour ton compte actuel, `POLYMARKET_SIGNATURE_TYPE=1` est le bon mode: `0x5325...` est un ancien `ProxyWallet` Polymarket, pas un deposit wallet. Utilise `3` seulement avec un vrai flow deposit wallet/POLY_1271; sinon Polymarket rejette les ordres avec `the order signer address has to be the address of the API KEY`.

Si les credentials L2 Polymarket sont absents, le bot les derive en memoire via le SDK. Pour reduire la latence au boot, renseigne aussi:

```bash
POLYMARKET_API_KEY=...
POLYMARKET_API_SECRET=...
POLYMARKET_API_PASSPHRASE=...
```

Reglage recommande pour ton deploiement actuel:

```bash
POLYMARKET_FORCE_DERIVE_API_CREDS=true
REQUIRE_CLOB_ALLOWANCE=true
MAX_DRAWDOWN_FROM_INITIAL_FRACTION=0.25
EXPECTED_BANKROLL_PUSD=
REQUIRE_EXPECTED_BANKROLL=false
POLL_MS=100
BALANCE_REFRESH_MS=15000
MARKET_PREFETCH_MS=20000
RTDS_REPLICA_COUNT=1
CLOB_REPLICA_COUNT=8
STREAM_WARMUP_MS=15000
STREAM_STARTUP_STAGGER_MS=1000
CLOB_QUALITY_GATE=true
```

Le risk stop utilise la bankroll pUSD réelle lue au lancement comme baseline. `EXPECTED_BANKROLL_PUSD` doit rester vide sauf si tu veux un contrôle manuel strict; avec `REQUIRE_EXPECTED_BANKROLL=false`, un écart est seulement loggé et ne spamme pas Telegram.

Si tu mets `POLYMARKET_FORCE_DERIVE_API_CREDS=false`, les credentials L2 du `.env` sont essayes d'abord. Si Polymarket renvoie `401 Unauthorized/Invalid api key`, le bot bascule automatiquement vers une cle derivee en memoire et continue.

## Latence streams

Le bot utilise plusieurs connexions CLOB en parallèle, déduplique les ticks, ignore le premier message de chaque connexion, mesure le jitter par réplica et remplace périodiquement les connexions les plus erratiques avec un budget limité. Le marché suivant est préchauffé avant la rotation 5 minutes pour que le quality gate dispose d'un vrai warmup.

Réglages actuels recommandés après sweep local:

- `RTDS_REPLICA_COUNT=1`: plusieurs connexions RTDS n'ont pas réduit la latence totale observée, car le délai vient surtout de l'horodatage interne Polymarket avant émission.
- `CLOB_REPLICA_COUNT=8`: compromis prod stable. `16` gagne parfois quelques millisecondes de p90/p95, mais avec beaucoup plus de duplicats et de charge; au-dela de `16`, les sweeps locaux se degradent.
- `CLOB_QUALITY_GATE=true`: skip la fenêtre si le warmup final n'a pas assez de ticks ou si le carnet saute trop pendant les 5 dernières secondes.

Pour retester:

```bash
npm run build
SWEEP_TARGET=rtds SWEEP_REPLICAS=1,2,4,8,16 SWEEP_SECONDS=20 npm run latency:sweep
SWEEP_TARGET=clob SWEEP_REPLICAS=1,2,4,8,16 SWEEP_SECONDS=20 npm run latency:sweep
```

## Docker

```bash
docker compose up -d --build
docker compose logs -f
```

Le volume `./state` conserve l'historique local de trades/PnL. Les anciens locks legacy sont nettoyés au boot; les nouveaux `/stop` typés persistent et gardent le conteneur idle.

## Déploiement Hetzner

Sur le serveur:

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-plugin
sudo systemctl enable --now docker
```

Depuis ta machine locale:

```bash
rsync -av --exclude node_modules --exclude dist --exclude logs --exclude state BTC5M/ root@SERVER_IP:/opt/BTC5M/
ssh root@SERVER_IP
cd /opt/BTC5M
docker compose build --no-cache
docker compose run --rm btc5m node dist/verify.js
docker compose up -d
docker compose logs -f
```

Garde `.env` hors git et vérifie que `state/` reste monté en volume Docker.

## Commandes Telegram

- `/status`: mode, uptime, marché actif, pUSD on-chain, cache CLOB, dernier état.
- `/balance`: lecture live on-chain `pUSD.balanceOf(...)` et diagnostics CLOB.
- `/report`: PnL réalisé local sur 24h.
- `/stop`: stop persistant du moteur de trading si `PERSISTENT_STOP_LOCK=true`; le conteneur reste vivant en idle.

Les commandes Telegram sont acceptées seulement si `message.from.id` est dans `ALLOWED_TELEGRAM_IDS` et si le chat est `TELEGRAM_ALLOWED_CHAT_ID`.

## Notes de sécurité

- Ne commit jamais `.env`.
- Le token Telegram et les clés Polymarket doivent être injectés comme variables d'environnement sur Hetzner.
- Le PnL local dépend des fills observés/estimés et de la résolution Chainlink capturée; il faut rapprocher avec l'historique CLOB pour la comptabilité finale.
