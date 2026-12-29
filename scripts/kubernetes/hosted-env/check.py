#!/usr/bin/env python3
"""Compare the environment variables that the hosted console and gateway read with
the ones the chart sets. Run by ../test-helm-hosted-env-templates.sh. See decisions.yaml."""

import json
import re
import sys
from pathlib import Path

import yaml

HERE = Path(__file__).parent
ROOT = HERE.parents[2]
APPS = {
    # pod: (Deployment name, source directory, package.json with its dependencies)
    "console": ("clawql-mcp-http-dashboard", "apps/dashboard/src", "apps/dashboard/package.json"),
    "gateway": ("clawql-mcp-http", "src", "package.json"),
}
# Tests, command-line tools and benchmarks do not run in the pods.
SKIP = re.compile(
    r"\.(test|spec|bench|d)\.ts|cli\.ts$|/eval"
    r"|/(__tests__|e2e|fixtures|test-utils|testing|tests?|cli|bench|benchmarks|onboarding)/"
)
NAME = r"[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+"
READS = [
    re.compile(rf"[eE]nv\??\.({NAME})\b"),
    re.compile(rf"[eE]nv\s*(?:\?\.)?\[\s*[\"']({NAME})[\"']"),
    re.compile(rf"\benv\w*\(\s*(?:\w+\s*,\s*)?[\"']({NAME})[\"']", re.I),
    re.compile(r"[\"'](CLAWQL_[A-Z0-9_]*[A-Z0-9])[\"']"),
]
COMMENTS = re.compile(r"/\*.*?\*/|(?<!:)//[^\n]*", re.S)
# A missing credential usually fails quietly, so these are never taken from the baseline.
CREDENTIAL = re.compile(
    r"(KEY|SECRET|TOKEN|PASS|PASSWORD|PEM|CREDENTIALS?|CLIENT_ID|AUTHKEY)(_|$)"
    r"|WEBHOOK_URL|NOTIFY|EMAIL|_DSN"
)


def names_in(source):
    text = COMMENTS.sub("", source)
    return {m.group(1) for pattern in READS for m in pattern.finditer(text)}


def read_by(source_dir, manifest):
    """Map each name to the first file that reads it, in the app and its workspace packages."""
    packages = {
        json.loads(p.read_text(encoding="utf-8"))["name"]: p.parent
        for p in ROOT.glob("packages/*/package.json")
    }
    dirs, todo = [ROOT / source_dir], [ROOT / manifest]
    while todo:
        meta = json.loads(todo.pop().read_text(encoding="utf-8"))
        for dep in {**meta.get("dependencies", {}), **meta.get("optionalDependencies", {})}:
            if dep in packages:
                package = packages.pop(dep)
                dirs.append(package / "src")
                todo.append(package / "package.json")
    found = {}
    for directory in dirs:
        for path in sorted(directory.rglob("*.ts*")):
            relative = str(path.relative_to(ROOT))
            if path.suffix in (".ts", ".tsx") and not SKIP.search(relative):
                for name in names_in(path.read_text(encoding="utf-8")):
                    found.setdefault(name, relative)
    return found


def set_by_chart(rendered):
    result = {}
    for doc in yaml.safe_load_all(rendered.read_text(encoding="utf-8")):
        if doc and doc["kind"] == "Deployment":
            for pod, (deployment, _, _) in APPS.items():
                if doc["metadata"]["name"] == deployment:
                    container = doc["spec"]["template"]["spec"]["containers"][0]
                    result[pod] = {entry["name"] for entry in container["env"]}
    return result


# The scanner must see the ways this code reads settings.
sample = """
  env.CLAWQL_A_ONE; process.env.CLAWQL_A_TWO?.trim(); input.env?.CLAWQL_A_THREE;
  env["CLAWQL_A_FOUR"]; envTrim(env, "OTHER_A_FIVE"); const K = "CLAWQL_A_SIX";
  // env.CLAWQL_NOT_READ
"""
expected = {f"{p}_A_{n}" for p, n in zip(["CLAWQL"] * 4 + ["OTHER", "CLAWQL"], "ONE TWO THREE FOUR FIVE SIX".split())}
assert names_in(sample) == expected, names_in(sample)

chart = set_by_chart(Path(sys.argv[1]))
assert set(chart) == set(APPS), f"the render has no {set(APPS) - set(chart)} Deployment"
reads = {pod: read_by(source, manifest) for pod, (_, source, manifest) in APPS.items()}
assert all(len(r) > 200 for r in reads.values()), "the scan found too little code"

decisions = yaml.safe_load((HERE / "decisions.yaml").read_text(encoding="utf-8"))
baseline = {
    name
    for line in (HERE / "baseline.txt").read_text(encoding="utf-8").splitlines()
    if not line.startswith("#")
    for name in line.split()
}
decided, failures = {}, []
for kind in ("missing", "not_needed"):
    for entry in decisions[kind]:
        for name in entry["names"].split():
            for pod in entry.get("pods", "console gateway").split():
                if (name, pod) in decided:
                    failures.append(f"{name} is listed twice for the {pod} in decisions.yaml")
                decided[name, pod] = kind

for pod, names in reads.items():
    other = chart["gateway" if pod == "console" else "console"]
    for name, path in sorted(names.items()):
        if name in chart[pod] or (name, pod) in decided:
            continue
        if name in other:
            why = "the chart sets it for the other pod only"
        elif CREDENTIAL.search(name):
            why = "the chart does not set it, and it looks like a credential"
        elif name not in baseline:
            why = "the chart does not set it"
        else:
            continue
        failures.append(f"the hosted {pod} reads {name} ({path}), but {why}")

for name in sorted({n for n, _ in decided}):
    pods = [pod for (n, pod) in decided if n == name]
    if not any(name in reads[pod] for pod in APPS):
        failures.append(f"{name} is in decisions.yaml, but no hosted code reads it any more: remove it")
    elif all(name in chart[pod] or name not in reads[pod] for pod in pods):
        failures.append(f"{name} is in decisions.yaml, but the chart now sets it: remove it")

if failures:
    print("FAIL: " + "\nFAIL: ".join(failures), file=sys.stderr)
    print(
        "\nSet the value in the chart (dashboard.managed), or record the decision in\n"
        "scripts/kubernetes/hosted-env/decisions.yaml.",
        file=sys.stderr,
    )
    sys.exit(1)

print("Hosted needs these, and the chart has no setting for them yet:")
for entry in decisions["missing"]:
    print(f"  {entry['names']} ({entry.get('pods') or entry['affects']}): {entry['effect'].strip()}")
print(f"OK: every other variable is set, decided or in the baseline ({len(set().union(*reads.values()))} names read)")
