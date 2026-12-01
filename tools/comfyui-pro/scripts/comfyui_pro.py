#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""comfyui_pro.py — 局域网 ComfyUI 工作流一键生成（固定流程，不可颠倒）

固定服务：
  ComfyUI : http://192.168.3.3:8188   (/prompt /history /system_stats /view /free)
  strata  : http://192.168.3.3:8836   (POST /unload, POST /load, GET /health)

流程（与 SKILL.md 一致）：
  1 准备参数：使用 workflows/ 下的 JSON 工作流，校验并注入 {{占位符}}
  0 GPU 独占锁：抢 <skill>/.gpu.lock，已有生成在跑则退出（exit 7），杜绝并发生成
  2 卸载 strata 大模型显存：POST /unload
  3 判断是否卸载成功：轮询 /health loaded==false，并等空闲显存 >= 阈值；
    不达标先 POST /free 清 ComfyUI 权重；仍不足但"strata 已卸载 + ComfyUI 队列空 + 空闲 >= 8G"
    → 判定占卡者为 ComfyUI 常驻池（cudaMallocAsync 加载过大模型后不还驱动，内部可复用），安全继续；
    归因不明才失败退出（exit 2），除非加 --force
  4 执行工作流：POST /prompt，轮询 /history/{id} 直到完成
  5 查询生成结果：/history outputs -> /view 下载图片/视频/音频到本地
  6 还卡：轮询空闲显存 >= 阈值（带 POST /free 兜底）；然后做归因判定——
    队列空且占用可归因（ComfyUI 常驻池 / 会话自动预热的 strata）= 安全稳态（exit 0）；
    归因不明才 exit 6（结果已下载，勿继续下一个 GPU 任务）。
    --load-after 只在 strata 不在位且空闲 ≥ ~14.5G 时执行；不够就跳过（会话稍后自动预热），
    避免 strata 回载和常驻池挤兑。

退出码：0 成功 / 2 卸载验证失败 / 3 工作流失败 / 4 参数或工作流非法 / 5 服务连接失败 / 6 已出结果但GPU未还净 / 7 GPU锁被占用
"""
import argparse
import json
import os
import re
import sys
import threading
import time
import uuid
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

SKILL_DIR = Path(__file__).resolve().parent.parent
WORKFLOW_DIR = SKILL_DIR / "workflows"
COMFY = "http://192.168.3.3:8188"
STRATA = "http://192.168.3.3:8836"


def log(step, msg):
    print("[步骤%d] %s" % (step, msg), flush=True)


def http_json_or_bytes(url, method="GET", body=None, headers=None, timeout=30):
    data = None
    hdr = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        hdr["Content-Type"] = "application/json"
    raw = None
    last_err = None
    for attempt in range(8):
        req = urllib.request.Request(url, data=data, method=method, headers=hdr)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                raw = r.read()
            break
        except urllib.error.HTTPError as e:
            detail = ""
            try:
                detail = e.read().decode("utf-8", "replace")[:4000]
            except Exception:
                pass
            raise RuntimeError("HTTP %s %s -> %s" % (e.code, url, detail)) from None
        except (urllib.error.URLError, OSError) as e:
            last_err = e
            print("[retry %d] 网络异常 %s: %s" % (attempt, url, e), flush=True)
            time.sleep(5 * (attempt + 1))
    if raw is None:
        raise ConnectionError("无法连接 %s: %s" % (url, last_err)) from None
    txt = raw.decode("utf-8", "replace")
    stripped = txt.lstrip()
    if stripped.startswith("{") or stripped.startswith("["):
        try:
            return json.loads(txt)
        except Exception:
            pass
    return raw


def vram_status():
    d = http_json_or_bytes(COMFY + "/system_stats")
    dev = (d.get("devices") or [{}])[0]
    total = int(dev.get("vram_total", 0))
    free = int(dev.get("vram_free", 0))
    return free, total, dev.get("name", "")


def gib(x):
    return "%.2f GiB" % (x / float(1024 ** 3))


def strata_key_from_env_or_credentials():
    k = os.environ.get("STRATA_API_KEY")
    if k:
        return k.strip()
    home = os.environ.get("DSH_HOME") or str(Path.home() / ".dsh")
    f = Path(home) / ".credentials.yaml"
    if f.exists():
        try:
            m = re.search(r"^\s*STRATA_API_KEY:\s*(\S+)\s*$", f.read_text(encoding="utf-8"), re.M)
            if m:
                return m.group(1)
        except Exception:
            pass
    return None


def strata_get_health():
    return http_json_or_bytes(STRATA + "/health", timeout=15)


def strata_post(path, key):
    hdr = {}
    if key:
        hdr["Authorization"] = "Bearer " + key
    return http_json_or_bytes(STRATA + path, method="POST", body={}, headers=hdr, timeout=120)


def strata_post_retry(step, path, key, tries=30, delay=10):
    """409 busy = 会话正在用模型推理（Agent 回合没结束，strata 就卸不掉）。
    退避重试覆盖空闲窗口；仍失败则给出可操作提示。"""
    for i in range(tries):
        try:
            return strata_post(path, key)
        except RuntimeError as e:
            if "409" in str(e) and i + 1 < tries:
                if i == 0:
                    log(step, "strata 正忙：会话推理未结束。重试等它空闲（最多 %ds）…" % (tries * delay))
                time.sleep(delay)
                continue
            log(step, "多次重试仍 busy：会话推理一直占着 strata。正确做法是 Agent 启动本任务后立即简短收尾"
                      "（让出推理），任务在空闲窗口自动继续；不是重试脚本。")
            raise


def free_comfy():
    """强制清空 ComfyUI 的模型权重缓存（争抢显存时的自愈手段）。"""
    return http_json_or_bytes(COMFY + "/free", method="POST",
                              body={"unload_models": True, "free_memory": True}, timeout=30)


def queue_empty():
    try:
        q = http_json_or_bytes(COMFY + "/queue", timeout=15)
        return not q.get("queue_running") and not q.get("queue_pending")
    except Exception:
        return False


def strata_loaded():
    try:
        return bool(strata_get_health().get("loaded", False))
    except Exception:
        return True


# 本机 ComfyUI 使用 cudaMallocAsync：加载过大模型（Music3/Qwen/H3）后，显存进 CUDA 池不还驱动，
# nvidia-smi 会长期显示被 ComfyUI 占用（/free、cleanGpuUsed 都收不回，只有重启服务才清零）。
# 该池对 ComfyUI 自身可复用/驱逐，因此判定标准是"占卡者归因"而不是死阈值：
RESIDENT_FLOOR = int(8 * 1024 ** 3)   # strata 已卸载且队列空时，空闲至少到这个数才认为没有第三方野占卡
STRATA_NEED = int(14.5 * 1024 ** 3)   # 低于此值不把 strata 回载（会挤兑），会话稍后会自动预热


def wait_vram_released(step, min_free, timeout):
    """轮询空闲显存到达阈值；不达标就 POST /free 清 ComfyUI 权重缓存再轮询一次。
    返回 (vr_free, vr_total, dev, clean_ok)。"""
    vr_free, vr_total, dev = vram_status()
    # 还卡场景（步骤6）：任务已跑完，若缺口显存的持有者其实是会话自己的 strata LLM
    # （对话轮次会把它自动回载），等待毫无意义——它不是 ComfyUI 的竞争者，
    # 直接返回让步骤6按归因判定收口，不再空转整个 vram_timeout。
    if step == 6 and vr_free < min_free and strata_loaded() and queue_empty():
        log(step, "显存缺口由会话 strata 占用（对话模型自动回载），非占卡竞争——跳过等待，直接进入归因判定。")
        return vr_free, vr_total, dev, False
    if step == 6 and vr_free < min_free and queue_empty():
        # 任务跑完且 ComfyUI 队列为空：缺口是自家 cudaMallocAsync 常驻池，
        # 对后续 ComfyUI 生成可复用/驱逐——等 15 分钟纯属空转。
        # 快速通道：先 /free 一次并观察 20s；仍不达标就按归因判定收口（调用方 step6 会核实 strata/池）。
        log(step, "队列为空且缺口为常驻池形态——快速通道：POST /free 后观察 20s，不再空等阈值。")
        try:
            free_comfy()
        except Exception as e:
            log(step, "/free 调用失败：%s" % e)
        deadline = time.time() + 20
        while vr_free < min_free and time.time() < deadline:
            time.sleep(3)
            vr_free, vr_total, dev = vram_status()
        return vr_free, vr_total, dev, vr_free >= min_free
    deadline = time.time() + timeout
    while vr_free < min_free and time.time() < deadline:
        log(step, "等待显存释放：空闲 %s（阈值 %s）" % (gib(vr_free), gib(min_free)))
        time.sleep(3)
        vr_free, vr_total, dev = vram_status()
    if vr_free < min_free:
        log(step, "空闲显存未达阈值，尝试清 ComfyUI 权重：POST /free" )
        try:
            free_comfy()
        except Exception as e:
            log(step, "/free 调用失败：%s" % e)
        deadline = time.time() + min(timeout, 60)
        while vr_free < min_free and time.time() < deadline:
            time.sleep(3)
            vr_free, vr_total, dev = vram_status()
    return vr_free, vr_total, dev, vr_free >= min_free


LOCK = SKILL_DIR / ".gpu.lock"
LOCK_STALE = 3600


def acquire_lock(desc):
    for attempt in (0, 1):
        try:
            fd = os.open(str(LOCK), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, ("%s started=%s" % (desc, time.strftime("%F %T"))).encode("utf-8"))
            os.close(fd)
            return True
        except FileExistsError:
            try:
                age = time.time() - os.path.getmtime(LOCK)
                holder = open(LOCK, encoding="utf-8", errors="replace").read()[:160]
            except OSError:
                age, holder = 1e9, "?"
            if attempt == 0 and age > LOCK_STALE:
                log(0, "GPU 锁疑似残留（%.0fs 前）：接管。持有者：%s" % (age, holder))
                try:
                    os.remove(LOCK)
                except OSError:
                    pass
                continue
            log(0, "GPU 正在被另一个生成占用（%.0fs 起）：%s —— 等它结束后重试（本脚本是唯一入口，勿并行）" % (age, holder))
            return False
    return False


def touch_lock():
    try:
        os.utime(LOCK, None)
    except OSError:
        pass


def release_lock():
    try:
        os.remove(LOCK)
    except OSError:
        pass


def list_workflows():
    if not WORKFLOW_DIR.exists():
        return []
    return sorted(WORKFLOW_DIR.glob("*.json"))


def pick_workflow(name):
    allowed = list_workflows()
    if not allowed:
        log(1, "错误：%s 下没有任何工作流。请先从 ComfyUI 前端导出 API 格式 JSON 放入该目录。" % WORKFLOW_DIR)
        sys.exit(4)
    name = name.strip()
    if name.lower().endswith(".json"):
        name = name[:-5]
    exact = [p for p in allowed if p.stem == name]
    if not exact:
        exact = [p for p in allowed if name.lower() in p.stem.lower()]
    if not exact:
        log(1, "错误：找不到工作流 %r。可用工作流：" % name)
        for p in allowed:
            log(1, "  - " + p.stem)
        sys.exit(4)
    if len(exact) > 1:
        log(1, "错误：%r 匹配到多个工作流，请指定完整名称：" % name)
        for p in exact:
            log(1, "  - " + p.stem)
        sys.exit(4)
    return exact[0]


def collect_placeholders(obj, out):
    if isinstance(obj, dict):
        for v in obj.values():
            collect_placeholders(v, out)
    elif isinstance(obj, list):
        for v in obj:
            collect_placeholders(v, out)
    elif isinstance(obj, str):
        out.update(re.findall(r"\{\{(\w+)\}\}", obj))


def coerce(v):
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return v
    try:
        return int(v)
    except (TypeError, ValueError):
        pass
    try:
        return float(v)
    except (TypeError, ValueError):
        return v


def upload_file(path, kind):
    import mimetypes
    boundary = uuid.uuid4().hex
    fn = os.path.basename(path)
    ctype = mimetypes.guess_type(fn)[0] or "application/octet-stream"
    head = ('--%s\r\nContent-Disposition: form-data; name="image"; filename="%s"\r\nContent-Type: %s\r\n\r\n' % (boundary, fn, ctype)).encode("utf-8")
    body = head + open(path, "rb").read() + ("\r\n--%s--\r\n" % boundary).encode("utf-8")
    url = COMFY + "/upload/image?type=" + kind + "&overwrite=true"
    req = urllib.request.Request(url, data=body, method="POST",
                                 headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read().decode("utf-8"))["name"]


def prep_graph(graph, params):
    """本地文件参数 → 上传；空参数 → 剥离节点；最后注入占位符。返回新图。"""
    for k, v in list(params.items()):
        if isinstance(v, str) and v and os.path.isfile(v):
            ext = os.path.splitext(v)[1].lower()
            kind = "image" if ext in (".png", ".jpg", ".jpeg", ".webp", ".gif") else "audio" if ext in (".wav", ".mp3", ".flac", ".ogg", ".m4a") else "video" if ext in (".mp4", ".webm", ".mov", ".avi") else None
            if kind is None:
                raise SystemExit("错误：参数 %s 的值是文件但类型不识别：%s" % (k, v))
            name = upload_file(v, kind)
            log(1, "已上传 %s → %s（%s）" % (v, name, kind))
            params[k] = name
    graph = strip_optional(graph, params)
    return substitute(graph, params)


def poll_interval_for(graph, args):
    """按图内产物节点类型选轮询间隔：图片类 2s，视频/音频类 5s；--poll-interval 可显式覆盖。"""
    ov = getattr(args, "poll_interval", None)
    if ov:
        return ov
    ctypes = {nd.get("class_type", "") for nd in graph.values() if isinstance(nd, dict)}
    if ctypes & {"SaveVideo", "CreateVideo", "SaveAudio", "SaveAudioAdvanced", "SaveAudioUI"}:
        return 5
    return 2


def execute_one(args, graph, out_dir):
    """执行一张图并下载产物：返回 (exit, prompt_id, saved_files)。"""
    client_id = str(uuid.uuid4())
    try:
        resp = http_json_or_bytes(COMFY + "/prompt", method="POST", body={"prompt": graph, "client_id": client_id}, timeout=30)
    except RuntimeError as e:
        msg = str(e)
        if "HTTP 400" not in msg or "value_not_in_list" not in msg:
            log(4, "失败：/prompt 校验未通过：%s" % msg[:1200])
            return 4, None, []
        # 新核心（0.45.3 实测）对 COMBO 严格：短值如 "16:9" 被拒。若能唯一前缀匹配到完整选项则自动补全重试一次。
        try:
            detail = json.loads(msg.split("-> ", 1)[1])
        except Exception:
            detail = {}
        fixed = 0
        for nid, ne in (detail.get("node_errors") or {}).items():
            for err in ne.get("errors") or []:
                if err.get("type") != "value_not_in_list":
                    continue
                ei = (err.get("extra_info") or {})
                name = ei.get("input_name")
                opts = ((ei.get("input_config") or [None, {}])[1] or {}).get("options") or []
                got = str(err.get("received_value") or ei.get("received_value") or "")
                cands = [o for o in opts if isinstance(o, str) and o.lower().startswith(got.lower())]
                node = graph.get(str(nid))
                if len(cands) == 1 and node is not None and name:
                    log(4, "自动补全：节点 %s.%s '%s' → '%s'（唯一前缀匹配）" % (nid, name, got, cands[0]))
                    node.setdefault("inputs", {})[name] = cands[0]
                    fixed += 1
        if not fixed:
            log(4, "失败：/prompt 校验未通过（无法自动补全）：%s" % msg[:1200])
            return 4, None, []
        resp = http_json_or_bytes(COMFY + "/prompt", method="POST", body={"prompt": graph, "client_id": client_id}, timeout=30)
    pid = resp.get("prompt_id")
    if not pid:
        log(4, "失败：/prompt 未返回 prompt_id：%s" % json.dumps(resp, ensure_ascii=False)[:1000])
        return 3, None, []
    interval = poll_interval_for(graph, args)
    log(4, "prompt_id=%s，轮询 /history 直到执行完成（间隔 %ds）…" % (pid, interval))
    deadline = time.time() + args.gen_timeout
    entry = None
    while time.time() < deadline:
        touch_lock()
        hist = http_json_or_bytes(COMFY + "/history/" + pid, timeout=15)
        if hist and pid in hist:
            entry = hist[pid]
            break
        q = http_json_or_bytes(COMFY + "/queue", timeout=15)
        log(4, "执行中… running=%d pending=%d" % (len(q.get("queue_running", [])), len(q.get("queue_pending", []))))
        time.sleep(interval)
    if entry is None:
        log(4, "失败：生成超时（%ds）。" % args.gen_timeout)
        return 3, None, []
    status = entry.get("status") or {}
    if status.get("status_str") not in (None, "success"):
        em = ""
        for ev in status.get("messages") or []:
            if isinstance(ev, list) and len(ev) > 1 and isinstance(ev[1], dict):
                m = ev[1].get("exception_message")
                if m:
                    em += m + " "
        globals()["LAST_ERROR"] = em
        log(4, "失败：工作流执行出错：%s" % json.dumps(status, ensure_ascii=False)[:3000])
        return 3, pid, []
    log(4, "工作流执行完成。")
    saved = []
    outs = (entry.get("outputs") or {})
    for node_id, node_out in outs.items():
        for kind in ("images", "gifs", "videos", "audio"):
            for item in node_out.get(kind) or []:
                fn = item.get("filename")
                if not fn:
                    continue
                qs = urllib.parse.urlencode({"filename": fn, "subfolder": item.get("subfolder", ""), "type": item.get("type", "output")})
                data = http_json_or_bytes("%s/view?%s" % (COMFY, qs), timeout=120)
                if isinstance(data, (bytes, bytearray)):
                    dest = out_dir / os.path.basename(fn)
                    dest.write_bytes(bytes(data))
                    saved.append(str(dest))
                    log(5, "已下载：%s -> %s" % (fn, dest))
                else:
                    log(5, "产物（未下载）：%s" % json.dumps(item, ensure_ascii=False))
    if not saved:
        log(5, "注意：本次 outputs 中没有可下载的文件。outputs=%s" % json.dumps(outs, ensure_ascii=False)[:1500])
    return 0, pid, saved


def strip_optional(graph, params):
    """显式空参数（--param k=）：把该占位符所在节点及指向它的连线从图里删掉。"""
    drop = set()
    for nid, n in graph.items():
        if not isinstance(n, dict) or not isinstance(n.get("inputs"), dict):
            continue
        for v in n["inputs"].values():
            if isinstance(v, str):
                m = re.fullmatch(r"\{\{(\w+)\}\}", v.strip())
                if m and params.get(m.group(1)) == "":
                    drop.add(nid)
                    break
    if not drop:
        return graph
    for nid, n in graph.items():
        if nid in drop or not isinstance(n, dict) or not isinstance(n.get("inputs"), dict):
            continue
        n["inputs"] = {k: v for k, v in n["inputs"].items()
                       if not (isinstance(v, list) and v and isinstance(v[0], str) and v[0] in drop)}
    for nid in drop:
        graph.pop(nid, None)
    log(1, "空参数剥离节点：%s" % ",".join(sorted(drop)))
    return graph


def substitute(obj, params):
    if isinstance(obj, dict):
        return {k: substitute(v, params) for k, v in obj.items()}
    if isinstance(obj, list):
        return [substitute(v, params) for v in obj]
    if isinstance(obj, str):
        m = re.fullmatch(r"\{\{(\w+)\}\}", obj.strip())
        if m and m.group(1) in params:
            return coerce(params[m.group(1)])
        def _fill(mm):
            key = mm.group(1)
            if key not in params:
                return mm.group(0)
            val = str(params[key])
            if obj.lstrip()[:1] in '{[':   # 占位符在一段内嵌 JSON 文本里（如导演台 timeline_data）→ 必须 JSON 转义
                return json.dumps(val)[1:-1]
            return val
        return re.sub(r"\{\{(\w+)\}\}", _fill, obj)
    return obj


def main():
    ap = argparse.ArgumentParser(description="ComfyUI 工作流生成（固定六步流程）")
    ap.add_argument("--workflow", help="工作流名称（可省 .json）")
    ap.add_argument("--list", action="store_true", help="列出可执行的工作流")
    ap.add_argument("--param", action="append", default=[], metavar="K=V", help="注入工作流中的 {{K}} 占位符，可多次")
    ap.add_argument("--batch", help="批量任务 JSON 文件：数组，每项 {label,params,out}；一次卸卡连跑，末尾统一还卡")
    ap.add_argument("--out", help="结果保存目录，默认 ./comfyui_out/<时间戳>")
    ap.add_argument("--min-free-gb", type=float, default=15.0, help="空闲显存阈值（GiB），默认 15（本机跑过音色生成后会有约 5 GiB 常驻不释放，20 永远达不到；15 实测可让 strata 正常回载）")
    ap.add_argument("--unload-timeout", type=int, default=120, help="第3步超时秒数")
    ap.add_argument("--gen-timeout", type=int, default=1200, help="第4步执行超时秒数")
    ap.add_argument("--poll-interval", type=int, help="第4步轮询间隔秒数（缺省自动：图片类 2s，视频/音频类 5s）")
    ap.add_argument("--keep-models", action="store_true",
                    help="批结束不主动 /free（保留 ComfyUI 权重池换下一批速度；仅当明确接受会话侧回载等待时用）")
    ap.add_argument("--vram-timeout", type=int, default=300, help="第5步超时秒数")
    ap.add_argument("--force", action="store_true", help="第3步未通过也继续（不推荐）")
    ap.add_argument("--load-after", action="store_true", help="结束后调用 /load 恢复 strata 模型")
    ap.add_argument("--strata-key", help="strata API key；默认自动从环境变量或 .credentials.yaml 读取")
    args = ap.parse_args()

    try:
        return run(args)
    except ConnectionError as e:
        log(0, "连接失败：" + str(e))
        return 5


def run(args):
    if args.list:
        ws = list_workflows()
        print("可执行工作流：")
        for p in ws:
            print("  - " + p.stem)
        if not ws:
            print("  （空）请把 API 格式工作流 JSON 放入：" + str(WORKFLOW_DIR))
        return 0
    if not args.workflow:
        log(1, "错误：需要 --workflow（或先用 --list 查看）。")
        return 4

    # ---------- 步骤 1：准备参数 ----------
    path = pick_workflow(args.workflow)
    log(1, "选用工作流：%s" % path.name)
    graph = json.loads(path.read_text(encoding="utf-8"))
    ph = set()
    collect_placeholders(graph, ph)
    params = {}
    for kv in args.param:
        if "=" not in kv:
            log(1, "错误：--param 需要 K=V 形式，收到 %r" % kv)
            return 4
        k, v = kv.split("=", 1)
        params[k.strip()] = v
    if args.batch:
        log(1, "批量模式：任务文件 %s（一次卸卡，连跑多个图）" % args.batch)
    else:
        missing = sorted(ph - set(params))
        if missing:
            log(1, "错误：工作流缺少占位符参数：" + ", ".join("{{%s}}" % m for m in missing))
            log(1, "请补全 --param 后重试。")
            return 4
        graph = prep_graph(graph, params)
        log(1, "参数注入完成：%s" % (", ".join(sorted(params)) if params else "（无）"))
    min_free = int(args.min_free_gb * (1024 ** 3))
    key = args.strata_key or strata_key_from_env_or_credentials()

    # ---------- 步骤 0：GPU 独占锁（杜绝并发生成互相挤兑显存） ----------
    if not acquire_lock("workflow=" + path.stem):
        return 7
    try:
        return _gpu_job(args, graph, key, min_free, path)
    finally:
        release_lock()


def _gpu_job(args, graph, key, min_free, path):
    # ---------- 步骤 2：卸载 strata 大模型的显存占用 ----------
    h = strata_get_health()
    if not h.get("loaded", False):
        log(2, "strata 当前未加载（loaded=false），跳过卸载。")
    else:
        log(2, "正在卸载 strata 大模型：POST %s/unload" % STRATA)
        try:
            r = strata_post_retry(2, "/unload", key)
            log(2, "strata /unload 响应：%s" % json.dumps(r, ensure_ascii=False))
        except RuntimeError as e:
            log(2, "卸载失败（多次重试仍 busy）：%s" % e)
            if not args.force:
                return 2

    # ---------- 步骤 3：判断是否卸载成功 ----------
    deadline = time.time() + args.unload_timeout
    unloaded = False
    while time.time() < deadline:
        h = strata_get_health()
        if not h.get("loaded", False):
            unloaded = True
            break
        time.sleep(2)
    if unloaded:
        # 再查一次：会话可能在刚才几秒内自动预热回载
        unloaded = not strata_loaded()
    if not unloaded:
        log(3, "失败：/health 仍显示 loaded=true。")
    vr_free, vr_total, dev = vram_status()
    log(3, "显存状态：%s（空闲 %s / 总 %s）" % (dev, gib(vr_free), gib(vr_total)))
    vr_free, vr_total, dev, clean3 = wait_vram_released(3, min_free, args.unload_timeout)
    if not clean3 and unloaded and queue_empty() and vr_free >= RESIDENT_FLOOR:
        log(3, "空闲低于阈值但归因明确：占的是 ComfyUI 自己的常驻池（cudaMallocAsync 不还驱动，"
               "内部会复用/驱逐），无第三方争抢，安全继续。")
        clean3 = True
    if unloaded and clean3:
        log(3, "检查通过：loaded=false，空闲显存 %s。" % gib(vr_free))
    else:
        log(3, "卸载验证未通过：unloaded=%s，空闲显存 %s < 阈值 %s（且归因不明）。" % (unloaded, gib(vr_free), gib(min_free)))
        if not args.force:
            return 2

    # ---------- 步骤 4+5：执行（批量模式：一次卸卡连跑多张图） ----------
    if args.batch:
        cleaned = [nid for nid, n in graph.items()
                   if isinstance(n, dict) and n.get("class_type") == "easy cleanGpuUsed"]
        for nid in cleaned:
            src = (graph[nid].get("inputs") or {}).get("anything")
            for m, x in graph.items():
                if not isinstance(x, dict) or not isinstance(x.get("inputs"), dict):
                    continue
                for k, v in x["inputs"].items():
                    if isinstance(v, list) and v and v[0] == nid:
                        x["inputs"][k] = src  # 直通节点：下游改接它的上游
            graph.pop(nid, None)
        if cleaned:
            log(4, "批量模式：已摘除清理显存节点 %s（批内模型常驻，第 6 步统一还卡）" % ",".join(cleaned))
        jobs = json.load(open(args.batch, encoding="utf-8"))
    else:
        jobs = [{"label": path.stem, "graph": graph, "out": args.out}]
    results, failed, all_saved, pid_last = [], 0, [], None
    default_out = Path.cwd() / "comfyui_out" / time.strftime("%Y%m%d_%H%M%S")
    wd_stop = None
    if args.batch:
        # 批内全程守护（用户裁定 2026-11-19：每 10s）：任何会话/后台活动把 strata 回载，
        # 立即卸载让位，消灭「ComfyUI 模型缓存 + strata 同卡互扛」窗口。
        wd_stop = threading.Event()

        def strata_watchdog():
            while not wd_stop.wait(10):
                try:
                    if strata_get_health().get("loaded"):
                        log(4, "守护线程：strata 批中被回载，卸载让位…")
                        strata_post("/unload", key)
                except Exception:
                    pass
        threading.Thread(target=strata_watchdog, daemon=True).start()
    for i, jb in enumerate(jobs, 1):
        if args.batch and i > 1:
            # 守护：批期间若本会话触发 strata 推理（同卡），会被自动回载挤兑显存 → 再卸
            try:
                if strata_get_health().get("loaded"):
                    log(4, "守护：检测到 strata 批内被回载（会话占用），重新卸载避免挤兑…")
                    strata_post_retry(4, "/unload", key)
            except Exception:
                pass
        g = jb.get("graph")
        if g is None:
            g = prep_graph(json.loads(json.dumps(graph)), jb.get("params") or {})
        label = str(jb.get("label", "job%d" % i))
        out_dir = Path(jb.get("out")) if jb.get("out") else (default_out if not args.batch else default_out / label.replace("/", "_"))
        out_dir.mkdir(parents=True, exist_ok=True)
        log(4, "任务 %d/%d：%s（结束时由第 6 步统一还卡）" % (i, len(jobs), label))
        rc, pid, saved = execute_one(args, g, out_dir)
        if rc == 3 and i > 0:
            # 自动修复（用户裁定 2026-11-20：出错率必须压）：仅当 OOM 是"别人占了卡"才值得 /free 重试。
            # 实测教训（E03-06 三连 OOM）：卡近乎全空时 OOM = 模型冷加载容量不足（H3 int8 18G+ 在 24G 卡
            # 装完权重后采样激活放不下），重试只会再失败——需要靠前序批留热池或分工作流先预热。
            try:
                _fr, _to, _ = vram_status()
            except Exception:
                _fr = 0
            _err = (globals().get("LAST_ERROR") or "").lower()
            _is_oom = any(k in _err for k in ("out of memory", "oom", "allocation on device", "cuda error"))
            if _fr >= int(20 * 1024 ** 3) and _is_oom:
                log(4, "任务 %s OOM 且空闲 %s（卡近乎全空）：判定为模型冷加载容量不足，不做无谓重试；"
                       "如反复出现请让前序批保持热池或用 --min-free-gb 4 复用驻留模型。" % (label, gib(_fr)))
            elif _fr >= int(20 * 1024 ** 3):
                log(4, "任务 %s 执行错误（非显存类，卡近乎全空）：不重试，请按上方 exception_message 修图/参数。" % label)
            else:
                log(4, "任务 %s 首次失败（exit=3，疑似显存被占/碎片化）：POST /free 清权重后自动重试一次…" % label)
                try:
                    http_json_or_bytes(COMFY + "/free", method="POST",
                                       body={"unload_models": True, "free_memory": True}, timeout=30)
                except Exception:
                    pass
                time.sleep(3)
                try:
                    if strata_get_health().get("loaded"):
                        strata_post("/unload", key)
                except Exception:
                    pass
                rc, pid, saved = execute_one(args, g, out_dir)
                if rc == 0:
                    log(4, "任务 %s 重试成功。" % label)
        pid_last = pid or pid_last
        all_saved += saved
        results.append({"label": label, "exit": rc, "files": saved})
        if rc:
            failed += 1
            log(4, "任务 %s 失败（exit=%d）%s" % (label, rc, "，批次继续。" if i < len(jobs) else "。"))
    if wd_stop is not None:
        wd_stop.set()  # 先停守护线程，别和第 6 步还卡回载打架
    if args.batch:
        log(5, "批量完成：%d/%d 成功，共 %d 个产物。" % (len(jobs) - failed, len(jobs), len(all_saved)))
    elif all_saved:
        log(5, "完成：%d 个结果保存在 %s" % (len(all_saved), out_dir))
    saved = all_saved
    pid = pid_last or "none"

    # ---------- 步骤 6：还卡（归因判定：不允许存在"不知是谁占的"显存） ----------
    vr_free, vr_total, dev, clean_ok = wait_vram_released(6, min_free, args.vram_timeout)
    s_loaded = strata_loaded()
    if (not clean_ok) and queue_empty() and not args.keep_models:
        # 主动还卡（用户裁定 2026-11-20：「生成完后显存必须切换回来」）：批结束不接受
        # 「常驻池受限态放行」——那会让会话侧 strata 回载失败、对话卡死。
        # 要求 ComfyUI 释放权重与 cudaMallocAsync 缓存后再等一轮；代价是下一批重载模型（约1-2分钟/大模型）。
        log(6, "主动还卡：POST /free 释放 ComfyUI 权重与缓存（会话回载优先）…")
        try:
            http_json_or_bytes(COMFY + "/free", method="POST",
                               body={"unload_models": True, "free_memory": True}, timeout=30)
        except Exception:
            pass
        time.sleep(3)
        vr_free, vr_total, dev, clean_ok = wait_vram_released(6, min_free, args.vram_timeout)
    if clean_ok:
        log(6, "已还卡：空闲 %s ≥ 阈值。" % gib(vr_free))
    elif queue_empty() and (s_loaded or vr_free >= RESIDENT_FLOOR):
        clean_ok = True
        log(6, "已还卡（受限态）：队列已空，占用 %s 属 ComfyUI 常驻池/会话模型——ComfyUI 内部可复用，"
               "不是争抢；彻底清零需重启 ComfyUI 服务（通常不必要）。" % gib(vr_total - vr_free))
    else:
        log(6, "警告：GPU 占用归因不明（空闲 %s < 阈值 %s，strata=%s）。结果已下载，"
               "但请勿继续下一个 GPU 任务；到服务器上看 nvidia-smi 排查第三方进程。"
               % (gib(vr_free), gib(min_free), "loaded" if s_loaded else "unloaded"))

    if args.load_after:
        if s_loaded:
            log(6, "strata 已在位（会话自动预热），跳过 /load。")
        elif clean_ok and vr_free >= STRATA_NEED:
            log(6, "--load-after：正在恢复 strata 模型：POST %s/load" % STRATA)
            try:
                r = strata_post_retry(6, "/load", key, tries=3, delay=5)
                log(6, "strata /load 响应：%s" % json.dumps(r, ensure_ascii=False))
            except Exception as e:
                log(6, "警告：恢复 strata 失败：%s（会话稍后会自动预热）" % e)
        else:
            log(6, "跳过 --load-after：空闲 %s 不够 strata（约需 %s）回载；会话稍后会自动预热，"
                   "或重启 ComfyUI 彻底回收显存池。" % (gib(vr_free), gib(STRATA_NEED)))

    print("---RESULT-JSON---")
    out = {"prompt_id": pid, "workflow": path.stem, "files": saved, "gpu_clean": clean_ok,
           "vram_free_bytes": vr_free, "vram_total_bytes": vr_total}
    if args.batch:
        out["batch_results"] = results
        out["batch_failed"] = failed
    print(json.dumps(out, ensure_ascii=False))
    if args.batch and failed:
        return 3
    if not args.batch and results and results[-1].get("exit"):
        return results[-1]["exit"]  # 单任务失败必须如实透传（实测教训 2026-11-23：图错误曾收敛为 exit 0）
    return 0 if clean_ok else 6


if __name__ == "__main__":
    sys.exit(main())
