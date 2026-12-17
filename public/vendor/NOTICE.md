# Third-party notice — TradingView Lightweight Charts™

`lightweight-charts.js` in this directory is **TradingView Lightweight
Charts™ v4.2.3**, Copyright (c) 2025 TradingView, Inc., licensed under the
**Apache License 2.0** (https://www.apache.org/licenses/LICENSE-2.0). The
library's own license header ships inside the file, unmodified.

Attribution, kept deliberately:

- Both chart surfaces (the desk's token chart and the Price Index chart)
  create their charts with `layout.attributionLogo: true` — the
  TradingView logo stays on the chart.
- Each chart carries a visible credit line linking to
  https://www.tradingview.com/.

The library is vendored (served from this app, no CDN), and it renders
only this app's own OHLCV from `/api/markets/candles`. No market data
comes from TradingView.
