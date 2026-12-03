# pumposter

> *because manually cross-checking 47 tabs on BSCScan, Robinhood Chain, and Solscan at 3 AM is a cry for help.*

**pumposter** is a free, zero-API-key **common wallet finder & meme coin insider tracker** for **Solana (`SOL`)**, **BSC (`BNB Chain`)**, and **Robinhood Chain (`HOOD`)** (plus Base, Ethereum, and Arbitrum). Paste 2 to 4 token contracts and instantly see every wallet that traded all of them—even the ones that already dumped and exited—filtered by **entry market cap (`<50K`, `<100K`, `<500K`)** and **buy size (`$50+`, `$250+`, `$1K+`)**.

Everything runs straight from your browser for **$0**. No login, no paid RPC keys, no rate-limit tears, and no "upgrade to Pro to see wallet #2" paywall.

- **Live PWA:** [https://pumposter.pages.dev](https://pumposter.pages.dev) (install to iPhone/Android Home Screen — pull down anywhere at the top for a haptic hard refresh)
- **Worker Mirror:** [https://pumposter-app.hello-maturevats.workers.dev](https://pumposter-app.hello-maturevats.workers.dev)

---

## why this exists (the 3 AM story)

Someone in the group chat drops: *"bro check if the same cabals aped both coins under 100K MC."*

Standard bubble-map tools only show current holders (useless once insiders sell). Block explorers make you export CSVs like an accountant in 2009. So we built a monochrome pocket radar that finds **current holders + exited wallets + exact Net PnL + entry MCap** in seconds, with two tiny wizards throwing spells while it scans.

---

## screenshots

| home & inputs (day mode) | scan results (day mode) |
| :---: | :---: |
| ![pumposter day mode home](screenshots/top_day_mode.png) | ![pumposter scan results day mode](screenshots/scan_results_day.png) |

| wallet card (day) | net pnl, mcap & txns (night) |
| :---: | :---: |
| ![wallet card day](screenshots/wallet_card_day.jpg) | ![net pnl and txns night](screenshots/pnl_txns_night.jpg) |

---

## what it actually does

### 1. common wallet finder across Solana, BSC & Robinhood Chain
Paste **2 to 4 contracts** (or tap `DEMO` on `BSC`, `HOOD`, or `SOL` to try it immediately).
- **Auto-detects the chain in the background** (`0x...` EVM or Base58 Solana mints), or tap `BSC` / `HOOD` / `SOL` to lock a chain.
- **Filters out routers, pools, and smart-contract noise** on EVM via batched bytecode checks, so you only see real wallets.
- **Catches exited traders**, not just people still holding the bag.

### 2. Solana (`SOL`) with zero API keys
Most Solana tools beg for a Helius/Birdeye key before showing anything. `pumposter` runs Solana **keyless** out of the box:
- **1-call multi-pool discovery:** Grabs pools, live price, and market cap across Pump.fun, PumpSwap, Raydium, and Meteora.
- **Parallel pool trades:** Pulls recent buys/sells with exact USD size, entry MCap, timestamps, and signatures.
- **Pure-JS ATA math + `getMultipleAccounts`:** Derives Associated Token Accounts locally in the browser in `<1ms` (using WebCrypto `SHA-256` + Ed25519 curve math) and checks up to 100 live balances in **1 RPC call** with `dataSlice(64, 8)`—no `429` spam.

### 3. filter by entry market cap (`<50K | <100K | <500K`) & buy size (`$50+ | $250+ | $1K+`)
- **Entry MCap (`ENTRY MC`):** Checks each wallet's earliest buy per coin and hides latecomers who aped after the pump.
- **Buy Size (`BUY SIZE`):** Filter out tiny pocket-change entries and focus on real size (`$50+`, `$250+`, `$1K+`).

### 4. side-by-side `TABLE` view
Compare every coin column side by side on mobile or desktop. The wallet column stays pinned on the left while each token column shows **entry market cap**, **buy/sell counts**, and **`HOLD` / `EXIT`** status.

### 5. exact Net PnL, hold time & GMGN direct links
Tap any wallet in `all address` or the table to inspect:
- **Enter time, exit time & hold duration**
- **Exact Net PnL (`$` and `%`)** computed from paired stablecoins (`USDT`, `USDC`, `BUSD`, `USD1`) and wrapped native (`WBNB`, `WETH`, `SOL`)
- **`FEE` slice tagging:** Tax/referral scraps don't masquerade as real entries
- **Clickable tx feed + `GMGN ↗`:** Every wallet, coin, and transaction jumps straight to `gmgn.ai` (`bsc`, `robinhood`, `sol`) or the block explorer.

### 6. find more common coins
Already found a juicy overlap? Tap **Find More Common Coin** to see what *other* low-cap coins those exact same wallets are buying right now.

### 7. mobile PWA + iPhone Taptic refresh + auto day/night
Install to your Home Screen for full-screen mode. Pull down from the top of the page for a **hard cache-busting refresh** (with native **iPhone Safari Taptic Engine haptic feedback** and Android vibration). Auto-switches between paper-white day mode and obsidian night mode, or tap `pumposter` in the top-left to flip manually.

---

## how it runs at $0 without dying to rate limits

- **Browser-direct architecture:** RPC and DEX calls fire from your own browser IP instead of a shared server bottleneck.
- **Smallest-coin-first cascade:** Scans the smaller/newer token first, then filters subsequent tokens on the node side.
- **Zero-copy binary slicing on Solana:** Uses `dataSlice` + `Uint8Array` decoding instead of bloated `jsonParsed` payloads.
- **Lazy receipt math & hot cache:** Only pulls EVM transaction receipts when needed, and caches repeat scans in memory for `<1ms` re-intersections.

---

## run locally

Requires Node.js 20+. Zero external npm runtime dependencies.

```bash
git clone https://github.com/LevCodeLab/pumposter.git
cd pumposter
npm start
```

Open `http://127.0.0.1:8787` in your browser.

Run integration tests:

```bash
npm test
```

## deploy to cloudflare pages & workers

```bash
wrangler pages deploy public --project-name=pumposter --branch=main
wrangler deploy
```

## links

- **Live App (Pages):** [https://pumposter.pages.dev](https://pumposter.pages.dev)
- **Worker Mirror:** [https://pumposter-app.hello-maturevats.workers.dev](https://pumposter-app.hello-maturevats.workers.dev)
- **GitHub:** [https://github.com/LevCodeLab/pumposter](https://github.com/LevCodeLab/pumposter)
