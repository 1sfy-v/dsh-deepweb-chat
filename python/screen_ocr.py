#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Local Windows screen capture + Windows.Media.Ocr helper for dsh-deepweb-chat.

Privacy: images stay local. This script never touches the network and never
inspects browser cookies, tokens, or page DOM. It only reads pixels that are
currently visible on screen (or the visible portion of a matching window).
"""

import argparse
import asyncio
import ctypes
import ctypes.wintypes as wt
import json
import os
import sys
import tempfile
import time
from pathlib import Path


def _bootstrap_deps():
    root = Path(__file__).resolve().parent.parent
    candidates = [
        os.environ.get("DEEPWEB_CHAT_PYDEPS", ""),
        str(root / ".pydeps"),
        str(root / ".deps"),
    ]
    for c in candidates:
        if c and Path(c).is_dir() and c not in sys.path:
            sys.path.insert(0, c)


_bootstrap_deps()

try:
    from PIL import ImageGrab  # noqa: E402
except Exception as e:  # pragma: no cover - reported to the model as JSON
    ImageGrab = None
    _PIL_IMPORT_ERROR = repr(e)
else:
    _PIL_IMPORT_ERROR = None

try:
    from winsdk.windows.graphics.imaging import BitmapDecoder  # noqa: E402
    from winsdk.windows.media.ocr import OcrEngine  # noqa: E402
    from winsdk.windows.globalization import Language  # noqa: E402
    from winsdk.windows.storage import StorageFile, FileAccessMode  # noqa: E402
except Exception as e:  # pragma: no cover
    OcrEngine = None
    _WINSDK_IMPORT_ERROR = repr(e)
else:
    _WINSDK_IMPORT_ERROR = None


def enable_dpi_awareness():
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PROCESS_PER_MONITOR_DPI_AWARE
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def virtual_screen_rect():
    u = ctypes.windll.user32
    x = u.GetSystemMetrics(76)
    y = u.GetSystemMetrics(77)
    w = u.GetSystemMetrics(78)
    h = u.GetSystemMetrics(79)
    return [int(x), int(y), int(x + w), int(y + h)]


def list_visible_windows():
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

    def process_name(hwnd):
        try:
            pid = wt.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            h = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid.value)
            if not h:
                return ""
            try:
                buf = ctypes.create_unicode_buffer(2048)
                size = wt.DWORD(len(buf))
                if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                    return Path(buf.value).name.lower()
            finally:
                kernel32.CloseHandle(h)
        except Exception:
            pass
        return ""

    out = []
    EnumWindowsProc = ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)

    def callback(hwnd, _lparam):
        try:
            if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
                return True
            n = user32.GetWindowTextLengthW(hwnd)
            if n <= 0:
                return True
            buf = ctypes.create_unicode_buffer(n + 1)
            user32.GetWindowTextW(hwnd, buf, n + 1)
            rect = wt.RECT()
            if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                return True
            out.append({
                "hwnd": int(hwnd),
                "title": buf.value,
                "process": process_name(hwnd),
                "rect": [int(rect.left), int(rect.top), int(rect.right), int(rect.bottom)],
            })
        except Exception:
            pass
        return True

    user32.EnumWindows(EnumWindowsProc(callback), 0)
    return out


def intersect_rect(a, b):
    l = max(a[0], b[0])
    t = max(a[1], b[1])
    r = min(a[2], b[2])
    btm = min(a[3], b[3])
    if r <= l or btm <= t:
        return None
    return [l, t, r, btm]


def resolve_capture_rect(window_title=None, bbox=None, allowed_processes=None):
    vs = virtual_screen_rect()
    if window_title:
        needle = window_title.casefold()
        wins = list_visible_windows()
        allowed = {p.strip().lower() for p in (allowed_processes or []) if p.strip()}
        matches = []
        for w in wins:
            if allowed and w.get("process", "").lower() not in allowed:
                continue
            if needle in w["title"].casefold():
                vis = intersect_rect(w["rect"], vs)
                if vis:
                    area = (vis[2] - vis[0]) * (vis[3] - vis[1])
                    matches.append((area, w, vis))
        if not matches:
            titles = [f'{w["title"][:90]} ({w.get("process", "")})' for w in wins[:25]
                      if w["title"].strip() and (not allowed or w.get("process", "").lower() in allowed)]
            raise RuntimeError(
                "没有找到可见、未最小化且进程在白名单内的窗口，标题需包含："
                + window_title
                + "。允许的进程："
                + ", ".join(sorted(allowed))
                + "；当前匹配进程的可见窗口："
                + " | ".join(titles)
            )
        matches.sort(key=lambda x: x[0], reverse=True)
        _area, w, vis = matches[0]
        return vis, w["title"], w.get("process", "")
    if bbox:
        raw = [int(round(float(x))) for x in bbox]
        if len(raw) != 4 or raw[2] <= raw[0] or raw[3] <= raw[1]:
            raise RuntimeError("bbox 需要 [left, top, right, bottom]，且 right>left、bottom>top。")
        vis = intersect_rect(raw, vs)
        if not vis:
            raise RuntimeError(f"bbox {raw} 不在虚拟屏幕 {vs} 内。")
        return vis, None, ""
    return vs, None, ""


def _is_cjk_ideograph(ch):
    return "\u3400" <= ch <= "\u9fff" or "\uf900" <= ch <= "\ufaff"


_CJK_PUNCT = set("，。！？；：、（）《》【】「」『』〔〕…—·“”‘’")
_ASCII_CLOSERS = set(".,;:!?%)]}>")
_ASCII_OPENERS = set("([{<")


def join_ocr_words(words):
    """Windows OCR splits Chinese into single-character words; join naturally."""
    out = ""
    for word in words:
        w = str(word or "")
        if not w:
            continue
        if w.isspace():
            if out and not out.endswith(" "):
                out += " "
            continue
        if not out:
            out = w
            continue
        a = out[-1]
        b = w[0]
        cjk_a = _is_cjk_ideograph(a) or a in _CJK_PUNCT
        cjk_b = _is_cjk_ideograph(b) or b in _CJK_PUNCT
        if a.isspace():
            out += w
        elif cjk_a and cjk_b:
            out += w
        elif (cjk_a or cjk_b) and (a.isalnum() or b.isalnum()) and not (a in _CJK_PUNCT or b in _CJK_PUNCT):
            out += " " + w
        elif b in _ASCII_CLOSERS or a in _ASCII_OPENERS:
            out += w
        else:
            out += " " + w
    return " ".join(out.split())


async def _ocr_image(path, lang):
    f = await StorageFile.get_file_from_path_async(str(path))
    stream = await f.open_async(FileAccessMode.READ)
    decoder = await BitmapDecoder.create_async(stream)
    bitmap = await decoder.get_software_bitmap_async()
    requested = str(lang or "zh-Hans-CN")
    engine = OcrEngine.try_create_from_language(Language(requested))
    if engine is None:
        # Common alias accepted by Windows OCR: zh-Hans-CN
        if requested.lower().startswith("zh"):
            engine = OcrEngine.try_create_from_language(Language("zh-Hans-CN"))
        if engine is None:
            engine = OcrEngine.try_create_from_user_profile_languages()
    if engine is None:
        available = []
        try:
            available = [l.language_tag for l in OcrEngine.available_recognizer_languages]
        except Exception:
            pass
        raise RuntimeError(f"系统 OCR 引擎创建失败（请求语言 {requested}，可用：{available}）。")
    result = await engine.recognize_async(bitmap)
    lines = []
    raw_lines = []
    word_count = 0
    for line in result.lines:
        raw_lines.append(line.text)
        try:
            words = [w.text for w in line.words]
            word_count += len(words)
            lines.append(join_ocr_words(words))
        except Exception:
            lines.append(line.text.strip())
    lines = [x for x in lines if x.strip()]
    # Windows OCR result.text also spaces CJK; prefer our word-joined lines.
    text = "\n".join(lines) if lines else str(result.text or "").strip()
    language = ""
    try:
        language = engine.recognizer_language.language_tag
    except Exception:
        pass
    return {
        "text": text,
        "lines": lines,
        "raw_lines": raw_lines,
        "word_count": word_count,
        "engine_language": language,
    }


def ocr_image(path, lang):
    return asyncio.run(_ocr_image(path, lang))


def cmd_capture(args):
    if ImageGrab is None:
        raise RuntimeError("缺少 Pillow（截图）。请运行 scripts/install-python-deps.ps1。导入错误：" + str(_PIL_IMPORT_ERROR))
    if OcrEngine is None:
        raise RuntimeError("缺少 winsdk（Windows OCR）。请运行 scripts/install-python-deps.ps1。导入错误：" + str(_WINSDK_IMPORT_ERROR))
    enable_dpi_awareness()
    allowed_processes = [x.strip() for x in (getattr(args, "allow_processes", "") or "").split(",") if x.strip()]
    rect, matched_title, matched_process = resolve_capture_rect(args.window, args.bbox, allowed_processes)
    img = ImageGrab.grab(bbox=tuple(rect), all_screens=True)
    if img is None or img.width <= 1 or img.height <= 1:
        raise RuntimeError("截屏失败：得到的图像为空。")
    temp_path = None
    if args.out:
        out_path = Path(args.out).expanduser().resolve()
        out_path.parent.mkdir(parents=True, exist_ok=True)
    else:
        fd, temp_name = tempfile.mkstemp(prefix="deepweb-chat-", suffix=".png")
        os.close(fd)
        temp_path = Path(temp_name)
        out_path = temp_path
    started = time.time()
    img.save(out_path, "PNG")
    try:
        recognized = ocr_image(out_path, args.lang)
    finally:
        if temp_path is not None:
            try:
                temp_path.unlink()
            except Exception:
                pass
    return {
        "ok": True,
        "text": recognized["text"],
        "lines": recognized["lines"],
        "raw_lines": recognized["raw_lines"],
        "word_count": recognized["word_count"],
        "bbox": rect,
        "width": int(img.width),
        "height": int(img.height),
        "window_title": matched_title,
        "process_name": matched_process,
        "requested_window": args.window,
        "engine": "Windows.Media.Ocr",
        "engine_language": recognized["engine_language"],
        "screenshot_path": str(out_path),
        "elapsed_ms": int((time.time() - started) * 1000),
    }


def cmd_ocr_image(args):
    if OcrEngine is None:
        raise RuntimeError("缺少 winsdk（Windows OCR）。请运行 scripts/install-python-deps.ps1。导入错误：" + str(_WINSDK_IMPORT_ERROR))
    p = Path(args.image).expanduser().resolve()
    if not p.is_file():
        raise RuntimeError(f"图片不存在：{p}")
    recognized = ocr_image(p, args.lang)
    return {
        "ok": True,
        "text": recognized["text"],
        "lines": recognized["lines"],
        "raw_lines": recognized["raw_lines"],
        "word_count": recognized["word_count"],
        "engine": "Windows.Media.Ocr",
        "engine_language": recognized["engine_language"],
        "image_path": str(p),
    }


def cmd_windows(_args):
    enable_dpi_awareness()
    vs = virtual_screen_rect()
    wins = []
    for w in list_visible_windows():
        vis = intersect_rect(w["rect"], vs)
        if vis:
            wins.append({**w, "visible_rect": vis})
    return {"ok": True, "virtual_screen": vs, "windows": wins}


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)

    cap = sub.add_parser("capture")
    cap.add_argument("--window", default=None)
    cap.add_argument("--bbox", default=None)
    cap.add_argument("--lang", default="zh-Hans-CN")
    cap.add_argument("--out", default=None)
    cap.add_argument("--allow-processes", default="")
    cap.add_argument("--json", action="store_true")

    ocr = sub.add_parser("ocr-image")
    ocr.add_argument("--image", required=True)
    ocr.add_argument("--lang", default="zh-Hans-CN")
    ocr.add_argument("--json", action="store_true")

    wins = sub.add_parser("windows")
    wins.add_argument("--json", action="store_true")

    args = parser.parse_args()
    try:
        if args.command == "capture":
            if args.bbox:
                args.bbox = [int(x.strip()) for x in args.bbox.split(",")]
            result = cmd_capture(args)
        elif args.command == "ocr-image":
            result = cmd_ocr_image(args)
        else:
            result = cmd_windows(args)
    except Exception as e:
        result = {"ok": False, "error": f"{type(e).__name__}: {e}"}
        print(json.dumps(result, ensure_ascii=False))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
