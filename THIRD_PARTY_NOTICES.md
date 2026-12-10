# Third-party and inherited source notices

## Easy_Cidaren workspace QR support

Upstream project: https://github.com/ularch/Easy_Cidaren

The source workspace carried the GNU General Public License, version 3, reproduced
in `LICENSE`. Its checked-in base revision was
`2ce37edca67fd04b183a2a550c9e71442c696dfb`.

The imported QR support was a local extension in that workspace, not a claim
that these files exist in the upstream revision. The import consists of:

- `tools/qr_provider.py`, adapted from `api/vocabgo_qr_login.py`.
- `tools/yyb_login_helper/protocol/*.go`, its tests, `go.mod`, and `build.sh`.
- `tools/yyb_login_helper/cmd/yyb_login_helper/main.go`, adapted from the workspace helper.

Modifications on 2026-12-11:

- Removed the VocabGo account exchange and unused Python crypto dependencies.
- Kept QR creation, polling, provider credential parsing, and mini-program exchange.
- Moved the provider signing parameter to the user's private configuration.
- Omitted the unused Go provider token-refresh client and all prebuilt binaries.
- Restricted the helper entry point to mini-program exchange, bounded its input and
  execution time, and suppressed raw provider errors.

The remaining Go protocol files retain their imported source. No personal
credentials, login tickets, account responses, or captures are included.

## HearHere personal workbench

The student web interface, task protocol client, and queue are extracted from the
author's local HearHere workbench. Modified on 2026-12-11 to use a single local
account, omit administration and multi-user tracking, and load private protocol
parameters from explicit configuration.

Copyright (C) 2026 HearHere Personal contributors.
Distributed under GPL-3.0-only; see `LICENSE`.
