#!/usr/bin/env bash
#
# post-comments.sh — Create or submit GitHub PR reviews from markdown or JSON
#
# Usage:
#   post-comments.sh create <owner> <repo> <pr> <comment-file> [pending|comment|request-changes|approve] [--dry-run]
#   post-comments.sh submit <owner> <repo> <pr> <review-id> <comment|request-changes|approve>

set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage:
  post-comments.sh create <owner> <repo> <pr> <comment-file> [pending|comment|request-changes|approve] [--dry-run]
  post-comments.sh submit <owner> <repo> <pr> <review-id> <comment|request-changes|approve>
EOF
}

die() {
  echo "[ERROR] $1" >&2
  exit "${2:-2}"
}

validate_repo_pr() {
  local owner="$1"
  local repo="$2"
  local pr="$3"
  if [[ ! "$owner" =~ ^[A-Za-z0-9_.-]+$ || "$owner" == "." || "$owner" == ".." ]]; then
    die "Invalid owner '$owner'." 2
  fi
  if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+$ || "$repo" == "." || "$repo" == ".." ]]; then
    die "Invalid repo '$repo'." 2
  fi
  if [[ ! "$pr" =~ ^[1-9][0-9]*$ ]]; then
    die "Invalid pull request number '$pr': expected positive integer." 2
  fi
}

mode_to_event() {
  local mode="$1"
  local allow_pending="$2"
  case "$mode" in
    pending)
      if [[ "$allow_pending" != "1" ]]; then
        echo "[ERROR] Invalid submit mode 'pending'. Expected: comment, request-changes, or approve." >&2
        exit 2
      fi
      printf ''
      ;;
    comment)
      printf 'COMMENT'
      ;;
    request-changes)
      printf 'REQUEST_CHANGES'
      ;;
    approve)
      printf 'APPROVE'
      ;;
    *)
      echo "[ERROR] Unknown mode '$mode'." >&2
      usage
      exit 2
      ;;
  esac
}

parse_markdown_to_json() {
  local file="$1"
  local commit_id="$2"
  local event="$3"

  awk '
    BEGIN {
      RS_CHAR = sprintf("%c", 30)
      US_CHAR = sprintf("%c", 31)
      fence = 0
      in_section = 0
      skip = 0
      skip_rest = 0
      path = ""
      line_num = 0
      side = "RIGHT"
      body = ""
      has_body = 0
    }
    function flush_section() {
      if (in_section && !skip && has_body) {
        printf "%s%s%d%s%s%s%s%s", path, US_CHAR, line_num, US_CHAR, side, US_CHAR, body, RS_CHAR
      }
    }
    {
      sub(/\r$/, "")
      if (skip_rest) {
        next
      }
    }
    /^[ \t]*```/ {
      if (in_section && !skip) {
        body = (has_body ? body "\n" $0 : $0)
        has_body = 1
      }
      fence = !fence
      next
    }
    fence {
      if (in_section && !skip) {
        body = (has_body ? body "\n" $0 : $0)
        has_body = 1
      }
      next
    }
    /^[ \t]*(\*\*|_)?Dropped for budget(\*\*|_)?:/ {
      flush_section()
      in_section = 0
      skip_rest = 1
      next
    }
    /^## +/ {
      flush_section()
      in_section = 1
      skip = 0
      path = ""
      line_num = 0
      side = "RIGHT"
      body = ""
      has_body = 0

      heading = $0
      sub(/^## +/, "", heading)
      if ((heading ~ /~~/ && (heading ~ /ADDRESSED/ || heading ~ /DROPPED/)) ||
          heading ~ /-[ \t]*(ADDRESSED|DROPPED)[ \t]*$/ ||
          heading ~ /^(\*\*|_)?Dropped for budget/) {
        skip = 1
      }
      next
    }
    !in_section || skip {
      next
    }
    /^\*\*File:\*\*/ {
      raw = $0
      sub(/^\*\*File:\*\*[ \t]*/, "", raw)
      if (raw ~ /side[ \t]+LEFT/) {
        side = "LEFT"
      } else {
        side = "RIGHT"
      }
      gsub(/`/, "", raw)
      sub(/^[ \t]+/, "", raw)
      sub(/[ \t].*$/, "", raw)
      if (match(raw, /:[0-9]+(-[0-9]+)?$/)) {
        path = substr(raw, 1, RSTART - 1)
        range_part = substr(raw, RSTART + 1)
        sub(/^[0-9]+-/, "", range_part)
        line_num = range_part + 0
      }
      next
    }
    /^[ \t]*\*\*General\*\*[ \t]*$/ {
      next
    }
    /^[ \t]*---+[ \t]*$/ {
      next
    }
    {
      body = (has_body ? body "\n" $0 : $0)
      has_body = 1
    }
    END {
      flush_section()
    }
  ' "$file" | jq -Rs --arg commit_id "$commit_id" --arg event "$event" '
    def trim: sub("^\\s+"; "") | sub("\\s+$"; "");
    split("\u001e")
    | map(
        select(length > 0)
        | split("\u001f")
        | {
            path: .[0],
            line: (.[1] | tonumber),
            side: .[2],
            body: ((.[3] // "") | trim)
          }
        | select((.body | length) > 0)
      ) as $items
    | {
        commit_id: $commit_id,
        body: ([$items[] | select(.path == "" or .line <= 0) | .body] | join("\n\n")),
        comments: [
          $items[]
          | select(.path != "" and .line > 0)
          | { path: .path, line: .line, side: .side, body: .body }
        ]
      }
    | if $event != "" then . + { event: $event } else . end
  '
}

SUBCMD="${1:-}"
if [[ -z "$SUBCMD" ]]; then
  usage
  exit 2
fi
shift

case "$SUBCMD" in
  create)
    if [[ $# -lt 4 ]]; then
      usage
      exit 2
    fi
    OWNER="$1"
    REPO="$2"
    PR="$3"
    COMMENT_FILE="$4"
    shift 4
    validate_repo_pr "$OWNER" "$REPO" "$PR"

    MODE="pending"
    MODE_SET=0
    DRY_RUN=0
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--dry-run" ]]; then
        DRY_RUN=1
      elif [[ $MODE_SET -eq 0 && "$1" != --* ]]; then
        MODE="$1"
        MODE_SET=1
      else
        echo "[ERROR] Unexpected argument '$1'." >&2
        usage
        exit 2
      fi
      shift
    done

    if [[ ! -f "$COMMENT_FILE" ]]; then
      echo "[ERROR] Comment file not found: $COMMENT_FILE" >&2
      exit 1
    fi

    EVENT="$(mode_to_event "$MODE" "1")"
    COMMIT_ID="${OK_PR_REVIEW_HEAD_SHA:-}"
    if [[ -z "$COMMIT_ID" ]]; then
      COMMIT_ID="$(gh api "repos/$OWNER/$REPO/pulls/$PR" --jq '.head.sha')"
    fi
    if [[ -z "$COMMIT_ID" ]]; then
      echo "[ERROR] Failed to resolve head commit SHA for $OWNER/$REPO#$PR" >&2
      exit 1
    fi

    if [[ "$COMMENT_FILE" == *.json ]]; then
      PAYLOAD="$(jq --arg commit_id "$COMMIT_ID" --arg event "$EVENT" '
        {
          commit_id: $commit_id,
          body: (.body // ""),
          comments: ((.comments // []) | map(del(.subject_type, .position)))
        }
        | if $event != "" then . + { event: $event } else . end
      ' "$COMMENT_FILE")"
    else
      PAYLOAD="$(parse_markdown_to_json "$COMMENT_FILE" "$COMMIT_ID" "$EVENT")"
    fi

    if [[ $DRY_RUN -eq 1 ]]; then
      echo "DRY RUN - no review API call made" >&2
      printf '%s\n' "$PAYLOAD"
      exit 0
    fi

    gh api --method POST "repos/$OWNER/$REPO/pulls/$PR/reviews" --input - <<< "$PAYLOAD"
    ;;

  submit)
    if [[ $# -ne 5 ]]; then
      usage
      exit 2
    fi
    OWNER="$1"
    REPO="$2"
    PR="$3"
    REVIEW_ID="$4"
    MODE="$5"
    validate_repo_pr "$OWNER" "$REPO" "$PR"
    if [[ ! "$REVIEW_ID" =~ ^[0-9]+$ ]]; then
      die "Invalid review ID '$REVIEW_ID': expected numeric ID." 2
    fi

    EVENT="$(mode_to_event "$MODE" "0")"
    jq -n --arg event "$EVENT" '{ event: $event }' \
      | gh api --method POST "repos/$OWNER/$REPO/pulls/$PR/reviews/$REVIEW_ID/events" --input -
    ;;

  *)
    echo "[ERROR] Unknown subcommand '$SUBCMD'." >&2
    usage
    exit 2
    ;;
esac
