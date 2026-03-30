# qerko-osm-migration

TypeScript script for bulk updates of OSM `node` elements.

The script reads OSM node IDs from a CSV file (`node_id,cooperating`), fetches each node from the OSM API, and removes the `currency:XBT` tag when one of the rules below matches.
OSM API communication is implemented through `osm-api` (`osmlab/osm-api-js`).

## Rules

1. If `matchedRule1` (`description="3rd party app Qerko required for bitcoin payment"` and `currency:XBT=yes`), remove:
   - `currency:XBT`
   - `description`
2. If `matchedRule1` or `matchedRule2` (`payment:lightning:companion_app_url="https://www.qerko.com"` and `payment:lightning:requires_companion_app=yes`, together with `currency:XBT=yes`), also remove:
   - `payment:lightning:companion_app_url`
   - `payment:lightning:requires_companion_app`
   - `payment:lightning_contactless`
   - `payment:lightning`

`currency:XBT` is removed only when the tag is actually present on the object.
If `cooperating=1` for the node in the input CSV, the script also sets `payment:qerko=yes`.

## Installation

```bash
bun install
```

## Input File With IDs

Example `node-ids.txt`:

```text
# comments are allowed
123456789,0
987654321,1
```

## Run

```bash
export OSM_ACCESS_TOKEN="<oauth2_access_token>"
export OSM_USER_AGENT="qerko-osm-migration/1.0 (contact@example.com)"

bun run run -- --ids ./node-ids.txt --dry-run
```

After reviewing `dry-run`, execute the real update:

```bash
bun run run -- --ids ./node-ids.txt
```

## OAuth token (interactive fallback)

If `OSM_ACCESS_TOKEN` is not set, the script can acquire a token interactively:

```bash
export OSM_OAUTH_CLIENT_ID="<your_osm_oauth_client_id>"
# optional:
# export OSM_OAUTH_CLIENT_SECRET="<your_secret>"
# export OSM_OAUTH_REDIRECT_URI="urn:ietf:wg:oauth:2.0:oob"
# export OSM_OAUTH_SCOPE="write_api"
# export OSM_OAUTH_BASE_URL="https://www.openstreetmap.org"

bun run run -- --ids ./node-ids.txt --dry-run
```

The script prints an authorization URL, asks for the `code`, and exchanges it for an access token.

## CLI Parameters

- `--ids <file>` (required)
- `--dry-run` (no writes to OSM)
- `--api-base <url>` (default `https://api.openstreetmap.org`, also supports `/api/0.6` form)
- `--changeset-comment <text>`
- `--changeset-created-by <text>`
- `--stop-on-error`

Help:

```bash
bun run run -- --help
```
