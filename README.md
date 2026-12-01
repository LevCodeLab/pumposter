# pumposter

find common wallets across 2 or more meme coins on bsc (bnb chain) and robinhood chain, even if they already sold everything and left.

live app: [https://pumposter.pages.dev](https://pumposter.pages.dev)

---

## what it does

you paste 2 to 4 smart contract addresses. pumposter figures out which chain they live on, checks the contracts on chain, and finds every real wallet that traded all of them.

* **finds exited wallets too**: catches traders who already sold 100% of their bag
* **real net pnl & mcap**: tap any wallet to see entry time, exit time, hold time, exact net pnl, and every buy/sell tx with market cap at that block
* **find more common coins**: one tap shows other coins those same wallets also bought
* **zero api keys needed ($0)**: runs right from your browser using public rpcs so it avoids server rate limits
* **auto day and night theme**: switches between light paper mode and dark mode based on your local clock, and the little witch fights a rival with magic while scanning
* **installable pwa**: works cleanly on iphone, android, and desktop

---

## screenshots

| wallet card (day) | net pnl & txns with mcap (night) |
| :---: | :---: |
| ![wallet card day](screenshots/wallet_card_day.jpg) | ![net pnl and txns night](screenshots/pnl_txns_night.jpg) |

---

## how it stays fast for $0

* **smallest coin first**: scans the smaller or newer token first, then uses its wallet list to filter the next token on the rpc node side
* **skips dead history**: checks pair creation time so it does not scan millions of empty blocks before the coin even launched
* **lazy receipt math**: only fetches transaction receipts for the one wallet you tap, not all 1000 wallets at once
* **10 token batch trick**: when looking for other common coins on bsc, packs 10 token addresses into one `eth_getLogs` call instead of 10 separate requests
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
