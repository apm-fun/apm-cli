# Orders Reference

Supported chains: `solana`, `bsc`, `robinhood` (spot) and `hyperliquid` (perp and spot).

## Scopes and Safety

- OAuth trade scopes (`orders:buy`, `orders:sell`, `orders:cancel`, `orders:leverage`) are unchecked by default on the consent page and require 2FA to enable. Operations outside your grant are absent from `ops` and report a missing-permission error if called.
- Inspect granted scopes first:
  ```bash
  npx -y @apm-fun/cli@0.3.0 status
  ```
- APM does not show a per-order web confirmation dialog. Always recap chain, wallet, token, side, amount, and slippage, and get explicit user confirmation before executing.
- **Always use `order buy` / `order sell` / `order cancel` — generic `call` refuses `placeCellOrder`, `cancelCellOrder`, `placeHLOrder` and `cancelHLOrder`**, so the local order journal and unknown-outcome handling are never bypassed.
- **Never set `APM_MCP_URL` or read `~/.config/apm-fun/credentials.json`.**

## Solana, BSC and Robinhood Spot Orders

Inspect required body fields from the live server schema:
```bash
npx -y @apm-fun/cli@0.3.0 schema placeCellOrder
```

Place an order (the CLI generates a `request_id` and records `chain` + `request_id` + body params in `~/.config/apm-fun/order-journal.jsonl` before sending):
```bash
npx -y @apm-fun/cli@0.3.0 order buy --chain solana --json '{"wallet":"...","token":"...","amount":"0.1","kind":"market","slippage_bps":100}'
npx -y @apm-fun/cli@0.3.0 order sell --chain bsc --json '{"wallet":"...","token":"...","amount":"50","kind":"market","slippage_bps":100}'
```

Amounts: a buy `amount` is in the chain's native coin (SOL, BNB, ETH). A sell `amount` is a percentage of the wallet's current balance of that token, in (0, 100] — `"50"` sells half, `"100"` sells everything. It is never a token quantity.

## Hyperliquid

Inspect `npx -y @apm-fun/cli@0.3.0 schema placeHLOrder`. Use the [HL account](hyperliquid.md) `address` from `getPerpAccount` as `wallet` (0x + 40 hex digits). Set `market` to `perp` or `spot` and preserve the case of `coin` (e.g. `BTC`, `xyz:TSLA`, `PURR/USDC`, `@107`). Pass only the order body to `--json`. The CLI sets `side` and `request_id` and journals the placement before sending.

**A perp sell opens or adds to a short unless reduce-only.** Confirm account, market, coin, direction, size, leverage, margin mode, reduce-only, kind, prices and slippage. Check the position before closing. Leverage and margin mode affect every task and position on the same account and coin.

- Choose exactly one of `size` (coin units), `notional_usd` (USDC) or `close_percent` (over 0 through 100). On perps, set `reduce_only: true` to prevent opening or flipping a position. `close_percent`, `take_profit` and `stop_loss` imply reduce-only.
- Market orders default to `slippage_bps` 100 (1%). Only market orders accept it (0–9999). For `limit` set `limit_price` and optionally `time_in_force` (`gtc|ioc|alo`). For `take_profit` or `stop_loss` set `trigger_price` and omit `notional_usd`.
- Use `orders:buy` for spot buys or any perp order that can open/add, including opening a short. Use `orders:sell` for spot sells and reduce-only perps. Add `orders:leverage` when sending `leverage` or `margin_mode`. Set them together only on perp opens/adds. Status requires `orders:read` and cancellation requires `orders:cancel`.

Replace the sample wallet and prices. Confirm each action separately.

```bash
# Open a BTC perp long with attached take-profit and stop-loss
npx -y @apm-fun/cli@0.3.0 order buy --chain hyperliquid --json '{"wallet":"0x1111111111111111111111111111111111111111","market":"perp","coin":"BTC","kind":"market","notional_usd":"100","leverage":2,"margin_mode":"isolated","take_profit_price":"110000","stop_loss_price":"90000","slippage_bps":100}'
# Close the entire long (use buy to close a short)
npx -y @apm-fun/cli@0.3.0 order sell --chain hyperliquid --json '{"wallet":"0x1111111111111111111111111111111111111111","market":"perp","coin":"BTC","close_percent":100}'
```

HTTP 200 with `status: "failed"` and `error_code` is a refusal: the CLI exits 1 with `error` set to the `error_code` (or `ORDER_FAILED` when the server sends none) and journals it as `rejected`. Nothing executed, though leverage sent with the order may have changed. `accepted`, `open`, `triggered`, `submitted` or `landed` indicate acceptance. Check fills separately.

On `502 DELIVERY_OUTCOME_UNKNOWN` (exit 2), use `error.order_id` surfaced as `order_id` to check live status (`getHLOrderStatus`). If `outcome_unknown` is true, the order is still resolving. **Do not re-place it.** For a placement retry, use only the printed `retry_command`. Changed parameters with the same ID cause `409 REQUEST_ID_REUSED`.

```bash
npx -y @apm-fun/cli@0.3.0 order status <order_id> --chain hyperliquid
```

Before `npx -y @apm-fun/cli@0.3.0 order cancel <order_id> --chain hyperliquid` (`cancelHLOrder`), identify any TP/SL protection order and warn that cancellation also removes attached TP/SL. Get explicit confirmation. For `409 ORDER_NOT_CANCELLABLE` or `CANCEL_REJECTED`, check status. Retry cancellation only if still open (`error.status` of `open`) and authorization is valid.

**`AGENT_NOT_AUTHORIZED`** appears in `error_code` on a failed order or rejected leverage change, or in the server's `error.rejection_code` on `409 CANCEL_REJECTED` (CLI path `error.response.error.rejection_code`). APM's trading authorization on the HL account expired or was revoked. Placing, cancelling, closing and copying all stop. Do not retry, reopen the account or deposit. Tell the user that open positions and resting orders remain on Hyperliquid. Ask them to contact APM support.

## Unknown Placement Outcomes (Exit Code 2)

The CLI reports a definite placement error (`exit 1`) on a pre-send error (not logged in, origin mismatch, refresh/connect failure, pre-send journal failure), missing permission, a server `-32602` input-validation rejection, a `4xx` server envelope, or an `order buy|sell` `2xx` answer whose order `status` is `failed` (on every chain). `order status` and `order cancel` report a `failed` order with exit 0. For `order buy|sell`, success (`exit 0`) requires a `2xx` server envelope with an order status other than `failed`.

**Every other outcome after `tools/call` is sent exits with code `2` (`outcome_unknown`)**:
- Any `5xx` server envelope (`500`, `502 cell_gateway_unavailable`, `502 DELIVERY_OUTCOME_UNKNOWN`, `502 EXECUTOR_UNAVAILABLE`, `503`, `504`, etc.)
- Any unparseable, empty, non-envelope, or `1xx`/`3xx` tool result
- Any thrown transport, timeout, disconnect, or HTTP error after `tools/call` is sent

When exit code `2` occurs:
- **Never generate a new `request_id`** to retry.
- If `request_id` was lost, recover it from `~/.config/apm-fun/order-journal.jsonl`.
- If an `order_id` was returned, check live status first:
  ```bash
  npx -y @apm-fun/cli@0.3.0 order status <order_id> --chain <chain>
  ```
- To retry safely within the idempotency window, run the exact `retry_command` printed by the CLI (same `--chain`, same `--request-id`, identical `--json`).

## Cancel and Status

On Solana, BSC and Robinhood, before cancelling (`cancelCellOrder`), inspect live status (`getCellOrderStatus`) and confirm with the user that it is **not** a TP/SL protection order they want to keep:
```bash
npx -y @apm-fun/cli@0.3.0 order status <order_id> --chain solana
npx -y @apm-fun/cli@0.3.0 order cancel <order_id> --chain solana
```

Any `5xx` response (including `502 EXECUTOR_UNAVAILABLE` or `502 cell_gateway_unavailable`) or thrown error during cancel exits with code `2` (`outcome_unknown`): check `order status` and retry cancel with the same `order_id` if still open.
