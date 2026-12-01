# pumposter

find common wallets across 2 or more meme coins on bsc (bnb chain) and robinhood chain, even if they already sold everything and exited.

live app: [https://pumposter.pages.dev](https://pumposter.pages.dev)

---

## screenshots

| home & inputs (day mode) | scan results (day mode) |
| :---: | :---: |
| ![pumposter day mode home](screenshots/top_day_mode.png) | ![pumposter scan results day mode](screenshots/scan_results_day.png) |

| wallet card (day) | net pnl, mcap & txns (night) |
| :---: | :---: |
| ![wallet card day](screenshots/wallet_card_day.jpg) | ![net pnl and txns night](screenshots/pnl_txns_night.jpg) |

---

## detailed breakdown

### 1. common wallet finder (including exited wallets)
paste 2 to 4 smart contracts. pumposter detects the real chain (bsc, robinhood chain, base, ethereum, arbitrum), checks contract bytecode on chain, and intersects every real `EOA` wallet that traded all of them. routers, pools, and smart contract bots are filtered out automatically.

### 2. early entry mcap filter (`ALL | <50K | <100K | <500K`)
filter out late high market cap buyers. when you pick `<50K`, `<100K`, or `<500K`, pumposter checks each wallet's earliest buy receipt on every coin and keeps only wallets that entered all coins below that market cap.

### 3. side by side `TABLE` view
switch between `LIST` and `TABLE` to compare coins side by side on mobile. the wallet column stays pinned on the left while each coin column shows entry market cap, transfer counts, and holding or exited status.

### 4. exact net pnl, hold time & tx feed
tap any wallet in `all address` or the table to load its exact on chain stats:
* **enter time & exit time** from real block timestamps
* **hold time** across the position
* **net pnl (`$` and `%`)** computed from paired stablecoins (`USDT`, `USDC`, `BUSD`, `USD1`) and wrapped native (`WBNB`, `WETH`, or native `tx.value`) inside each transaction receipt
* **fee slice detection**: tiny tax or referral cuts are tagged as `FEE` instead of being counted as full buys
* **tx feed**: every `BUY`, `SELL`, `FEE`, or `XFER` with total `$`, market cap at that block, age, and direct links to `GMGN` and block explorers

### 5. find more common coin
one tap checks what other low cap coins those same common wallets also bought:
* **bsc**: pulls active low cap pools from geckoterminal and packs 10 token addresses per `eth_getLogs` call
* **robinhood chain**: scans all tokens on chain with wildcard `topic` filtering

### 6. auto day & night mode + witch duel pwa
switches between paper white (day) and dark obsidian (night) based on your local clock, and plays a monochrome magic duel animation while scanning. tap `pumposter` in the top left anytime to toggle day and night manually.

---

## how it runs fast for $0

* **browser direct mode**: all rpc and dex calls run straight from your own browser ip, avoiding shared server rate limits and api keys
* **smallest coin first**: scans the newer or smaller token first, then filters the next token on the rpc node side with `topic` matching
* **skip dead history**: estimates launch block from pair creation time so it never scans millions of empty blocks
* **lazy receipt math**: only fetches receipts when you tap a wallet or an entry mcap filter
* **session cache**: repeat searches in the same session finish in under a millisecond

---

## run locally

requires node 20 or newer. zero npm dependencies needed.

```bash
git clone https://github.com/LevCodeLab/pumposter.git
cd pumposter
npm start
```

open `http://127.0.0.1:8787` in your browser.

run live integration tests:

```bash
npm test
```

## deploy to cloudflare pages

```bash
wrangler pages deploy public --project-name=pumposter --branch=main
```

## links

* live app: [https://pumposter.pages.dev](https://pumposter.pages.dev)
* github: [https://github.com/LevCodeLab/pumposter](https://github.com/LevCodeLab/pumposter)
