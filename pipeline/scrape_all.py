# -*- coding: utf-8 -*-
"""
东方财富-天天基金网《开放式基金场外申购状态一览表》全量快照爬虫

页面: https://fund.eastmoney.com/Fund_sgzt.html
接口: https://fund.eastmoney.com/Data/Fund_JJJZ_Data.aspx?t=8&page={page},{size}&sort=fcode,asc&js=reData

以前按 50 条/页抓 551~600 页, 全程 20~35 分钟。抓取期间源站基金会新增/调整,
分页边界随之移动, 于是出现同一代码出现在两页(UNIQUE 冲突)或最后一页条数对不上。
现在把每页条数直接调到覆盖全量(当前 30000 只), 一次请求拿到同一时刻的完整快照,
不再有跨页错位问题。原始响应仍按老格式写到 raw/page_001.txt, 下游解析不用改。

输出: FUND_RAW_DIR/page_001.txt  (服务器原始响应, 原样保存)
"""
import glob
import json
import os
import re
import time
import requests

# 目录可被环境变量覆盖 (GitHub Actions 使用), 默认 <repo>/<name>
BASE_DIR = os.environ.get("FUND_DATA_DIR", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
RAW_DIR = os.environ.get("FUND_RAW_DIR", os.path.join(BASE_DIR, "raw"))
os.makedirs(RAW_DIR, exist_ok=True)

API = "https://fund.eastmoney.com/Data/Fund_JJJZ_Data.aspx"
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "Referer": "https://fund.eastmoney.com/Fund_sgzt.html",
    "Accept": "*/*",
}
# 接口的 page 参数是 "页码,每页条数"。50000 足以包含当前全量(~30000 只),
# 服务端会按实际记录数返回; 若未来超过 50000 会因 pages != 1 明确报错。
SNAPSHOT_PAGE_SIZE = 50000

session = requests.Session()
session.headers.update(HEADERS)


def fetch_snapshot():
    """一次请求拿全量快照, 返回 (原始字节, 解析后的 datas 列表, record 数)。"""
    url = f"{API}?t=8&page=1,{SNAPSHOT_PAGE_SIZE}&sort=fcode,asc&js=reData"
    last_err = None
    for attempt in range(1, 5):
        try:
            r = session.get(url, timeout=(10, 60))
            r.raise_for_status()
            text = r.content.decode("utf-8", errors="replace")
            if "var reData=" not in text[:200] or "datas:[" not in text:
                raise ValueError(f"响应格式异常: {text[:80]!r}")
            m = re.search(r'datas:(\[.*?\]),record:"?(\d+)"?', text, re.S)
            if not m:
                raise ValueError("响应缺少 datas/record 字段")
            datas = json.loads(m.group(1))
            record = int(m.group(2))
            m_pages = re.search(r'pages:"(\d+)"', text)
            pages = int(m_pages.group(1)) if m_pages else -1
            if pages != 1:
                raise ValueError(
                    f"未拿到全量单页快照 (pages={pages}); 源站可能超过 {SNAPSHOT_PAGE_SIZE} 条, "
                    "请调大 SNAPSHOT_PAGE_SIZE")
            if len(datas) != record:
                raise ValueError(f"快照条数不一致: items={len(datas)} record={record}")
            return r.content, datas, record
        except Exception as e:  # noqa: BLE001
            last_err = e
            wait = attempt * 2
            print(f"第{attempt}次尝试失败: {e}; {wait}s 后重试", flush=True)
            time.sleep(wait)
    raise RuntimeError(f"全量快照重试 4 次仍失败: {last_err}")


def main():
    t0 = time.time()

    # 清掉上一轮的分页文件: 旧 page_002... 若残留, 解析脚本会把它们和本次快照混在一起。
    for old in glob.glob(os.path.join(RAW_DIR, "page_*.txt")):
        os.remove(old)

    content, datas, record = fetch_snapshot()
    fp = os.path.join(RAW_DIR, "page_001.txt")
    with open(fp, "wb") as f:
        f.write(content)

    codes = [str(d[0]) for d in datas]
    unique = len(set(codes))
    print(f"抓取完成: 全量单次快照 {record} 条, 唯一基金代码 {unique} 个, "
          f"耗时 {time.time() - t0:.1f}s", flush=True)
    if unique != record:
        print(f"警告: 同一快照内出现 {record - unique} 条重复代码, 将由 parse_and_filter.py 去重",
              flush=True)


if __name__ == "__main__":
    main()
