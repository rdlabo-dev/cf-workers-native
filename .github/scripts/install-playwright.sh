#!/usr/bin/env bash
set -euo pipefail

if [[ "${RUNNER_OS:-}" == "Linux" ]]; then
  # Playwright's dependencies come from Ubuntu. A failing Microsoft feed on
  # hosted images otherwise aborts apt-get update before installation starts.
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    paused=()
    restore_feeds() {
      local source
      for source in "${paused[@]}"; do
        sudo mv -- "$source.playwright-disabled" "$source"
      done
    }
    trap restore_feeds EXIT
    for source in /etc/apt/sources.list.d/microsoft-prod.{list,sources}; do
      if [[ -f "$source" && ! -e "$source.playwright-disabled" ]]; then
        sudo mv -- "$source" "$source.playwright-disabled"
        paused+=("$source")
      fi
    done
  fi
  # A single unreachable mirror can exhaust the job before browsers are installed.
  # APT tries either public mirror first, then the Ubuntu archive as a fallback.
  {
    printf '%s\tpriority:1\n' 'https://mirrors.edge.kernel.org/ubuntu/' 'https://mirror.math.princeton.edu/pub/ubuntu/'
    printf '%s\n' 'https://archive.ubuntu.com/ubuntu/'
  } | sudo tee /etc/apt/apt-mirrors.txt >/dev/null
  for sources in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
    if [[ -f "$sources" ]]; then
      sudo sed -E -i \
        's#https?://(azure\.)?archive\.ubuntu\.com/ubuntu/?([[:space:]]|$)#mirror+file:/etc/apt/apt-mirrors.txt\2#g' \
        "$sources"
    fi
  done
fi

npx playwright install --with-deps "$@"
