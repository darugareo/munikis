#!/usr/bin/env python3
"""Mem0評価ハーネス ランナー（ケース読み込み -> プロンプト組み立て -> 予測 -> 比較 -> 集計・保存）.

予測器:
  - mode=mock: 実モデルを使わない機械的なスタブ（配管検証用）。
    ケースの出現順に ADD/UPDATE/DELETE/NOOP を機械的に割り当てるだけであり、
    分類器ではない。結果ファイルにも mode=MOCK と明記される。
  - mode=meta: Meta Model API の Muse Ember 1.1 で実モデル実行する。
    エンドポイント: POST https://api.meta.ai/v1/chat/completions（OpenAI互換）
    認証: 環境変数 MODEL_API_KEY を Bearer トークンとして送る。
          キーは Model API ダッシュボード（dev.meta.ai）で本人が発行するもの。
          キーが未設定ならネットワーク呼び出しをせずにエラー終了する。
    無料期間: 2026-12-08 〜 2026-12-15 23:59 PT（JST 2026-12-16 16:59）まで
              muse-ember-1.1 は Model API 上で無料（150 RPM / 3,000,000 TPM）。
              期間後は入力 $0.07 / 出力 $0.35（100万トークン当たり）。

使い方:
  python3 run_smoke.py [--mode mock|meta] [--dry-run]
  --dry-run: リクエストを組み立てて表示するだけで、実際には送信しない（課金・呼び出しなし）。
出力:
  eval/results/smoke-<YYYY-MM-DD>/results.json, manifest.json
"""
import argparse
import datetime
import hashlib
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request

EVAL_DIR = pathlib.Path(__file__).resolve().parent.parent
CASES_PATH = EVAL_DIR / "fixtures" / "cases.jsonl"
PROMPT_PATH = EVAL_DIR / "prompts" / "classify-v1.md"

MOCK_LABELS = ["ADD", "UPDATE", "DELETE", "NOOP"]
LABELS = ["ADD", "UPDATE", "DELETE", "NOOP"]

META_BASE_URL = "https://api.meta.ai/v1"
META_MODEL_ID = "muse-ember-1.1"
META_MODEL_NAME = "Muse Ember 1.1"
META_FREE_UNTIL_PT = "2026-12-15T23:59:00-08:00"  # 公式 pricing ページ記載


def load_cases():
    cases = []
    for line in CASES_PATH.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line:
            cases.append(json.loads(line))
    return cases


def build_prompt(template, case):
    memories = case.get("existing_memories") or []
    memories_text = "\n".join(f"- {m}" for m in memories) if memories else "（なし）"
    return template.replace("{{existing_memories}}", memories_text).replace(
        "{{conversation}}", case["conversation"]
    )


def mock_predict(index, _prompt):
    # 機械的スタブ: 出現順にラベルを回すだけ。分類の意味は持たない。
    # メモリ文は生成しない（None）。expected_memory の比較経路だけを通す。
    return MOCK_LABELS[index % len(MOCK_LABELS)], None


def build_meta_request(prompt):
    """Meta Model API（Chat Completions）へのリクエストボディを組み立てる。"""
    return {
        "model": META_MODEL_ID,
        "messages": [{"role": "user", "content": prompt}],
        "temperature": 0,
    }


def extract_label(text):
    """モデル出力から操作ラベルを1つ取り出す。取れなければ None。"""
    if not text:
        return None
    upper = text.upper()
    for label in LABELS:
        if re.search(rf"\b{label}\b", upper):
            return label
    return None


def meta_predict(prompt, api_key, dry_run=False):
    """Muse Ember 1.1 に分類させる。dry_run 時は送信せずペイロードを返す。"""
    body = build_meta_request(prompt)
    if dry_run:
        return ("__DRY_RUN__", None, body)
    data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(
        f"{META_BASE_URL}/chat/completions",
        data=data,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    last_error = None
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            content = payload["choices"][0]["message"]["content"]
            # プロンプト v1 はラベルのみを要求するので predicted_memory は常に None
            return extract_label(content), None, content
        except urllib.error.HTTPError as e:
            last_error = e
            if e.code == 429 and attempt < 3:
                # 公式ドキュメント推奨: 指数バックオフ（Retry-After があれば優先）
                retry_after = e.headers.get("Retry-After") if e.headers else None
                wait = float(retry_after) if retry_after else 0.5 * (2 ** attempt)
                time.sleep(wait)
                continue
            raise
    raise last_error


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["mock", "meta"], default="mock",
                        help="mock=機械的スタブ / meta=Muse Ember 1.1 実モデル")
    parser.add_argument("--dry-run", action="store_true",
                        help="リクエストを送信せず、組み立て結果だけを表示する")
    args = parser.parse_args()

    cases = load_cases()
    template = PROMPT_PATH.read_text(encoding="utf-8")
    prompt_hash = hashlib.sha256(template.encode("utf-8")).hexdigest()

    api_key = None
    if args.mode == "meta" and not args.dry_run:
        api_key = os.environ.get("MODEL_API_KEY")
        if not api_key:
            print(
                "ERROR: MODEL_API_KEY が未設定です。実モデル実行は行いません。\n"
                "本人が Model API ダッシュボード（https://dev.meta.ai → API keys → "
                "Create API key）でキーを発行し、環境変数 MODEL_API_KEY に設定してください。",
                file=sys.stderr,
            )
            return 2

    records = []
    dry_run_payloads = []
    for i, case in enumerate(cases):
        prompt = build_prompt(template, case)
        raw_output = None
        if args.mode == "mock":
            predicted, predicted_memory = mock_predict(i, prompt)
        else:
            predicted, predicted_memory, raw_output = meta_predict(
                prompt, api_key, dry_run=args.dry_run)
            if args.dry_run:
                dry_run_payloads.append({"id": case["id"], "request": raw_output})
                continue
        expected = case["expected_operation"]
        expected_memory = case.get("expected_memory")
        record = {
            "id": case["id"],
            "predicted_operation": predicted,
            "expected_operation": expected,
            "match": predicted == expected,
            "expected_memory": expected_memory,
            "predicted_memory": predicted_memory,
            # expected_memory が無いケースでは比較対象なし（null）
            "memory_match": (predicted_memory == expected_memory)
            if expected_memory is not None else None,
        }
        if args.mode == "meta":
            record["raw_output"] = raw_output
        records.append(record)

    if args.dry_run:
        print(json.dumps({
            "mode": "DRY_RUN",
            "provider": "meta-model-api" if args.mode == "meta" else None,
            "model": META_MODEL_ID if args.mode == "meta" else None,
            "endpoint": f"{META_BASE_URL}/chat/completions" if args.mode == "meta" else None,
            "cases": len(cases),
            "requests": dry_run_payloads if args.mode == "meta" else [],
        }, ensure_ascii=False, indent=2))
        return 0

    matched = sum(1 for r in records if r["match"])
    memory_checked = sum(1 for r in records if r["memory_match"] is not None)
    memory_matched = sum(1 for r in records if r["memory_match"])
    run_date = datetime.date.today().isoformat()
    run_id = f"smoke-{run_date}"
    run_dir = EVAL_DIR / "results" / run_id
    suffix = 2
    while run_dir.exists():  # 同日再実行で既存の結果を潰さない
        run_id = f"smoke-{run_date}-{suffix}"
        run_dir = EVAL_DIR / "results" / run_id
        suffix += 1
    run_dir.mkdir(parents=True, exist_ok=True)

    is_meta = args.mode == "meta"
    results = {
        "run_id": run_id,
        "mode": "REAL" if is_meta else "MOCK",
        "provider": "meta-model-api" if is_meta else None,
        "model": META_MODEL_NAME if is_meta else None,
        "model_id": META_MODEL_ID if is_meta else None,
        "date": run_date,
        "cases": records,
        "summary": {"total": len(records), "matched": matched,
                    "mismatched": len(records) - matched,
                    "memory_checked": memory_checked,
                    "memory_matched": memory_matched},
    }
    manifest = {
        "run_id": run_id,
        "mode": "REAL" if is_meta else "MOCK",
        "provider": "meta-model-api" if is_meta else None,
        "model": META_MODEL_NAME if is_meta else None,
        "model_id": META_MODEL_ID if is_meta else None,
        "endpoint": f"{META_BASE_URL}/chat/completions" if is_meta else None,
        "temperature": 0 if is_meta else None,
        "free_period_until_pt": META_FREE_UNTIL_PT if is_meta else None,
        "command": f"python3 scripts/run_smoke.py --mode {args.mode}",
        "cases_path": str(CASES_PATH),
        "cases_count": len(cases),
        "prompt_path": str(PROMPT_PATH),
        "prompt_sha256": prompt_hash,
        "results_path": str(run_dir / "results.json"),
    }
    (run_dir / "results.json").write_text(
        json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (run_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(f"mode={'REAL' if is_meta else 'MOCK'} cases={len(records)} matched={matched} "
          f"-> {run_dir / 'results.json'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
