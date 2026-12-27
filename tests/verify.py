import json
import random
import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

REQUIRED_FILES = [
    "index.html",
    "vercel.json",
    "css/studio.css",
    "js/egwalker.js",
    "js/dag-svg.js",
    "js/fuzz.js",
    "js/app.js",
    "README.md",
    "LICENSE",
    ".gitignore",
]

REQUIRED_SECURITY_HEADERS = {
    "Content-Security-Policy",
    "Strict-Transport-Security",
    "X-Content-Type-Options",
    "X-Frame-Options",
    "Referrer-Policy",
    "Permissions-Policy",
    "Cross-Origin-Opener-Policy",
    "Cross-Origin-Resource-Policy",
}

FORBIDDEN_JS_PATTERNS = [
    r"\beval\s*\(",
    r"\bnew\s+Function\s*\(",
    r"\bdocument\.write\s*\(",
    r"javascript:",
    r"\.innerHTML\b",
    r"\.outerHTML\b",
    r"\.insertAdjacentHTML\b",
]

def check_syntax_balance(source: str) -> bool:
    stack = []
    pairs = {")": "(", "]": "[", "}": "{"}
    i = 0
    n = len(source)
    while i < n:
        ch = source[i]
        if ch == "/" and i + 1 < n and source[i + 1] == "/":
            while i < n and source[i] != "\n":
                i += 1
            continue
        if ch == "/" and i + 1 < n and source[i + 1] == "*":
            i += 2
            while i + 1 < n and not (source[i] == "*" and source[i + 1] == "/"):
                i += 1
            i += 2
            continue
        if ch in ("'", '"', "`"):
            quote = ch
            i += 1
            while i < n:
                if source[i] == "\\":
                    i += 2
                    continue
                if source[i] == quote:
                    break
                i += 1
            i += 1
            continue
        if ch in "([{":
            stack.append(ch)
        elif ch in ")]}":
            if not stack or stack[-1] != pairs[ch]:
                return False
            stack.pop()
        i += 1
    return not stack


def comment_density(source: str) -> float:
    lines = source.splitlines()
    if not lines:
        return 0.0
    comment_lines = 0
    in_block = False
    for line in lines:
        s = line.strip()
        if not s:
            continue
        if in_block:
            comment_lines += 1
            if "*/" in s:
                in_block = False
        elif s.startswith("//"):
            comment_lines += 1
        elif s.startswith("/*"):
            comment_lines += 1
            if "*/" not in s:
                in_block = True
    non_empty = sum(1 for line in lines if line.strip())
    return comment_lines / non_empty if non_empty else 0.0


def mirror_egwalker_walk(events):
    by_id = {ev["id"]: ev for ev in events}
    ordered = sorted(events, key=lambda e: (e["lamport"], e["agent"], e["seq"]))
    items = []
    item_by_id = {}
    del_target = {}
    doc = []
    vp = set()

    def ancestors(start_ids):
        seen = set()
        stack = list(start_ids)
        while stack:
            eid = stack.pop()
            if eid in seen or eid not in by_id:
                continue
            seen.add(eid)
            for pid in by_id[eid]["parents"]:
                if pid not in seen:
                    stack.append(pid)
        return seen

    def find_prepare(pos):
        seen = 0
        for idx, it in enumerate(items):
            if it["p"] == 1:
                if seen == pos:
                    return idx, it
                seen += 1
        return None

    def prio(a, b):
        if a["lamport"] != b["lamport"]:
            return 1 if a["lamport"] > b["lamport"] else -1
        if a["agent"] != b["agent"]:
            return 1 if a["agent"] < b["agent"] else -1
        if a["seq"] != b["seq"]:
            return 1 if a["seq"] < b["seq"] else -1
        return 0

    for ev in ordered:
        target_vp = ancestors(ev["parents"])
        to_retreat = sorted(
            [by_id[eid] for eid in vp if eid not in target_vp],
            key=lambda e: (e["lamport"], e["agent"], e["seq"]),
            reverse=True,
        )
        to_advance = sorted(
            [by_id[eid] for eid in target_vp if eid not in vp],
            key=lambda e: (e["lamport"], e["agent"], e["seq"]),
        )
        for r in to_retreat:
            if r["op"]["type"] == "ins":
                item_by_id[r["id"]]["p"] = 0
            else:
                tid = del_target.get(r["id"])
                if tid is not None and item_by_id[tid]["p"] > 1:
                    item_by_id[tid]["p"] -= 1
            vp.remove(r["id"])
        for a in to_advance:
            if a["op"]["type"] == "ins":
                item_by_id[a["id"]]["p"] = 1
            else:
                tid = del_target.get(a["id"])
                if tid is not None and item_by_id[tid]["p"] >= 1:
                    item_by_id[tid]["p"] += 1
            vp.add(a["id"])

        if ev["op"]["type"] == "ins":
            left_ref = find_prepare(ev["op"]["pos"] - 1) if ev["op"]["pos"] > 0 else None
            origin_left = left_ref[1]["id"] if left_ref else None
            left_idx = left_ref[0] if left_ref else -1
            new_item = {
                "id": ev["id"],
                "agent": ev["agent"],
                "seq": ev["seq"],
                "lamport": ev["lamport"],
                "ch": ev["op"]["ch"],
                "originLeft": origin_left,
                "p": 1,
                "e": 1,
            }
            id_to_idx = {it["id"]: idx for idx, it in enumerate(items)}
            insert_idx = left_idx + 1
            while insert_idx < len(items):
                other = items[insert_idx]
                other_left = -1 if other["originLeft"] is None else id_to_idx[other["originLeft"]]
                if other_left < left_idx:
                    break
                if other_left == left_idx and prio(other, new_item) < 0:
                    break
                insert_idx += 1
            eff_pos = sum(1 for it in items[:insert_idx] if it["e"] == 1)
            items.insert(insert_idx, new_item)
            item_by_id[new_item["id"]] = new_item
            doc.insert(eff_pos, new_item["ch"])
        else:
            ref = find_prepare(ev["op"]["pos"])
            if ref is not None:
                t_idx, target = ref
                del_target[ev["id"]] = target["id"]
                target["p"] += 1
                if target["e"] == 1:
                    eff_pos = sum(1 for it in items[:t_idx] if it["e"] == 1)
                    target["e"] = 0
                    doc.pop(eff_pos)
        vp.add(ev["id"])
    return "".join(doc)


class EgWalkerStudioTests(unittest.TestCase):
    def read(self, rel: str) -> str:
        return (ROOT / rel).read_text(encoding="utf-8")

    def test_01_required_files_exist(self):
        for rel in REQUIRED_FILES:
            self.assertTrue((ROOT / rel).is_file(), f"Arquivo ausente: {rel}")

    def test_02_vercel_json_security_headers(self):
        data = json.loads(self.read("vercel.json"))
        self.assertIn("headers", data)
        rules = data["headers"]
        self.assertTrue(rules and rules[0]["source"] == "/(.*)")
        headers = {h["key"]: h["value"] for h in rules[0]["headers"]}
        self.assertTrue(REQUIRED_SECURITY_HEADERS.issubset(headers.keys()))
        csp = headers["Content-Security-Policy"]
        self.assertIn("script-src 'self'", csp)
        self.assertIn("style-src 'self'", csp)
        self.assertIn("object-src 'none'", csp)
        self.assertIn("frame-ancestors 'none'", csp)

    def test_03_no_inline_scripts_or_handlers(self):
        html = self.read("index.html")
        for match in re.finditer(r"<script\b([^>]*)>(.*?)</script>", html, re.S | re.I):
            attrs, body = match.group(1), match.group(2).strip()
            self.assertIn("src=", attrs, "Tag <script> inline encontrada")
            self.assertEqual(body, "", "Corpo inline em <script>")
        self.assertIsNone(re.search(r"\son[a-z]+\s*=", html, re.I), "Handler on*= encontrado")
        self.assertIsNone(re.search(r"\sstyle\s*=", html, re.I), "Atributo style inline encontrado")

    def test_04_no_external_urls(self):
        for rel in ["index.html", "css/studio.css", "js/egwalker.js", "js/dag-svg.js", "js/fuzz.js", "js/app.js"]:
            content = self.read(rel).replace("http://www.w3.org/2000/svg", "")
            self.assertNotIn("http://", content, f"URL http:// em {rel}")
            self.assertNotIn("https://", content, f"URL https:// em {rel}")

    def test_05_local_asset_references_valid(self):
        html = self.read("index.html")
        refs = re.findall(r'(?:src|href)="([^"]+)"', html)
        self.assertGreaterEqual(len(refs), 5)
        for ref in refs:
            self.assertTrue((ROOT / ref).is_file(), f"Referencia local invalida: {ref}")

    def test_06_no_forbidden_dom_sinks(self):
        for rel in ["js/egwalker.js", "js/dag-svg.js", "js/fuzz.js", "js/app.js"]:
            src = self.read(rel)
            for pattern in FORBIDDEN_JS_PATTERNS:
                self.assertIsNone(re.search(pattern, src), f"Padrao proibido {pattern} em {rel}")

    def test_07_dom_ids_referenced_in_app_exist(self):
        html = self.read("index.html")
        html_ids = set(re.findall(r'\bid="([^"]+)"', html))
        app = self.read("js/app.js")
        js_ids = set(re.findall(r'getElementById\("([^"]+)"\)', app))
        missing = js_ids - html_ids
        self.assertEqual(missing, set(), f"IDs ausentes no HTML: {missing}")

    def test_08_js_syntax_balance(self):
        for rel in ["js/egwalker.js", "js/dag-svg.js", "js/fuzz.js", "js/app.js"]:
            self.assertTrue(check_syntax_balance(self.read(rel)), f"Desbalanceamento sintatico em {rel}")

    def test_09_css_syntax_balance(self):
        css = self.read("css/studio.css")
        self.assertTrue(check_syntax_balance(css), "Desbalanceamento sintatico em studio.css")

    def test_10_core_egwalker_functions_present(self):
        src = self.read("js/egwalker.js")
        for fn in ["function retreat", "function advance", "function apply", "merge(", "computeFrontier", "walkEventGraph"]:
            self.assertIn(fn, src, f"Simbolo obrigatorio ausente em egwalker.js: {fn}")

    def test_11_dual_versions_vp_ve_implemented(self):
        src = self.read("js/egwalker.js")
        self.assertIn("prepareState", src)
        self.assertIn("effectState", src)
        self.assertIn("findItemByPreparePos", src)
        self.assertIn("countEffectVisibleBefore", src)

    def test_12_dag_svg_renderer_and_memory_chart(self):
        src = self.read("js/dag-svg.js")
        self.assertIn("createElementNS", src)
        self.assertIn("renderDag", src)
        self.assertIn("renderMemoryChart", src)
        self.assertIn("dag-svg", src)

    def test_13_fuzz_simulator_checks_permutations(self):
        src = self.read("js/fuzz.js")
        self.assertIn("runChaosFuzz", src)
        self.assertIn("200", src)
        self.assertIn("shuffle", src)
        self.assertIn("permutationsOk", src)

    def test_14_json_import_validation_limits(self):
        src = self.read("js/egwalker.js")
        self.assertIn("MAX_IMPORT_BYTES", src)
        self.assertIn("validateAndParseEventGraphJson", src)
        self.assertIn("exportEventGraphJson", src)

    def test_15_comment_density_low(self):
        for rel in ["js/egwalker.js", "js/dag-svg.js", "js/fuzz.js", "js/app.js"]:
            density = comment_density(self.read(rel))
            self.assertLess(density, 0.12, f"Densidade alta de comentarios ({density:.2%}) em {rel}")

    def test_16_readme_format_and_vercel_docs(self):
        readme = self.read("README.md")
        emoji_re = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]")
        self.assertIsNone(emoji_re.search(readme), "Emoji encontrado no README.md")
        self.assertIn("Vercel", readme)

    def test_17_license_and_gitignore(self):
        lic = self.read("LICENSE")
        self.assertIn("MIT License", lic)
        self.assertIn("2026 Carlos", lic)
        gi = self.read(".gitignore")
        self.assertIn("__pycache__/", gi)
        self.assertIn("*.pyc", gi)

    def test_18_egwalker_convergence_mirror_fuzz(self):
        rng = random.Random(202504)
        peers = {name: {"doc": "", "events": {}, "frontier": [], "seq": 0, "lamport": 0} for name in ("alice", "bob", "carol")}
        alphabet = "abcdef0123 "

        def local_edit(name, is_del):
            p = peers[name]
            parents = sorted(p["frontier"])
            lamport = max([p["lamport"]] + [p["events"][pid]["lamport"] for pid in parents]) + 1
            eid = f"{name}:{p['seq']}"
            if is_del and p["doc"]:
                pos = rng.randrange(len(p["doc"]))
                op = {"type": "del", "pos": pos}
                p["doc"] = p["doc"][:pos] + p["doc"][pos + 1:]
            else:
                pos = rng.randrange(len(p["doc"]) + 1)
                ch = rng.choice(alphabet)
                op = {"type": "ins", "pos": pos, "ch": ch}
                p["doc"] = p["doc"][:pos] + ch + p["doc"][pos:]
            ev = {"id": eid, "agent": name, "seq": p["seq"], "lamport": lamport, "parents": parents, "op": op}
            p["seq"] += 1
            p["lamport"] = lamport
            p["events"][eid] = ev
            p["frontier"] = [eid]

        def sync(dst_name, src_name):
            dst, src = peers[dst_name], peers[src_name]
            for eid, ev in src["events"].items():
                if eid not in dst["events"]:
                    dst["events"][eid] = ev
                    dst["lamport"] = max(dst["lamport"], ev["lamport"])
            heads = set(dst["events"].keys())
            for ev in dst["events"].values():
                for pid in ev["parents"]:
                    heads.discard(pid)
            dst["frontier"] = sorted(heads)
            dst["doc"] = mirror_egwalker_walk(list(dst["events"].values()))

        for ch_i, ch in enumerate("ola mundo"):
            local_edit("alice", False)
            peers["alice"]["events"][f"alice:{ch_i}"]["op"]["ch"] = ch
        sync("bob", "alice")
        sync("carol", "alice")

        for _ in range(200):
            who = rng.choice(("alice", "bob", "carol"))
            local_edit(who, rng.random() < 0.35)
            if rng.random() < 0.15:
                a, b = rng.sample(("alice", "bob", "carol"), 2)
                sync(a, b)

        for a, b in (("alice", "bob"), ("alice", "carol"), ("bob", "alice"), ("carol", "alice")):
            sync(a, b)

        docs = [peers[n]["doc"] for n in ("alice", "bob", "carol")]
        self.assertEqual(docs[0], docs[1])
        self.assertEqual(docs[1], docs[2])

        all_events = list(peers["alice"]["events"].values())
        for _ in range(4):
            shuffled = all_events[:]
            rng.shuffle(shuffled)
            self.assertEqual(mirror_egwalker_walk(shuffled), docs[0])


if __name__ == "__main__":
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(EgWalkerStudioTests)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    sys.exit(0 if result.wasSuccessful() else 1)
