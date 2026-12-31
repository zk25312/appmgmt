#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""应用管理后端：root 模式调用 appcenter-cli，管理分类与批量操作。"""
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

APPNAME = os.environ.get("TRIM_APPNAME", "appmgmt")
APPDEST = os.environ.get("TRIM_APPDEST", "/tmp")
PKGVAR = os.environ.get("TRIM_PKGVAR", "/tmp")
SOCK_PATH = os.path.join(APPDEST, "app.sock")
PREFIX = "/app/" + APPNAME
APPS_ROOT = "/var/apps"
STATE_FILE = os.path.join(PKGVAR, "categories.json")
LEGACY_STATE_FILE = os.path.join(os.path.dirname(PKGVAR), "appctl", "categories.json")
CLI = shutil.which("appcenter-cli") or "/usr/local/bin/appcenter-cli"

# 受保护范围：只有被其它应用声明为 install_dep_apps 的依赖应用（如 python312、
# nodejs_v22 等运行时）。其余应用全部可自由启停。
RUNTIME_FALLBACK = {"python312", "python3", "nodejs_v22", "nodejs_v24", "java-21-openjdk"}
UNCATEGORIZED_KEY = "__uncategorized__"
PROTECTED_KEY = "__protected__"

_LOCK = threading.RLock()


def log(msg):
    print("[appmgmt] %s" % msg, file=sys.stderr, flush=True)


def is_protected(name):
    return name in dependency_apps()


def chmod_file(path, mode=0o644):
    try:
        os.chmod(path, mode)
    except OSError:
        pass


def read_state():
    with _LOCK:
        source = STATE_FILE
        migrated = False
        if not os.path.exists(source) and os.path.exists(LEGACY_STATE_FILE):
            # 应用标识由 appctl 改为 appmgmt：首次运行时迁移旧分类数据。
            source = LEGACY_STATE_FILE
            migrated = True
        d = None
        try:
            if os.path.exists(source):
                with open(source, "r", encoding="utf-8") as f:
                    d = json.load(f)
        except Exception as e:
            log("read state failed: %s" % e)
        if not isinstance(d, dict):
            d = {"categories": [], "logs": [], "uncategorizedName": "首页"}
        d.setdefault("categories", [])
        d.setdefault("logs", [])
        name = d.get("uncategorizedName")
        if not isinstance(name, str) or not name.strip() or name.strip() == "未分类":
            d["uncategorizedName"] = "首页"
        if migrated:
            try:
                write_state(d)
            except Exception as e:
                log("migrate state failed: %s" % e)
        return d


def write_state(state):
    with _LOCK:
        tmp = STATE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f, ensure_ascii=False, indent=2)
        chmod_file(tmp)
        os.replace(tmp, STATE_FILE)


def parse_manifest(path):
    """解析 fnOS manifest（key = value，忽略注释与空行，支持引号）。"""
    result = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                k, v = k.strip(), v.strip()
                if (v.startswith('"') and v.endswith('"')) or (v.startswith("'") and v.endswith("'")):
                    v = v[1:-1]
                result[k.lower()] = v
    except OSError:
        pass
    return result


def parse_cli_table(output):
    """解析 appcenter-cli list 的 Unicode 表格输出。

    表格列：APP NAME | DISPLAY NAME | VERSION | STATUS | DEPENDENCY APPS。
    系统在这里已经把 manifest 里的 ${common.display_name} 等占位符替换成
    真实本地化名称，因此作为显示名与状态的权威来源。
    """
    result = {}
    for line in (output or "").splitlines():
        if "│" not in line:
            continue
        cells = [c.strip() for c in line.split("│")]
        if cells and not cells[0]:
            cells = cells[1:]
        if cells and not cells[-1]:
            cells = cells[:-1]
        if len(cells) < 4:
            continue
        name = cells[0]
        if not name or name.upper() == "APP NAME" or set(name) <= set("-─"):
            continue
        raw_status = cells[3].lower()
        if raw_status in ("running", "started", "active", "运行中"):
            status = "running"
        elif raw_status in ("stopped", "inactive", "已停止"):
            status = "stopped"
        elif raw_status in ("nostart", "no start"):
            status = "nostart"
        else:
            status = "unknown"
        deps = [d.strip() for d in cells[4].split(",") if d.strip()] if len(cells) > 4 else []
        result[name] = {
            "displayName": cells[1] or name,
            "version": cells[2],
            "status": status,
            "deps": deps,
        }
    return result


def list_installed(table=None):
    """从 /var/apps 读取应用清单，并用 appcenter-cli list 表格覆盖权威字段。"""
    apps = {}
    try:
        names = sorted(os.listdir(APPS_ROOT))
    except OSError as e:
        log("list %s failed: %s" % (APPS_ROOT, e))
        return apps
    for name in names:
        mpath = os.path.join(APPS_ROOT, name, "manifest")
        if not os.path.isfile(mpath):
            continue
        m = parse_manifest(mpath)
        source = m.get("source", "")
        deps = [x.strip() for x in m.get("install_dep_apps", "").split(":") if x.strip()]
        display = m.get("display_name") or name
        if "${" in display:
            # manifest 引用了 i18n 变量，表格里没有时不要显示原始占位符
            display = name
        version = m.get("version", "")
        status = "unknown"
        if table and name in table:
            t = table[name]
            display = t["displayName"] or display
            version = t["version"] or version
            deps = t["deps"] or deps
            status = t["status"]
        apps[name] = {
            "name": name,
            "displayName": display,
            "version": version,
            "source": source,
            "platform": m.get("platform", ""),
            "deps": deps,
            "status": status,
            "ctlStop": m.get("ctl_stop", "").strip().lower() in ("true", "yes", "1"),
            "ctlStopOff": m.get("ctl_stop", "").strip().lower() in ("false", "no", "0"),
            "desktopEntry": m.get("desktop_applaunchname", ""),
            "dependents": [],
            "uninstallWizard": os.path.isfile(os.path.join(APPS_ROOT, name, "wizard", "uninstall")),
            "protected": False,  # 下面按依赖并集统一计算
        }
    deps_all = set()
    for info in apps.values():
        deps_all.update(info["deps"])
    deps_all.update(RUNTIME_FALLBACK)
    protected = (deps_all | {
        name for name, info in apps.items()
        if info.get("status") == "nostart" or info.get("ctlStopOff")
    }) & set(apps.keys())
    for name in protected:
        apps[name]["protected"] = True
    for name, info in apps.items():
        for dep in info.get("deps", []):
            if dep in apps:
                apps[dep]["dependents"].append(name)
    for info in apps.values():
        info["dependents"] = sorted(set(info["dependents"]))
        info["canUninstall"] = not info["dependents"]
    return apps


def read_ui_config(name):
    """读取应用入口配置（target/ui/config，兼容 ui/config）。"""
    for rel in (os.path.join("target", "ui", "config"), os.path.join("ui", "config")):
        path = os.path.join(APPS_ROOT, name, rel)
        try:
            with open(path, "r", encoding="utf-8") as f:
                d = json.load(f)
            if isinstance(d, dict):
                return d
        except Exception:
            continue
    return None


def app_open_info(name, desktop_entry=""):
    """从应用入口配置推导可打开的访问地址，供前端「打开」使用。"""
    cfg = read_ui_config(name)
    if not cfg:
        return None
    urls = cfg.get(".url")
    if not isinstance(urls, dict) or not urls:
        return None
    entry = urls.get(desktop_entry) if desktop_entry else None
    if not isinstance(entry, dict):
        entry = next((v for v in urls.values() if isinstance(v, dict)), None)
    if not isinstance(entry, dict):
        return None
    gateway = str(entry.get("gatewayPrefix") or "").strip()
    if gateway:
        return {"gateway": True, "url": gateway}
    path = str(entry.get("url") or "").strip()
    port = str(entry.get("port") or "").strip()
    protocol = str(entry.get("protocol") or "").strip()
    if "${" in path or "${" in port or "${" in protocol:
        return None
    if re.match(r"^https?://", path, re.I):
        return {"absolute": True, "url": path}
    if port:
        if not re.match(r"^\d{1,5}$", port):
            return None
        return {"url": path or "/", "port": port, "protocol": protocol or "http"}
    if path:
        return {"url": path}
    return None


def run_cli(args, timeout=60):
    try:
        p = subprocess.run([CLI] + args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                           text=True, errors="replace", timeout=timeout)
        return p.returncode, (p.stdout or "").strip()
    except subprocess.TimeoutExpired:
        return -1, "命令超时"
    except Exception as e:
        return -1, str(e)


def dependency_apps():
    """返回当前被依赖的应用集合（install_dep_apps 并集 ∩ 已安装应用）。"""
    return {name for name, info in list_installed().items() if info["protected"]}


def parse_status_output(output, known_names):
    """从 appcenter-cli list 输出中尽量解析运行状态。"""
    status = {}
    if not output:
        return status
    # 尝试 JSON 形式
    try:
        data = json.loads(output)
        def walk(obj):
            if isinstance(obj, dict):
                name = None
                for k in ("appname", "appName", "name", "app"):
                    if isinstance(obj.get(k), str) and obj[k] in known_names:
                        name = obj[k]
                        break
                if name:
                    raw = json.dumps(obj, ensure_ascii=False)
                    if re.search(r'"(status|state|running)"\s*:\s*"?(true|1|running|started|运行中)', raw, re.I):
                        status[name] = "running"
                    elif re.search(r'"(status|state|running)"\s*:\s*"?(false|0|stopped|已停止|未运行)', raw, re.I):
                        status[name] = "stopped"
            elif isinstance(obj, list):
                for item in obj:
                    walk(item)
        walk(data)
        if status:
            return status
    except Exception:
        pass
    # 文本按行匹配：一行可能同时列出多个应用，逐个关联该行的状态词
    def _word_status(text):
        stop = re.search(r"未运行|已停止|停止|stopped|inactive|disabled|false", text, re.I)
        run = re.search(r"运行中|正在运行|running|active|enabled|true", text, re.I)
        if stop and not run:
            return "stopped"
        if run and not stop:
            return "running"
        if run and stop:
            return "running" if run.start() < stop.start() else "stopped"
        return None

    for line in output.splitlines():
        for name in sorted(known_names, key=len, reverse=True):
            m = re.search(r"(?<![\w.])" + re.escape(name) + r"(?![\w.])", line)
            if not m:
                continue
            pos = m.start()
            st = _word_status(line[pos:pos + len(name) + 40]) or _word_status(line[max(0, pos - 40):pos])
            if st:
                status[name] = st
    return status


def append_log(entry):
    state = read_state()
    logs = state.get("logs", [])
    logs.insert(0, entry)
    state["logs"] = logs[:80]
    write_state(state)


def normalize_categories(items):
    """每个应用最多归属一个用户分类，避免同一图标出现在多个分类里。"""
    clean = []
    seen = set()
    for c in items[:50]:
        if not isinstance(c, dict) or not str(c.get("name", "")).strip():
            continue
        apps = []
        for x in c.get("apps", [])[:200]:
            name = str(x)
            if name not in seen:
                seen.add(name)
                apps.append(name)
        clean.append({
            "id": str(c.get("id") or ("c" + str(int(time.time() * 1000)))),
            "name": str(c["name"]).strip()[:40],
            "apps": apps,
        })
    return clean, seen


def assign_apps(apps, category_id, state):
    """把应用移动到目标分类；category_id 为空表示移回首页。"""
    known = list_installed()
    targets = [a for a in apps if isinstance(a, str) and a in known and not known[a]["protected"]]
    cats = state.get("categories", [])
    for c in cats:
        c["apps"] = [a for a in c.get("apps", []) if a not in targets]
    if category_id:
        for c in cats:
            if c["id"] == category_id:
                c["apps"] = list(dict.fromkeys(c.get("apps", []) + targets))
                break
        else:
            return None, "目标分类不存在"
    state["categories"] = cats
    write_state(state)
    return {"ok": True, "moved": targets, "categories": cats}, None


def wait_uninstalled(name, timeout=3.0):
    """卸载命令可能返回 0 但实际未卸载；以应用清单是否消失为准。"""
    manifest = os.path.join(APPS_ROOT, name, "manifest")
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not os.path.exists(os.path.join(APPS_ROOT, name)) or not os.path.isfile(manifest):
            return True
        time.sleep(0.2)
    return not os.path.isfile(manifest)


def spawn_self_uninstall(name):
    """后台卸载自身：先停止再卸载，独立会话保证停掉本进程后脚本仍继续执行。"""
    log_path = os.path.join(PKGVAR, "self_uninstall.log")
    script = (
        "sleep 2; "
        f"{shlex.quote(CLI)} stop {shlex.quote(name)}; "
        "sleep 2; "
        f"{shlex.quote(CLI)} uninstall {shlex.quote(name)}"
    )
    try:
        with open(log_path, "ab") as logf:
            subprocess.Popen(
                ["/bin/sh", "-c", script],
                stdin=subprocess.DEVNULL,
                stdout=logf,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                close_fds=True,
            )
        return True, "已提交自身卸载；应用将先停止，再在后台完成卸载（页面随后会断开）。"
    except Exception as e:
        return False, "提交自身卸载失败: %s" % e


def do_batch(action, names, known):
    if action not in ("start", "stop", "uninstall"):
        return None, "无效操作"
    if not isinstance(names, list) or not names:
        return None, "未选择应用"
    if len(names) > 60:
        return None, "单次最多操作 60 个应用"
    results = []
    with _LOCK:
        for name in names:
            if not isinstance(name, str) or name not in known:
                results.append({"app": name, "ok": False, "output": "应用不存在"})
                continue
            info = known[name]
            if info["protected"] and action != "uninstall":
                results.append({"app": name, "ok": False, "output": "受保护的依赖应用，禁止启用/停用"})
                continue
            dependents = info.get("dependents") or []
            if action == "uninstall" and dependents:
                results.append({"app": name, "ok": False,
                                "output": "仍被以下应用依赖，不能卸载：" + "、".join(dependents)})
                continue
            if action == "uninstall" and name == APPNAME:
                ok, msg = spawn_self_uninstall(name)
                results.append({"app": name, "ok": ok, "code": 0 if ok else 1, "output": msg})
                append_log({
                    "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                    "action": action, "app": name, "ok": ok, "output": msg[:400],
                })
                continue
            if action == "uninstall" and info.get("status") == "running":
                # 运行中的应用直接卸载可能只被停用；先显式停止再卸载。
                run_cli(["stop", name])
                time.sleep(0.5)
            code, out = run_cli([action, name])
            if action == "uninstall":
                manifest = os.path.join(APPS_ROOT, name, "manifest")
                known_failure = ("Failed to uninstall" in out or
                                 "cannot be uninstalled" in out or
                                 "please uninstall it from Web UI" in out)
                if known_failure and os.path.isfile(manifest):
                    gone = False
                else:
                    gone = wait_uninstalled(name)
                ok = gone
                if not gone:
                    extra = "应用仍然存在，未卸载成功"
                    if ("please uninstall it from Web UI" in out or
                            "Failed to uninstall" in out or
                            "cannot be uninstalled" in out):
                        extra = "该应用卸载需要应用中心向导，appcenter-cli 无法完成，请在应用中心（Web UI）中手动卸载"
                    out = (out[:400] + "\n" + extra).strip()
            else:
                ok = (code == 0)
            results.append({"app": name, "ok": ok, "code": code, "output": out[:700]})
            if ok and action == "uninstall":
                # 同批次后续应用重新判断依赖关系：被卸载的应用不再算依赖方。
                known.pop(name, None)
                for other in known.values():
                    other["dependents"] = [d for d in other.get("dependents", []) if d != name]
                    other["canUninstall"] = not other["dependents"]
            append_log({
                "time": time.strftime("%Y-%m-%d %H:%M:%S"),
                "action": action, "app": name, "ok": ok, "output": out[:400],
            })
    return results, None


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        elif isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _read_json(self):
        try:
            n = int(self.headers.get("Content-Length", 0))
            return json.loads(self.rfile.read(n).decode("utf-8") or "{}")
        except Exception:
            return {}

    def _route(self):
        p = self.path.split("?", 1)[0]
        if p == PREFIX or p == PREFIX + "/":
            return "/"
        if p.startswith(PREFIX + "/"):
            return p[len(PREFIX):]
        return p

    def _admin_ok(self):
        # 经过统一网关时要求管理员；直接调本机 socket 视为管理员本机操作。
        if self.headers.get("X-Trim-Userid"):
            return self.headers.get("X-Trim-Isadmin", "").lower() == "true"
        return True

    def do_GET(self):
        path = self._route()
        if path in ("/", "/index.html"):
            with open(os.path.join(APPDEST, "ui", "index.html"), "rb") as f:
                self._send(200, f.read(), "text/html; charset=utf-8")
        elif path in ("/multi", "/multi.html", "/multi/"):
            try:
                with open(os.path.join(APPDEST, "ui", "multi.html"), "rb") as f:
                    self._send(200, f.read(), "text/html; charset=utf-8")
            except OSError:
                self._send(404, {"error": "not found"})
        elif path in ("/js/app.js", "/images/icon_64.png", "/images/icon_256.png"):
            rel = path.lstrip("/")
            target = os.path.realpath(os.path.join(APPDEST, "ui", rel))
            ui = os.path.realpath(os.path.join(APPDEST, "ui"))
            if not target.startswith(ui + os.sep) or not os.path.isfile(target):
                self._send(404, {"error": "not found"})
                return
            ctype = "text/javascript; charset=utf-8" if rel.endswith(".js") else "image/png"
            with open(target, "rb") as f:
                self._send(200, f.read(), ctype)
        elif path == "/api/apps":
            code, out = run_cli(["list"], timeout=30)
            table = parse_cli_table(out)
            known = list_installed(table)
            fallback = parse_status_output(out, known.keys()) if not table else {}
            state = read_state()
            owner = {}
            for c in state.get("categories", []):
                for a in c.get("apps", []):
                    owner.setdefault(a, c["id"])
            apps = []
            for name, info in known.items():
                info = dict(info)
                if info["status"] == "unknown" and name in fallback:
                    info["status"] = fallback[name]
                desktop_entry = info.pop("desktopEntry", "")
                info["open"] = app_open_info(name, desktop_entry)
                info["categoryId"] = (PROTECTED_KEY if info["protected"]
                                      else owner.get(name, UNCATEGORIZED_KEY))
                apps.append(info)
            self._send(200, {
                "apps": apps, "categories": state.get("categories", []),
                "uncategorizedName": state.get("uncategorizedName", "首页"),
                "uncategorizedKey": UNCATEGORIZED_KEY,
                "protectedKey": PROTECTED_KEY,
                "cliOk": code == 0, "cliOutput": (out or "")[:4000],
                "isAdmin": self._admin_ok(),
            })
        elif path == "/api/icon":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            name = q.get("app", [""])[0]
            known = list_installed()
            if name not in known:
                self._send(404, {"error": "not found"})
                return
            for rel in ("ICON_256.PNG", "ICON.PNG", "app/ui/images/icon_256.png", "app/ui/images/icon_64.png"):
                fpath = os.path.join(APPS_ROOT, name, rel)
                if os.path.isfile(fpath):
                    try:
                        with open(fpath, "rb") as f:
                            self._send(200, f.read(), "image/png")
                        return
                    except OSError:
                        pass
            self._send(404, {"error": "no icon"})
        elif path == "/api/logs":
            self._send(200, {"logs": read_state().get("logs", [])})
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        path = self._route()
        if not self._admin_ok():
            self._send(403, {"error": "仅管理员可操作"})
            return
        data = self._read_json()
        if path == "/api/batch":
            action = data.get("action")
            names = data.get("apps", [])
            _, out = run_cli(["list"], timeout=30)
            results, err = do_batch(action, names, list_installed(parse_cli_table(out)))
            if err:
                self._send(400, {"error": err})
            else:
                self._send(200, {"results": results,
                                 "ok": all(r["ok"] for r in results)})
        elif path == "/api/categories":
            op = data.get("op")
            state = read_state()
            if op == "save":
                items = data.get("categories", [])
                if not isinstance(items, list):
                    self._send(400, {"error": "格式错误"})
                    return
                clean, _ = normalize_categories(items)
                state["categories"] = clean
                if "uncategorizedName" in data and str(data.get("uncategorizedName", "")).strip():
                    state["uncategorizedName"] = str(data["uncategorizedName"]).strip()[:40]
                write_state(state)
                self._send(200, {"ok": True, "categories": clean,
                                 "uncategorizedName": state["uncategorizedName"]})
            elif op == "renameUncategorized":
                name = str(data.get("name", "")).strip()[:40]
                if not name:
                    self._send(400, {"error": "名称不能为空"})
                    return
                state["uncategorizedName"] = name
                write_state(state)
                self._send(200, {"ok": True, "uncategorizedName": name})
            elif op == "assign":
                resp, err = assign_apps(data.get("apps", []), data.get("categoryId", ""), state)
                if err:
                    self._send(400, {"error": err})
                else:
                    self._send(200, resp)
            else:
                self._send(400, {"error": "未知操作"})
        else:
            self._send(404, {"error": "not found"})


def main():
    if os.path.exists(SOCK_PATH):
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.bind(SOCK_PATH)
    os.chmod(SOCK_PATH, 0o666)
    sock.listen(128)
    httpd = ThreadingHTTPServer(SOCK_PATH, Handler, bind_and_activate=False)
    httpd.socket = sock
    httpd.server_address = SOCK_PATH
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
        try:
            os.unlink(SOCK_PATH)
        except OSError:
            pass


if __name__ == "__main__":
    main()
