#!/usr/bin/env bash
# Automated mock-skopeo tests for scripts/deploy/verify-image-revisions.sh.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="${ROOT}/scripts/deploy/verify-image-revisions.sh"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

CONSOLE_DIGEST="sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
GATEWAY_DIGEST="sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

make_mock_skopeo() {
  local dir="$1"
  local console_rev="$2"
  local gateway_rev="$3"
  mkdir -p "${dir}"
  cat >"${dir}/skopeo" <<EOF
#!/usr/bin/env bash
set -euo pipefail
ref=""
for arg in "\$@"; do
  case "\${arg}" in
    docker://*) ref="\${arg}" ;;
  esac
done
if [[ "\${ref}" == *"clawql-dashboard@"* ]]; then
  if [[ -n "${console_rev}" ]]; then
    printf '{"config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}\n' "${console_rev}"
  else
    printf '{"config":{"Labels":{}}}\n'
  fi
elif [[ "\${ref}" == *"clawql-mcp@"* ]]; then
  if [[ -n "${gateway_rev}" ]]; then
    printf '{"config":{"Labels":{"org.opencontainers.image.revision":"%s"}}}\n' "${gateway_rev}"
  else
    printf '{"config":{"Labels":{}}}\n'
  fi
else
  echo "unexpected ref: \${ref}" >&2
  exit 1
fi
EOF
  chmod +x "${dir}/skopeo"
}

# (a) Matching revisions pass
MOCK_MATCH="${TMP_DIR}/match"
make_mock_skopeo "${MOCK_MATCH}" "935487511a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d" "935487511a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d"
OUT_FILE="${TMP_DIR}/gh-output"
: >"${OUT_FILE}"
PATH="${MOCK_MATCH}:${PATH}" \
  DOCKER_CONFIG="${TMP_DIR}/no-docker-cfg" \
  CONSOLE_DIGEST="${CONSOLE_DIGEST}" \
  GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
  GITHUB_OUTPUT="${OUT_FILE}" \
  bash "${SCRIPT}"
grep -q '^revision=935487511a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d$' "${OUT_FILE}"
echo "OK: matching org.opencontainers.image.revision passes"

# (b) Mismatched revisions fail with non-zero exit and clear message
MOCK_MISMATCH="${TMP_DIR}/mismatch"
make_mock_skopeo "${MOCK_MISMATCH}" "1111111111111111111111111111111111111111" "2222222222222222222222222222222222222222"
ERR_FILE="${TMP_DIR}/mismatch.err"
if PATH="${MOCK_MISMATCH}:${PATH}" \
  DOCKER_CONFIG="${TMP_DIR}/no-docker-cfg" \
  CONSOLE_DIGEST="${CONSOLE_DIGEST}" \
  GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
  bash "${SCRIPT}" 2>"${ERR_FILE}"; then
  echo "FAIL: expected mismatched revisions to fail" >&2
  exit 1
fi
grep -q "do not match" "${ERR_FILE}"
grep -q "1111111111111111111111111111111111111111" "${ERR_FILE}"
grep -q "2222222222222222222222222222222222222222" "${ERR_FILE}"
echo "OK: mismatched revisions rejected with clear error"

# (c) Missing revision label on console fails
MOCK_MISSING_CONSOLE="${TMP_DIR}/missing-console"
make_mock_skopeo "${MOCK_MISSING_CONSOLE}" "" "935487511a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d"
ERR_MISSING_C="${TMP_DIR}/missing-console.err"
if PATH="${MOCK_MISSING_CONSOLE}:${PATH}" \
  DOCKER_CONFIG="${TMP_DIR}/no-docker-cfg" \
  CONSOLE_DIGEST="${CONSOLE_DIGEST}" \
  GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
  bash "${SCRIPT}" 2>"${ERR_MISSING_C}"; then
  echo "FAIL: expected missing console revision label to fail" >&2
  exit 1
fi
grep -q "Missing or empty org.opencontainers.image.revision label on console" "${ERR_MISSING_C}"
echo "OK: missing console revision label rejected"

# (d) Missing revision label on gateway fails
MOCK_MISSING_GW="${TMP_DIR}/missing-gateway"
make_mock_skopeo "${MOCK_MISSING_GW}" "935487511a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d" ""
ERR_MISSING_G="${TMP_DIR}/missing-gateway.err"
if PATH="${MOCK_MISSING_GW}:${PATH}" \
  DOCKER_CONFIG="${TMP_DIR}/no-docker-cfg" \
  CONSOLE_DIGEST="${CONSOLE_DIGEST}" \
  GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
  bash "${SCRIPT}" 2>"${ERR_MISSING_G}"; then
  echo "FAIL: expected missing gateway revision label to fail" >&2
  exit 1
fi
grep -q "Missing or empty org.opencontainers.image.revision label on gateway" "${ERR_MISSING_G}"
echo "OK: missing gateway revision label rejected"

# (e) Malformed digest rejected before invoking skopeo
if PATH="${MOCK_MATCH}:${PATH}" \
  DOCKER_CONFIG="${TMP_DIR}/no-docker-cfg" \
  CONSOLE_DIGEST="sha256:bad" \
  GATEWAY_DIGEST="${GATEWAY_DIGEST}" \
  bash "${SCRIPT}" 2>/dev/null; then
  echo "FAIL: expected malformed digest to fail" >&2
  exit 1
fi
echo "OK: malformed digest rejected"

echo "test-verify-image-revisions OK"
