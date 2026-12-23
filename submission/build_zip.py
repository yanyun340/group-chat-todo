"""把国赛 v2.0 完整提交材料打成网盘用 zip（零外部依赖、解压即跑 npm start / npm test）。

用法：
  python -I submission/build_zip.py

包含：
  - 完整前后端源码（index.html / styles.css / bg-shader.js / sw.js / manifest.json / src/ / server/）
  - 工程配置与文档（package.json / .env.example / render.yaml / README.md / PRD.md / AGENTS.md / CLAUDE.md / 使用说明.txt / demo.png）
  - 测试、评测与脚本（tests/ / eval/ / scripts/ / icons/ / sample-chat.txt / 群聊自动长截屏.bat）
  - 演进记录与交付文档（docs/ 含 9 条 Prompt 链、Claude对话记录-2026-10-23.md、话里有事-作品介绍文档.pdf）

严禁打包：
  - .env / data/ / .vscode/ / 传智杯剪辑/ / submission/_preview/ / *.docx / 任何真实密钥
"""
import os
import pathlib
import re
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "submission" / "话里有事-源码包.zip"
TMP = ROOT / "submission" / "话里有事-源码包.tmp.zip"

ROOT_FILES = [
    "index.html",
    "styles.css",
    "bg-shader.js",
    "manifest.json",
    "sw.js",
    "package.json",
    ".gitattributes",
    ".env.example",
    "render.yaml",
    "README.md",
    "PRD.md",
    "AGENTS.md",
    "CLAUDE.md",
    "sample-chat.txt",
    "使用说明.txt",
    "config.example.json",
    "demo.png",
    "群聊自动长截屏.bat",
    "Claude对话记录-2026-10-23.md",
]

INCLUDE_DIRS = [
    "src",
    "server",
    "tests",
    "eval",
    "scripts",
    "icons",
    "docs",
]

README_IMAGES = [
    "submission/images/v2-01-pipeline.png",
    "submission/images/v2-02-vision.png",
    "submission/images/v2-03-calendar.png",
    "submission/images/v2-04-digest.png",
    "submission/images/v2-06-eval.png",
    "submission/images/v2-07-kraft.png",
    "submission/images/v2-10-action-agent.png",
]

PDF = ROOT / "submission" / "话里有事-作品介绍文档.pdf"
SKIP_NAMES = {".env", ".DS_Store", "Thumbs.db"}
SKIP_DIR_NAMES = {"__pycache__", ".git", "node_modules", "_preview", "data", ".vscode"}
SKIP_SUFFIXES = {".pyc", ".pyo", ".docx", ".tmp"}
TEXT_SUFFIXES = {
    ".js", ".mjs", ".cjs", ".json", ".html", ".css", ".md", ".txt",
    ".yml", ".yaml", ".ps1", ".bat", ".example", ".svg", ".py",
}
REAL_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b")


def is_forbidden_env_file(name: str) -> bool:
    return name == ".env" or (name.startswith(".env.") and name != ".env.example")


def collect_files():
    entries = []
    seen = set()

    def add(path: pathlib.Path, arc: str):
        norm = arc.replace("\\", "/")
        if norm in seen:
            return
        seen.add(norm)
        entries.append((path, norm))

    for rel in ROOT_FILES:
        add(ROOT / rel, rel)

    for dirname in INCLUDE_DIRS:
        base = ROOT / dirname
        if not base.is_dir():
            raise SystemExit(f"缺少目录：{base}")
        for p in sorted(base.rglob("*")):
            if not p.is_file():
                continue
            if p.name in SKIP_NAMES or is_forbidden_env_file(p.name) or p.suffix.lower() in SKIP_SUFFIXES:
                continue
            if any(part in SKIP_DIR_NAMES for part in p.relative_to(ROOT).parts):
                continue
            add(p, str(p.relative_to(ROOT)))

    for rel in README_IMAGES:
        add(ROOT / rel, rel)

    add(PDF, PDF.name)
    return entries


def check_secrets(entries):
    leaks = []
    for path, arc in entries:
        if is_forbidden_env_file(path.name):
            leaks.append(f"禁止打包环境密钥文件: {arc}")
            continue
        if path.suffix.lower() not in TEXT_SUFFIXES:
            continue
        text = path.read_text(encoding="utf-8", errors="ignore")
        if REAL_KEY_RE.search(text):
            leaks.append(f"疑似真实 API Key: {arc}")
    if leaks:
        raise SystemExit("安全检查未通过：\n  - " + "\n  - ".join(leaks))


def main():
    entries = collect_files()
    missing = [str(p) for p, _ in entries if not p.exists()]
    if missing:
        raise SystemExit("缺少文件：" + ", ".join(missing))

    check_secrets(entries)

    try:
        with zipfile.ZipFile(TMP, "w", zipfile.ZIP_DEFLATED) as z:
            for path, arc in entries:
                z.write(path, arc)
        os.replace(TMP, OUT)
    except Exception:
        TMP.unlink(missing_ok=True)
        raise
    print("written:", OUT)
    print("files:", len(entries), "| size:", OUT.stat().st_size // 1024, "KB")


if __name__ == "__main__":
    main()
