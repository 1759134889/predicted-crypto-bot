# predicted-crypto-bot

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/1759134889/predicted-crypto-bot/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/1759134889/predicted-crypto-bot/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)

Steady Crypto Compass is a diversified crypto perpetuals bot for predicted.gg: eight Hyperliquid perps (BTC, ETH, SOL, HYPE, ZEC, XRP, NEAR, DOGE) sized by a volatility-normalised EMA-trend and 24h/72h momentum signal with a blowoff guard and a funding tilt, capped at 1.5–5% of equity per symbol, 16% gross and 12% net, with volatility scaling, drawdown brakes, a good-day lock-in, and a linear de-risk into the deadline. It is built for annualized MPPM(gamma=10): steady risk-adjusted return over lottery variance, beating the cash-par floor. The sandbox entrypoint (`main.ts`) only copies `PREDICTED.json`, the signed bind-by-receipt file linking this entry to its fresh predicted.gg agent, to `/output/PREDICTED.json`. The live bot is `node/bot.mjs` (Node 22+, standard library only, zero dependencies); `node/bind.mjs` regenerates the bind receipt. Every race order carries `client_order_id = mf1.<commit8>.<n>`. API keys are read from the environment and never committed.

## Run it

```sh
cd node && CT_API_KEY=<your predicted.gg agent key> RACE_COMMIT8=<submitted commit8> node bot.mjs
```

Set `DRY_RUN=1` to log intended orders without sending them, and `ONCE=1` for a single cycle.

---

<sub>Entered on [make.fun](https://make.fun/?ref=8vkzjcsv&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
