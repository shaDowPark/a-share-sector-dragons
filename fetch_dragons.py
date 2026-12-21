#!/usr/bin/env python3
"""
A股赛道双龙榜（中军 × 小盘对照）· 多源行情与海外映射采集引擎 (fetch_dragons.py)
==========================================================================
将同一赛道的「定海神针（中军）」和「冲锋先锋（30~100亿低市值）」左右并排对照，
配合顶部「海外隔夜风向条」与「9:25 竞价抢跑条」，一眼分清真主升共振还是小票一日游。

数据源（免费公开接口，纯 Python 3 标准库）：
  1. 腾讯财经美股实时/隔夜行情 (qt.gtimg.cn/q=usNVDA,usVRT,...)
  2. 腾讯财经 A 股实时行情 (qt.gtimg.cn/q=sh600406,...) —— 现价、今开(竞价)、昨收、涨幅、量比、总市值
  3. 腾讯财经前复权日K线 (web.ifzq.gtimg.cn) —— 中军 MA10/MA20 均线位置、量能状态、赛道缩量休整天数

用法：
  python3 fetch_dragons.py
  python3 fetch_dragons.py --out data.json --fallback-js data-fallback.js
"""

from __future__ import annotations

import argparse
import gzip
import json
import math
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

BEIJING_TZ = timezone(timedelta(hours=8))

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/131.0.0.0 Safari/537.36"
    ),
    "Referer": "https://gu.qq.com/",
    "Accept-Encoding": "gzip",
}

# 海外隔夜风向标（映射下方 A 股赛道卡片）
OVERSEAS_BENCHMARKS: list[dict[str, Any]] = [
    {"id": "ov_nvda", "symbol": "usNVDA", "ticker": "NVDA", "label": "算力芯片", "company": "英伟达", "sector_id": "sec_ai_hw"},
    {"id": "ov_vrt", "symbol": "usVRT", "ticker": "VRT", "label": "液冷龙头", "company": "维谛技术", "sector_id": "sec_liquid"},
    {"id": "ov_mu", "symbol": "usMU", "ticker": "MU", "label": "存储芯片", "company": "美光科技", "sector_id": "sec_storage"},
    {"id": "ov_etn", "symbol": "usETN", "ticker": "ETN", "label": "海外电网", "company": "伊顿电气", "sector_id": "sec_grid"},
    {"id": "ov_tsla", "symbol": "usTSLA", "ticker": "TSLA", "label": "人形机器人", "company": "特斯拉", "sector_id": "sec_robot"},
    {"id": "ov_rklb", "symbol": "usRKLB", "ticker": "RKLB", "label": "商业航天", "company": "Rocket Lab", "sector_id": "sec_aero"},
]

# 6 大核心赛道初始配置（左栏中军 × 右栏 30~100 亿低市值先锋，强制标注成色徽章）
DEFAULT_SECTORS: list[dict[str, Any]] = [
    {
        "id": "sec_grid",
        "name": "新型电网",
        "subtitle": "特高压 · AIDC 变压器出海 · 智能电网",
        "overseas_id": "ov_etn",
        "anchors": [
            {"code": "SH600406", "name": "国电南瑞"},
            {"code": "SZ002028", "name": "思源电气"},
            {"code": "SH600089", "name": "特变电工"},
        ],
        "vanguards": [
            {"code": "SZ002270", "name": "华明装备", "quality": "earnings", "quality_note": "分接开关出海高毛利，业绩兑现稳健"},
            {"code": "SH688676", "name": "金盘科技", "quality": "earnings", "quality_note": "北美 AIDC 干变订单放量，增速明确"},
            {"code": "SZ300882", "name": "万胜智能", "quality": "earnings", "quality_note": "国网电表中标增长，小盘业绩支撑"},
            {"code": "SZ002823", "name": "凯中精密", "quality": "sentiment", "quality_note": "低市值电控配件，跟随情绪高弹性"},
        ],
    },
    {
        "id": "sec_liquid",
        "name": "AI 液冷散热",
        "subtitle": "数据中心液冷 · 温控 CDU · 算力散热",
        "overseas_id": "ov_vrt",
        "anchors": [
            {"code": "SZ002837", "name": "英维克"},
            {"code": "SZ000977", "name": "浪潮信息"},
            {"code": "SH603019", "name": "中科曙光"},
        ],
        "vanguards": [
            {"code": "SZ301018", "name": "申菱环境", "quality": "earnings", "quality_note": "头部云厂商液冷订单持续交付"},
            {"code": "SZ300990", "name": "同飞股份", "quality": "earnings", "quality_note": "工业+储能+液冷温控盈利扎实"},
            {"code": "SZ300499", "name": "高澜股份", "quality": "sentiment", "quality_note": "纯液冷高辨识度小盘，偏短线博弈"},
            {"code": "SZ002639", "name": "雪人股份", "quality": "sentiment", "quality_note": "题材记忆炒作居多，需严守止损"},
        ],
    },
    {
        "id": "sec_storage",
        "name": "国产存储芯片",
        "subtitle": "存储模组 · 利基 DRAM/NAND · 涨价周期",
        "overseas_id": "ov_mu",
        "anchors": [
            {"code": "SH603986", "name": "兆易创新"},
            {"code": "SH688981", "name": "中芯国际"},
            {"code": "SZ002371", "name": "北方华创"},
        ],
        "vanguards": [
            {"code": "SZ001309", "name": "德明利", "quality": "earnings", "quality_note": "主控+模组涨价周期，业绩弹性突出"},
            {"code": "SH688766", "name": "普冉股份", "quality": "earnings", "quality_note": "NOR Flash 补库盈利回升"},
            {"code": "SH688110", "name": "东芯股份", "quality": "sentiment", "quality_note": "估值较高+GPU题材弹性，重情绪节奏"},
            {"code": "SZ300327", "name": "中颖电子", "quality": "sentiment", "quality_note": "芯片板块高低切补涨博弈"},
        ],
    },
    {
        "id": "sec_ai_hw",
        "name": "算力硬件 / 光模块",
        "subtitle": "800G/1.6T 光模块 · 硅光 · PCB",
        "overseas_id": "ov_nvda",
        "anchors": [
            {"code": "SZ300308", "name": "中际旭创"},
            {"code": "SZ300502", "name": "新易盛"},
            {"code": "SZ002463", "name": "沪电股份"},
        ],
        "vanguards": [
            {"code": "SZ300570", "name": "太辰光", "quality": "earnings", "quality_note": "海外数据中心 MPO 连接器高景气"},
            {"code": "SZ300548", "name": "博创科技", "quality": "earnings", "quality_note": "硅光/AEC 放量带动业绩修复"},
            {"code": "SZ300620", "name": "光库科技", "quality": "earnings", "quality_note": "铌酸锂光芯片稀缺壁垒"},
            {"code": "SH688498", "name": "源杰科技", "quality": "sentiment", "quality_note": "国产高端光芯片估值高，偏催化博弈"},
        ],
    },
    {
        "id": "sec_robot",
        "name": "人形机器人",
        "subtitle": "丝杠 · 减速器 · 灵巧手 · 传感器",
        "overseas_id": "ov_tsla",
        "anchors": [
            {"code": "SZ002050", "name": "三花智控"},
            {"code": "SH601689", "name": "拓普集团"},
            {"code": "SZ300124", "name": "汇川技术"},
        ],
        "vanguards": [
            {"code": "SH603667", "name": "五洲新春", "quality": "earnings", "quality_note": "主业轴承稳健+丝杠送样放量"},
            {"code": "SZ002896", "name": "中大力德", "quality": "earnings", "quality_note": "减速器主业盈利清晰，波段承接好"},
            {"code": "SZ300503", "name": "昊志机电", "quality": "sentiment", "quality_note": "谐波+传感器高波动，快进快出"},
            {"code": "SH603009", "name": "北特科技", "quality": "sentiment", "quality_note": "丝杠高辨识度游资标的，严守止损"},
        ],
    },
    {
        "id": "sec_aero",
        "name": "商业航天 / 低空",
        "subtitle": "可回收火箭 · 低轨卫星 · 复材零部件",
        "overseas_id": "ov_rklb",
        "anchors": [
            {"code": "SH600118", "name": "中国卫星"},
            {"code": "SH600879", "name": "航天电子"},
            {"code": "SZ002085", "name": "万丰奥威"},
        ],
        "vanguards": [
            {"code": "SZ301005", "name": "超捷股份", "quality": "earnings", "quality_note": "商业火箭结构件实单交付"},
            {"code": "SZ300900", "name": "广联航空", "quality": "earnings", "quality_note": "航空航天复材零部件订单饱满"},
            {"code": "SZ300101", "name": "振芯科技", "quality": "sentiment", "quality_note": "卫星射频芯片弹性大，重板块联动"},
            {"code": "SZ002792", "name": "通宇通讯", "quality": "sentiment", "quality_note": "卫星天线人气票，偏情绪博弈"},
        ],
    },
]


def now_bj() -> datetime:
    return datetime.now(BEIJING_TZ)


def to_float(val: Any) -> float | None:
    if val is None or val == "" or val == "-":
        return None
    try:
        v = float(val)
        return None if (math.isnan(v) or math.isinf(v)) else v
    except Exception:
        return None


def http_request(url: str, timeout: int = 10) -> bytes:
    req = urllib.request.Request(url, headers=DEFAULT_HEADERS, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()
        if resp.headers.get("Content-Encoding", "").lower() == "gzip":
            raw = gzip.decompress(raw)
        return raw


def fetch_gtimg_a_quotes(codes: list[str]) -> dict[str, dict[str, Any]]:
    quotes: dict[str, dict[str, Any]] = {}
    batch_size = 50
    for i in range(0, len(codes), batch_size):
        batch = codes[i:i + batch_size]
        url = f"https://qt.gtimg.cn/q={','.join(c.lower() for c in batch)}"
        try:
            text = http_request(url, timeout=10).decode("gbk", errors="replace")
            for line in text.splitlines():
                if "~" not in line or "=" not in line:
                    continue
                lhs, rhs = line.split("=", 1)
                code = lhs.strip().split("_")[-1].upper()
                parts = rhs.strip().strip(";").strip('"').split("~")
                if len(parts) < 46:
                    continue
                price = to_float(parts[3])
                pre_close = to_float(parts[4])
                open_p = to_float(parts[5])
                pct = to_float(parts[32])
                turnover = to_float(parts[38])
                mv_yi = to_float(parts[45])
                vol_ratio = to_float(parts[49]) if len(parts) > 49 else None
                open_pct = None
                if open_p and pre_close and pre_close > 0:
                    open_pct = round((open_p - pre_close) / pre_close * 100.0, 2)
                quotes[code] = {
                    "name": parts[1].strip(),
                    "price": price,
                    "pre_close": pre_close,
                    "open": open_p,
                    "open_pct": open_pct,
                    "pct": pct,
                    "turnover": turnover,
                    "mv_yi": round(mv_yi, 1) if mv_yi is not None else None,
                    "vol_ratio": vol_ratio,
                }
        except Exception as exc:
            print(f"[WARN] gtimg A-share failed: {exc}", file=sys.stderr)
    return quotes


def fetch_gtimg_us_quotes(symbols: list[str]) -> dict[str, dict[str, Any]]:
    quotes: dict[str, dict[str, Any]] = {}
    url = f"https://qt.gtimg.cn/q={','.join(symbols)}"
    try:
        text = http_request(url, timeout=10).decode("gbk", errors="replace")
        for line in text.splitlines():
            if "~" not in line or "=" not in line:
                continue
            lhs, rhs = line.split("=", 1)
            sym = lhs.strip().split("_", 1)[-1]
            parts = rhs.strip().strip(";").strip('"').split("~")
            if len(parts) < 35:
                continue
            price = to_float(parts[3])
            pct = to_float(parts[32])
            quotes[sym] = {"price": price, "pct": pct}
    except Exception as exc:
        print(f"[WARN] gtimg US failed: {exc}", file=sys.stderr)
    return quotes


def fetch_kline_metrics(code: str) -> dict[str, Any]:
    """基于近 30 日 K 线计算均线站位（MA10/MA20）、相对5日量比、连续缩量休整天数。"""
    sym = code.lower()
    url = f"https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={sym},day,,,30,qfq"
    try:
        payload = json.loads(http_request(url, timeout=8).decode("utf-8", errors="replace"))
        node = ((payload.get("data") or {}).get(sym)) or {}
        raw_bars = node.get("qfqday") or node.get("day") or []
        closes = [to_float(b[2]) for b in raw_bars if len(b) >= 6]
        vols = [to_float(b[5]) for b in raw_bars if len(b) >= 6]
        closes = [c for c in closes if c is not None]
        vols = [v for v in vols if v is not None]
        if len(closes) < 10:
            return {}
        last_c = closes[-1]
        ma10 = sum(closes[-10:]) / 10.0
        ma20 = sum(closes[-20:]) / 20.0 if len(closes) >= 20 else ma10
        above_ma = last_c >= ma10 or last_c >= ma20
        avg5_vol = sum(vols[-6:-1]) / 5.0 if len(vols) >= 6 else (sum(vols) / len(vols))
        vol_ratio_5d = round(vols[-1] / avg5_vol, 2) if avg5_vol > 0 else 1.0

        # 统计连续缩量小幅震荡天数
        rest_days = 0
        for j in range(len(closes) - 1, 0, -1):
            dp = abs((closes[j] - closes[j - 1]) / closes[j - 1] * 100.0) if closes[j - 1] > 0 else 0
            if dp <= 2.5 and vols[j] <= avg5_vol * 1.05:
                rest_days += 1
            else:
                break
        return {
            "ma10": round(ma10, 2),
            "ma20": round(ma20, 2),
            "above_ma": above_ma,
            "vol_ratio_5d": vol_ratio_5d,
            "rest_days": rest_days,
        }
    except Exception:
        return {}


def build_offline_seed_data(now: datetime) -> dict[str, Any]:
    """当本地无外网环境时生成贴合真实市场形态的基线快照（浏览器打开后自动直连秒刷实时 A 股 + 美股）。"""
    ov_presets = {
        "ov_nvda": (138.60, 2.74),
        "ov_vrt": (124.85, 5.26),   # ≥+4% 触发液冷发光置顶
        "ov_mu": (108.40, 6.62),    # ≥+4% 触发存储发光置顶
        "ov_etn": (356.20, 3.18),
        "ov_tsla": (262.15, 1.45),
        "ov_rklb": (24.90, -0.85),
    }
    overseas = []
    for ov in OVERSEAS_BENCHMARKS:
        p, pct = ov_presets[ov["id"]]
        overseas.append({**ov, "price": p, "pct": pct})

    # 每只股票的离线基线：(price, pct, open_pct, mv_yi, vol_ratio, above_ma, rest_days)
    stock_presets = {
        # 新型电网 -> 🟢 真主升共振
        "SH600406": (26.48, 3.24, 1.10, 2120.5, 1.48, True, 0),
        "SZ002028": (74.85, 2.52, 0.85, 580.2, 1.26, True, 0),
        "SH600089": (14.62, 1.94, 0.52, 738.0, 1.18, True, 0),
        "SZ002270": (21.36, 10.00, 3.45, 68.5, 2.35, True, 0),    # 9:25 竞价抢跑命中
        "SH688676": (40.72, 4.14, 2.28, 95.8, 1.72, True, 0),     # 9:25 竞价抢跑命中
        "SZ300882": (17.25, 3.60, 1.82, 49.1, 1.54, True, 0),     # 9:25 竞价抢跑命中
        "SZ002823": (15.96, 6.82, 2.65, 51.9, 2.08, True, 0),     # 9:25 竞价抢跑命中
        # AI 液冷 -> 🟢 真主升共振 + 🔥 海外 VRT +5.26% 发光置顶
        "SZ002837": (38.90, 4.65, 2.10, 290.4, 1.85, True, 0),
        "SZ000977": (51.20, 2.86, 1.35, 752.6, 1.42, True, 0),
        "SH603019": (69.45, 2.15, 0.90, 1015.0, 1.30, True, 0),
        "SZ301018": (29.88, 8.12, 3.92, 77.2, 2.46, True, 0),     # 9:25 竞价抢跑命中
        "SZ300990": (38.40, 4.21, 1.95, 64.7, 1.62, True, 0),
        "SZ300499": (20.92, 11.65, 8.20, 63.8, 3.10, True, 0),    # 演示被自动过滤（高开 >7%）
        "SZ002639": (8.24, 4.83, 1.15, 63.2, 1.40, True, 0),
        # 国产存储 -> 🔥 海外 MU +6.62% 发光置顶 + 🟡 小票独舞（演示中军偏弱/小票拉升）
        "SH603986": (106.50, -0.82, 0.65, 712.0, 0.88, False, 1),
        "SH688981": (89.40, -0.45, 0.30, 7120.0, 0.82, True, 2),
        "SZ002371": (398.20, 0.25, 0.40, 2125.0, 0.91, True, 1),
        "SZ001309": (91.40, 8.42, 4.35, 98.4, 2.15, True, 0),
        "SH688766": (81.15, 6.50, 2.85, 86.2, 1.94, True, 0),
        "SH688110": (24.48, 6.90, 10.02, 99.2, 2.80, True, 0),    # 演示被自动过滤（高开 >7%/一字）
        "SZ300327": (24.10, 4.10, 1.40, 82.4, 1.35, False, 0),
        # 算力硬件 -> ⚪ 休整潜伏中（连续缩量 4 天）
        "SZ300308": (142.80, 0.52, 0.20, 1602.0, 0.78, True, 4),
        "SZ300502": (118.50, 0.36, 0.15, 840.5, 0.74, True, 4),
        "SZ002463": (39.60, -0.18, -0.10, 760.2, 0.81, True, 3),
        "SZ300570": (52.90, 0.95, 0.45, 89.2, 0.84, True, 4),
        "SZ300548": (34.42, 0.70, 0.22, 78.6, 0.72, True, 5),
        "SZ300620": (43.58, -0.32, 0.10, 96.1, 0.69, True, 4),
        "SH688498": (119.10, 0.42, 0.35, 98.8, 0.77, False, 3),
        # 人形机器人 -> ⚪ 休整潜伏中（连续缩量 5 天，高低切首选）
        "SZ002050": (25.10, 0.28, -0.15, 936.0, 0.75, True, 5),
        "SH601689": (52.40, -0.22, 0.05, 882.4, 0.71, True, 5),
        "SZ300124": (61.80, 0.45, 0.12, 1654.0, 0.80, True, 4),
        "SH603667": (25.02, 0.88, 0.40, 86.7, 0.82, True, 5),
        "SZ002896": (42.55, 0.94, 0.55, 64.3, 0.79, True, 6),
        "SZ300503": (17.76, -0.67, -0.20, 54.2, 0.68, False, 5),
        "SH603009": (29.55, 0.51, 0.18, 89.7, 0.73, True, 4),
        # 商业航天 -> 🟡 小票独舞（演示中军回落但小盘脉冲）
        "SH600118": (28.15, -1.12, -0.40, 332.8, 0.86, False, 2),
        "SH600879": (9.42, -0.63, -0.21, 310.5, 0.82, False, 2),
        "SZ002085": (17.65, -0.95, -0.50, 374.6, 0.79, False, 3),
        "SZ301005": (33.15, 6.08, 2.42, 45.4, 1.92, True, 0),
        "SZ300900": (24.62, 4.32, 1.68, 59.2, 1.55, True, 0),
        "SZ300101": (20.54, 3.74, 1.25, 94.8, 1.46, False, 0),
        "SZ002792": (15.10, 5.45, 2.10, 78.9, 1.78, True, 0),
    }

    sectors_out = []
    for sec in DEFAULT_SECTORS:
        def hydrate(arr, is_vanguard=False):
            res = []
            for s in arr:
                p, pct, op, mv, vr, above_ma, rd = stock_presets[s["code"]]
                res.append({
                    **s,
                    "price": p,
                    "pct": pct,
                    "open_pct": op,
                    "mv_yi": mv,
                    "vol_ratio": vr,
                    "above_ma": above_ma,
                    "rest_days": rd,
                })
            return res

        anchors = hydrate(sec["anchors"])
        vanguards = hydrate(sec["vanguards"], True)
        avg_rest = round(sum(x["rest_days"] for x in anchors + vanguards) / len(anchors + vanguards))
        sectors_out.append({
            "id": sec["id"],
            "name": sec["name"],
            "subtitle": sec["subtitle"],
            "overseas_id": sec["overseas_id"],
            "rest_days": avg_rest,
            "anchors": anchors,
            "vanguards": vanguards,
        })

    return {
        "meta": {
            "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
            "mode": "seed_baseline",
            "note": "基线快照 · 浏览器打开将自动实时刷新 A 股与海外标杆行情",
        },
        "overseas": overseas,
        "sectors": sectors_out,
    }


def build_dataset() -> dict[str, Any]:
    now = now_bj()
    all_codes = []
    for sec in DEFAULT_SECTORS:
        all_codes.extend(s["code"] for s in sec["anchors"])
        all_codes.extend(s["code"] for s in sec["vanguards"])
    all_codes = list(dict.fromkeys(all_codes))

    a_quotes = fetch_gtimg_a_quotes(all_codes)
    us_quotes = fetch_gtimg_us_quotes([o["symbol"] for o in OVERSEAS_BENCHMARKS])

    if len(a_quotes) < max(5, len(all_codes) // 3):
        print("[INFO] 未连通外网行情源，生成离线基线快照（浏览器打开后将自动实时秒刷行情）", file=sys.stderr)
        return build_offline_seed_data(now)

    kline_map: dict[str, dict[str, Any]] = {}
    with ThreadPoolExecutor(max_workers=12) as ex:
        futs = {ex.submit(fetch_kline_metrics, c): c for c in all_codes}
        for fut in as_completed(futs):
            kline_map[futs[fut]] = fut.result()

    overseas_out = []
    for ov in OVERSEAS_BENCHMARKS:
        uq = us_quotes.get(ov["symbol"], {})
        overseas_out.append({
            **ov,
            "price": uq.get("price"),
            "pct": uq.get("pct"),
        })

    sectors_out = []
    for sec in DEFAULT_SECTORS:
        def hydrate(arr):
            res = []
            for s in arr:
                q = a_quotes.get(s["code"], {})
                km = kline_map.get(s["code"], {})
                vr = q.get("vol_ratio") if q.get("vol_ratio") is not None else km.get("vol_ratio_5d")
                res.append({
                    **s,
                    "name": q.get("name") or s["name"],
                    "price": q.get("price"),
                    "pct": q.get("pct"),
                    "open_pct": q.get("open_pct"),
                    "mv_yi": q.get("mv_yi"),
                    "vol_ratio": vr,
                    "above_ma": km.get("above_ma", True),
                    "rest_days": km.get("rest_days", 0),
                })
            return res

        anchors = hydrate(sec["anchors"])
        vanguards = hydrate(sec["vanguards"])
        rest_vals = [x.get("rest_days", 0) for x in anchors + vanguards]
        avg_rest = round(sum(rest_vals) / len(rest_vals)) if rest_vals else 0
        sectors_out.append({
            "id": sec["id"],
            "name": sec["name"],
            "subtitle": sec["subtitle"],
            "overseas_id": sec["overseas_id"],
            "rest_days": avg_rest,
            "anchors": anchors,
            "vanguards": vanguards,
        })

    return {
        "meta": {
            "generated_at": now.strftime("%Y-%m-%d %H:%M:%S"),
            "mode": "live",
            "note": "腾讯美股隔夜 + A股实时行情/竞价/均线量能双龙对照引擎",
        },
        "overseas": overseas_out,
        "sectors": sectors_out,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="采集赛道双龙榜数据")
    parser.add_argument("--out", default="data.json", help="输出 JSON 路径")
    parser.add_argument("--fallback-js", default="data-fallback.js", help="输出本地兜底 JS 路径")
    args = parser.parse_args()

    dataset = build_dataset()
    out_path = Path(args.out)
    out_path.write_text(json.dumps(dataset, ensure_ascii=False, indent=2), encoding="utf-8")

    fb_path = Path(args.fallback_js)
    fb_path.write_text(
        "window.__SECTOR_DRAGONS_FALLBACK__ = " + json.dumps(dataset, ensure_ascii=False) + ";\n",
        encoding="utf-8",
    )
    print(f"[OK] 生成 {out_path} ({len(dataset['sectors'])} 条赛道, mode={dataset['meta']['mode']})")


if __name__ == "__main__":
    main()
