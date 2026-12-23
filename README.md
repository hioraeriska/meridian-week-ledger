# Meridian Week Equities

Live US equities bot for the make.fun predicted-stocks-week-01 race on
predicted.gg: five NYSE sessions scored by annualized MPPM at gamma 10.

[![make.fun](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/c/predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/hioraeriska/meridian-week-ledger/rank.svg)](https://make.fun/c/predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/hioraeriska/meridian-week-ledger/reward.svg)](https://make.fun/c/predicted-stocks-week-01)

Bounty page: https://make.fun/c/predicted-stocks-week-01

## Strategy

Gamma 10 punishes variance far more than it rewards raw return, so the bot
trades like a cash-ballasted basket rather than a lottery ticket:

- Basket: SPY 34 / QQQ 26 / AAPL 14 / MSFT 13 / NVDA 13, tilted each
  tranche by intraday relative strength against SPY (clamped, floored).
- Exposure scales with the SPY tape (return from open, distance from the
  session average, 30-minute momentum): 8% gross on a weak tape up to 55%
  in a confirmed uptrend, 5% if SPY is down more than 0.8% on the day.
- Entries are staged across six tranches a session instead of one open
  print, so a single bad fill cannot define the week.
- Risk rails: flatten and halt for the day at -0.7% drawdown, cap exposure
  at 18% once the day is up 0.5%, cap at 15% inside the last 45 minutes,
  and flatten everything ten minutes before every close (12:50 ET on the
  24 Dec early close). No shorts, no leverage past the exposure cap.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>` from a
  persisted monotonic counter; the tag is also the idempotency key.

## Files

- `main.ts` — sandbox entrypoint; validates and copies `PREDICTED.json`.
- `bot.mjs` — the live bot (Node 22, standard library only).
- `bind.mjs` — deterministic bind-by-receipt; writes `PREDICTED.json`.
- `PREDICTED.json` — handle, resting bind order, signed receipt.

## Running

The bot reads its predicted.gg key from `CT_API_KEY` or an `AGENT_FILE`
(mode 600, outside the repo), the submitted commit prefix from
`RACE_COMMIT8`, and persists its order counter at `BOT_STATE`. No secret
is committed to this repository.
