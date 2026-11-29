#!/usr/bin/env python3
"""Build celld's native rusty_v8 archive. Print the path for RUSTY_V8_ARCHIVE."""
import argparse
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import sys
import tempfile

HERE = Path(__file__).resolve().parent
CRATE = "v8-152.1.0"
CRATE_SHA = "eb60870e5cff45e02719ab782f1c67507d33c4ef184755656bcc11a9795ccf83"
ICU = "d578f2e8b7bd5938e21cfb6bf15c079e0aa5b738"
RUST = "afbc96607d0e659715d803cc099607dd1737fc41"
ICU_SHA = "9f48c7f9c7c94d516a14870707e910ab94d75ae640ff6842c4af53276cd26ebe"
RUST_TREE = "9c5e933ac4a250904b0a531639c28777d9195f99"


def run(*args, **kwargs):
    subprocess.run(args, check=True, stdout=sys.stderr, **kwargs)


def download(url, dest, checksum, encoded=False):
    dest.parent.mkdir(parents=True, exist_ok=True)
    run("curl", "--fail", "--location", "--silent", "--show-error", "--retry", "3",
        "--output", dest, url)
    if encoded:
        dest.write_bytes(base64.b64decode(dest.read_bytes()))
    if checksum and hashlib.sha256(dest.read_bytes()).hexdigest() != checksum:
        raise RuntimeError(f"checksum mismatch for {url}")


def prepare(cache):
    with tempfile.TemporaryDirectory(dir=cache) as tmp:
        stage = Path(tmp)
        archive = stage / "crate"
        download(f"https://static.crates.io/crates/v8/{CRATE}.crate", archive, CRATE_SHA)
        run("tar", "xf", archive, "-C", stage)
        source = stage / CRATE
        download(f"https://chromium.googlesource.com/chromium/deps/icu/+/{ICU}/common/icudtl.dat?format=TEXT",
                 source / "third_party/icu/common/icudtl.dat", ICU_SHA, encoded=True)
        download(f"https://chromium.googlesource.com/chromium/src/third_party/rust/+archive/{RUST}/chromium_crates_io.tar.gz",
                 archive, None)
        # Gitiles tar headers can vary. Verify the files, modes and links
        # against the Git tree in the pinned chromium Rust commit.
        vendor = stage / "chromium_crates_io"
        vendor.mkdir()
        run("tar", "xf", archive, "-C", vendor)
        run("git", "init", "-q", cwd=vendor)
        run("git", "add", "--force", ".", cwd=vendor)
        tree = subprocess.check_output(["git", "write-tree"], cwd=vendor, text=True).strip()
        if tree != RUST_TREE:
            raise RuntimeError(f"unexpected chromium Rust tree {tree}")
        shutil.rmtree(vendor / ".git")
        destination = source / "third_party/rust/chromium_crates_io"
        if destination.exists():
            shutil.rmtree(destination)
        vendor.rename(destination)
        # These sources usually live under the enclosing celld workspace.
        with (source / "Cargo.toml").open("a") as manifest:
            manifest.write("\n[workspace]\n")
        # git apply searches parent directories for a worktree. Apply from
        # the extracted roots even if the cache lives inside another repo.
        for subdir, patch in [(source / "v8", "v8.patch"), (source, "rusty-v8.patch")]:
            run("git", "apply", HERE / patch, cwd=subdir,
                env={**os.environ, "GIT_CEILING_DIRECTORIES": str(subdir.parent)})
        source.rename(cache / "source")


ARM_LINUX = "aarch64-unknown-linux-gnu"


def checksum(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def checked_archive(directory):
    archive = directory / "librusty_v8.a"
    if (directory / "sha256").read_text().strip() != checksum(archive):
        raise RuntimeError(f"checksum mismatch for {archive}")
    return archive


def cache_key(rustc, target):
    inputs = {"rustc": rustc, "target": target}
    for name in ("CC", "CXX", "AR", "CLANG_BASE_PATH", "LIBCLANG_PATH", "GN_ARGS",
                 "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS", "DISABLE_CLANG", "V8_FORCE_DEBUG",
                 "SDKROOT", "DEVELOPER_DIR", "MACOSX_DEPLOYMENT_TARGET", "CXXFLAGS", "CFLAGS",
                 "RUSTC", "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "CARGO_BUILD_RUSTFLAGS",
                 "LDFLAGS", "CXXSTDLIB"):
        inputs[name] = os.environ.get(name)
    inputs.update({k: v for k, v in os.environ.items()
                   if k.startswith(("CARGO_TARGET_", "CC_", "CXX_", "AR_", "CFLAGS_", "CXXFLAGS_"))
                   and k != "CARGO_TARGET_DIR"})
    tools = {name: os.environ.get(name) or shutil.which(default) for name, default in
             (("CC", "cc"), ("CXX", "c++"), ("GN", "gn"), ("NINJA", "ninja"))}
    if inputs["CLANG_BASE_PATH"]:
        tools["clang"] = shlex.quote(str(Path(inputs["CLANG_BASE_PATH"]) / "bin/clang"))
    for name, command in tools.items():
        if command:
            inputs[name] = [command, subprocess.check_output(
                [*shlex.split(command), "--version"], text=True).strip()]
    if sys.platform == "darwin":
        for option in ("--show-sdk-path", "--show-sdk-version", "--show-sdk-build-version"):
            inputs[option] = subprocess.check_output(
                ["xcrun", "--sdk", os.environ.get("SDKROOT") or "macosx", option], text=True).strip()
        inputs["xcode"] = subprocess.check_output(["xcodebuild", "-version"], text=True)
    digest = hashlib.sha256(json.dumps(inputs, sort_keys=True).encode())
    for name in ("build.py", "v8.patch", "rusty-v8.patch"):
        digest.update((HERE / name).read_bytes())
    return target + "-" + digest.hexdigest()[:24]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target")
    parser.add_argument("--cache-key", action="store_true")
    args = parser.parse_args()
    compiler = os.environ.get("RUSTC") or "rustc"
    rustc = subprocess.check_output([compiler, "-vV"], text=True)
    host = next(line.split()[1] for line in rustc.splitlines() if line.startswith("host:"))
    target = args.target or host
    if host == target == ARM_LINUX:
        # Chromium publishes the Linux host tools only for x64. The release
        # workflow transfers the archive built for arm64 to its native runner.
        if not (HERE / ARM_LINUX).is_dir():
            parser.error("Linux arm64 requires the V8 archive cross-built on Linux x64 (see README.md)")
        print(checked_archive(HERE / ARM_LINUX))
        return
    if target != host and (target != ARM_LINUX or host != "x86_64-unknown-linux-gnu"):
        parser.error(f"unsupported cross build from {host} to {target}")
    key = cache_key(rustc, target)
    if args.cache_key:
        print(key)
        return
    root = Path(os.environ.get("CARGO_TARGET_DIR", HERE.parents[1] / "target")).resolve()
    cache = root / "workerd-v8" / key
    cache.mkdir(parents=True, exist_ok=True)
    with (cache / "lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        archive = cache / "librusty_v8.a"
        if not archive.exists():
            source = cache / "source"
            if not source.exists():
                prepare(cache)
            gn_args = "symbol_level=0" + (" use_glib=false" if sys.platform == "linux" else "")
            sysroot = subprocess.check_output([compiler, "--print", "sysroot"], text=True).strip()
            run("cargo", "build", "--release", "--locked", "--lib", "--target", target,
                "--target-dir", cache / "target", cwd=source,
                env={**os.environ, "RUSTUP_TOOLCHAIN": sysroot, "V8_FROM_SOURCE": "1",
                     "EXTRA_GN_ARGS": gn_args,
                     "RUSTY_V8_SRC_BINDING_PATH": str(source / f"gen/src_binding_release_{target}.rs")})
            built = cache / "target" / target / "release/gn_out/obj/librusty_v8.a"
            (cache / "sha256").write_text(checksum(built) + "\n")
            os.link(built, archive)
        print(checked_archive(cache))


if __name__ == "__main__":
    main()
