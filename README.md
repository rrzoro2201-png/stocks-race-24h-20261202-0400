# Momentum rotation bot — tokenized stocks 24h race

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/rrzoro2201-png/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/rrzoro2201-png/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

Entry for the make.fun bounty [Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400).

The bot ranks NVDAx, QQQx, SPYx and TSLAx every hour by a blended trailing return (120-minute plus half the 30-minute), gated by an EMA20/EMA60 trend filter and a minimum 0.4% two-hour gain. It holds the single strongest asset at up to half of equity, entering in two tranches, exiting on a 2% stop or an hourly rotation after a 60-minute minimum hold. Size scales down as drawdown deepens; a 10% drawdown flattens the book for two hours. Late in the window, small rotations top the trade count up to 24.

Run with the kit's local grader: `node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process`.
