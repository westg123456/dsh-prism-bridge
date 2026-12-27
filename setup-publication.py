"""Optional local setup for the publication tool. Run with Windows CPython 3.14 x64."""

import os
from pathlib import Path
import subprocess
import sys
import sysconfig
import tempfile

LOCK = """
contourpy==1.4.0 --hash=sha256:181bea01bc742734ae672fa00c717d855dd35e1f029536406538c52e7b0cd73d
cycler==0.12.1 --hash=sha256:85cef7cff222d8644161529808465972e51340599459b8ac3ccbac5a854e0d30
fonttools==4.69.1 --hash=sha256:84f2d9610b216bd13d2b9a2a26f0e7d31791f4564a7d5a8bc3048919ec2b678a
kiwisolver==1.5.1 --hash=sha256:f4167e87b397f273dc2356fcf1eaf50a6bac51e6105f45103ef7129c8efb0255
matplotlib==3.11.2 --hash=sha256:ecea603dd2fbf8242fd31a305a8b12a4ece2de28096870c65fdd0d1e35b8d9a6
numpy==2.5.2 --hash=sha256:7587f53dfbd5edc0f7b87c6217b4c6d2d1f2ef9c3da70bc1315e7db5f8d7ec9d
packaging==26.4 --hash=sha256:81383611a09c1bc0b08b76e0fd5829d7c6824c65b27a6aee339da133f4233ea2
pillow==12.3.0 --hash=sha256:fdafc9cce40277e0f7a0feabce0ee50dd2fa1800f3b38015e51296b5e814048d
pyparsing==3.3.4 --hash=sha256:908d480b884e4c8418067f47abf4c4a90ac920b2b4e9436d6ca18080337b2dac
pypdf==6.21.4 --hash=sha256:33e4fb41ca352810eb4e9838aa0d82d6888a5f8bf682f43e99cce5faa666255c
python-dateutil==4.0.0 --hash=sha256:a5e246f79eb80475e691bf93862cead98decd8a498cf53ba0516fcdc0f50dc1c
scipy==1.18.1 --hash=sha256:78a0d7c918e74a232394117160e7e3db503377572a45bcef8826e4ab8a35feba
tzdata==2026.6 --hash=sha256:0a10eec6e13ef16b627fabed9a5f2ba61a62b1c67f327305f4e7e412a70b4aec
"""


def run(*cmd):
    subprocess.run(list(map(str, cmd)), check=True)


def main():
    if sys.implementation.name != "cpython" or sys.version_info[:2] != (3,14) or sysconfig.get_platform() != "win-amd64" or sysconfig.get_config_var("Py_GIL_DISABLED"):
        sys.exit("Use standard CPython 3.14 x64 on Windows.")
    default = Path.home()/".dsh"/"prism-bridge"/"prism-science-py250"
    root = Path(os.environ.get("PRISM_BRIDGE_RUNTIME") or default)
    if not root.is_absolute() or root == root.parent:
        sys.exit("Choose an absolute environment directory.")
    if root.is_symlink() or root.is_junction():
        sys.exit("Use a dedicated non-linked environment directory.")
    marker = root/".prism-bridge-env"
    if root.exists() and (not marker.is_file() or marker.read_text() != "2.5.0"):
        sys.exit("Directory already in use. Choose another empty location via PRISM_BRIDGE_RUNTIME.")
    root.mkdir(parents=True,exist_ok=True)
    marker.write_text("2.5.0")
    print("Publication environment", root, flush=True)
    python = root/"Scripts"/"python.exe"
    if not python.is_file() or not (root/"pyvenv.cfg").is_file():
        run(sys.executable, "-I", "-m", "venv", root)
    run(python, "-I", "-c", "import sys; assert sys.prefix != sys.base_prefix")
    with tempfile.TemporaryDirectory() as tmp:
        req = Path(tmp)/"requirements.txt"
        req.write_text(LOCK,encoding="ascii")
        run(python, "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "install",
            "--only-binary=:all:", "--require-hashes", "--index-url", "https://pypi.org/simple", "-r", req)
    run(python, "-I", "-m", "pip", "--isolated", "check")
    run(python, "-I", "-B", "-c", "import scipy.optimize, matplotlib, numpy, PIL.Image, pypdf; print('Prism Bridge renderer ready')")


if __name__ == "__main__":
    main()
