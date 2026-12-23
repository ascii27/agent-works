"""Merge semgrep rule folders into one JSON file: merge-rules.py <rules dir> <out file> <folder>...

semgrep loads each rule file separately, which took it over two minutes per review on the VM's two CPUs; one file takes
seconds. Run with semgrep's own Python, which has ruamel.yaml.
"""
import json
import os
import sys

from ruamel.yaml import YAML

src, out, folders = sys.argv[1], sys.argv[2], sys.argv[3:]
rules = []
for folder in folders:
    for top, _, names in sorted(os.walk(os.path.join(src, folder))):
        for name in sorted(names):
            if not name.endswith((".yaml", ".yml")) or name.endswith((".test.yaml", ".test.yml")):
                continue
            with open(os.path.join(top, name), encoding="utf-8") as f:
                docs = list(YAML(typ="safe").load_all(f))
            if len(docs) == 1 and isinstance(docs[0], dict) and isinstance(docs[0].get("rules"), list):
                prefix = os.path.relpath(top, src).replace(os.sep, ".")
                rules += [{**r, "id": f"{prefix}.{r['id']}"} for r in docs[0]["rules"]]
if len(rules) < 1000:
    sys.exit(f"only {len(rules)} rules found")
with open(out, "w", encoding="utf-8") as f:
    json.dump({"rules": rules}, f, default=str)
print(f"{len(rules)} rules")
