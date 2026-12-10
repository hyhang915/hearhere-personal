#!/bin/sh
set -eu
cd "$(dirname "$0")"

output=yyb_login_helper
case "$(go env GOOS)" in
  windows) output=yyb_login_helper.exe ;;
esac

go build -trimpath -o "$output" ./cmd/yyb_login_helper
echo "Built $(pwd)/$output"
