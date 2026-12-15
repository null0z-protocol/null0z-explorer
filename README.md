# Null0z explorer

The block explorer of the Null0z network, at [explorer.null0z.org](https://explorer.null0z.org). No part of the
protocol.

This repository is a published copy. Development is in
[null0z](https://github.com/null0z-protocol/null0z), at the same paths; issues and pull requests go there.

Its crates build inside [null0z](https://github.com/null0z-protocol/null0z), where they come from, at the same paths: clone null0z and run `cargo build` there.

## Parts

| Path | What it is |
|---|---|
| `crates/explorer` | The reader: follows one node over the encrypted link as a peer with no chain to give, and writes each block as a file of JSON |
| `site/explorer/feed.sh` | Posts the reader's files to the Worker, oldest first, and removes each once taken |
| `site/explorer/worker.js` | The explorer: a Cloudflare Worker, pages and a JSON API over D1 |
| `site/explorer/schema.sql` | The D1 database's tables |
| `site/explorer/wrangler.jsonc` | The Worker's settings; the database id is left for yours |

## Usage

The reader builds inside a clone of `null0z`, for one network:

```sh
cargo build --release -p explorer --features public-test-network
explorer <node address> <directory>
```

The Worker, from `site/explorer`:

```sh
npx wrangler d1 create null0z_explorer
npx wrangler d1 execute null0z_explorer --remote --file schema.sql
npx wrangler secret put INGEST_KEY
npx wrangler deploy
```

Put the database id `d1 create` prints in `wrangler.jsonc`. `DISCORD_WEBHOOK`, `TELEGRAM_TOKEN` and
`TELEGRAM_CHAT` are optional secrets for the day's figures. Then, beside the reader:

```sh
feed.sh <directory> <file holding the ingest key> [https://<your explorer>/ingest]
```

## Tests

`cargo test -p explorer` in `null0z`.

## Security

No key, webhook or database id is in these files: the Worker's are secrets set with `wrangler`. The reader
checks that headers follow each other and that each block is its header's; it trusts the node it follows for
the work, so it follows a node its operator runs.

## Licence

MIT.
