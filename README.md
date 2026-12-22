# Agent Crypto Dashboard

Greek-language live-market crypto dashboard with automated paper trading.

## Market universe
The scanner and paper engine monitor ten spot markets: BTC, ETH, SOL, SUI, HBAR, XRP, LINK, AVAX, DOGE and LTC. Public GBP prices are retrieved from CoinGecko; the dashboard also uses public Binance market streams for live charting, order-book and trade-tape data.

## Paper engine
- £100 starting simulated capital.
- Seven sequential rule-based software modules: Scanner, Tide, Skeptic, Sizer, Trader, Risk and Diary.
- RSI(14) and SMA(20) calculated from persisted one-minute price samples.
- Candidate opportunities are ranked; the Trader can open at most one new paper position per engine cycle.
- Existing risk controls remain: £5 target order size, £10 per-asset cap, £40 total exposure cap, 5% stop-loss, 8% take-profit and £3 daily loss lock.
- Simulated fees and slippage are included.
- Account state, positions, closed trades, equity snapshots and agent decisions are persisted in the configured state file.

## Important limitations
- Paper trading only: no wallet connection, private keys, exchange credentials or real orders.
- The seven roles are rule-based software modules, not independent AI models.
- Market feeds and public API availability depend on third-party services and may be delayed or rate-limited.
- The engine runs on its configured server interval; it is not a tick-by-tick execution system.
- This is an educational simulation, not financial advice.

## Run
Requires Node.js 20 or later. Start with `npm start`.
