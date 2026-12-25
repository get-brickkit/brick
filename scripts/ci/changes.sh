#!/usr/bin/env bash
# Says what the files of a pull request can reach, so that a job skips its work instead of the whole job: a required
# check still reports, under its own name. Everywhere but on a pull request, everything runs.
#   packages=false  no file reaches the build or the tests of packages, scripts and examples
#   www=false       no file reaches the docs site either
# Needs a checkout with fetch-depth 2: the first parent of the merge commit is the base branch.
set -euo pipefail

packages=true
www=true
if [ "$GITHUB_EVENT_NAME" = pull_request ]; then
  changed=$(git diff --name-only --no-renames HEAD^1 HEAD)
  documents='[A-Z_]+\.md|banner-(dark|light)\.svg|packages/[a-z]+/(README|DESIGN)\.md|\.github/(ISSUE_TEMPLATE/.*|PULL_REQUEST_TEMPLATE\.md|FUNDING\.yml)'
  rest=$(grep -vE "^($documents)$" <<< "$changed" || true)
  # A document that is also code: a test and the site read it.
  if grep -qxF CHANGELOG.md <<< "$changed"; then rest+=$'\n'CHANGELOG.md; fi
  [ -n "$rest" ] || { www=false; packages=false; }
  # Only the site, without the docs pages and the scripts: tests outside www read and import those.
  grep -qvE '^www/' <<< "$rest" || grep -qE '^www/(content/docs|scripts)/' <<< "$rest" || packages=false
fi
printf 'packages=%s\nwww=%s\n' "$packages" "$www" | tee -a "$GITHUB_OUTPUT"
