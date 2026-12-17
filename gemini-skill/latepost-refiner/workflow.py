"""Antigravity native `run_workflow` script for LatePost-Refiner.

Orchestrates parallel Scout -> Verify/Dedup -> Refine -> Deterministic Audit -> Optional Logic/Summary/Timeline
using Antigravity's built-in `agent`, `parallel`, `phase`, and `log` primitives (no API key needed),
while delegating all deterministic clustering, glossary rendering, chunk stitching, source-aware auditing,
and artifact generation to the bundled Node helper `scripts/gemini-native.mjs`.
"""

import json
import os
import subprocess
import tempfile
from pathlib import Path


def _run_helper(helper_path: str, command: str, flag_pairs: list[tuple[str, str]]) -> dict:
    cmd = ["node", helper_path, command]
    for k, v in flag_pairs:
        cmd.extend([k, str(v)])
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(
            f"gemini-native.mjs {command} failed (exit {proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}"
        )
    return json.loads(proc.stdout)


def _write_json(path: Path, data) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return str(path)


def _ag_model_for(entry: dict) -> str:
    tier = entry.get("antigravity_model")
    if tier in ("flash_lite", "flash", "pro", "inherit"):
        return tier
    stage = entry.get("stage", "")
    if stage in ("scout", "stitch", "check", "verify", "dedup"):
        return "flash"
    if stage in ("summary", "timeline"):
        return "pro"
    return "inherit"


async def _safe_agent(prompt_text: str, schema: dict, role: str, model: str):
    try:
        return await agent(prompt_text, schema=schema, role=role, model=model)
    except Exception as exc:
        log(f"⚠ {role} 失败：{exc}")
        return None


async def main():
    a = args if isinstance(args, dict) else {}
    skill_dir = Path(a.get("skillDir") or Path.cwd()).resolve()
    helper = str(skill_dir / "scripts" / "gemini-native.mjs")
    if not os.path.exists(helper):
        raise FileNotFoundError(f"Missing bundled helper: {helper}")

    out_dir = Path(a["outputDir"]).resolve()
    work_dir = out_dir / "_gemini-native"
    work_dir.mkdir(parents=True, exist_ok=True)

    phase("Prepare")
    raw_args_path = _write_json(work_dir / "input-args.json", {**a, "skillDir": str(skill_dir)})
    prep = _run_helper(helper, "prepare", [("--args", raw_args_path)])
    norm_args_path = prep["argsPath"]
    first_prompts = prep.get("prompts", [])
    log(f"已准备 {len(first_prompts)} 个初始任务（args={norm_args_path}）")

    is_single_pass = len(first_prompts) == 1 and first_prompts[0].get("stage") == "single-pass"

    if is_single_pass:
        phase("Refine")
        p0 = first_prompts[0]
        prompt_text = Path(p0["path"]).read_text(encoding="utf-8")
        rep = await _safe_agent(
            prompt_text,
            schema=p0.get("schema") or {"type": "object"},
            role=f"精校 {p0.get('label', 'file')}",
            model=_ag_model_for(p0),
        )
        refined_path = _write_json(work_dir / "refined.json", [rep] if rep else [])
        state_seed = _write_json(
            work_dir / "state-single-pass.json",
            {
                "refinePlan": [
                    {
                        "label": p0.get("label"),
                        "outPath": json.loads(Path(norm_args_path).read_text(encoding="utf-8"))["files"][0]["outPath"],
                        "chunked": False,
                        "partPaths": [],
                    }
                ],
                "glossary": "",
                "resultSeed": {
                    "outputDir": str(out_dir),
                    "glossaryPath": None,
                    "refined": [],
                    "failed": [],
                    "incomplete": [],
                    "unchecked": [],
                    "openQuestions": [],
                },
            },
        )
        after_ref = _run_helper(
            helper, "after-refine", [("--args", norm_args_path), ("--state", state_seed), ("--refined", refined_path)]
        )
        state_after_refine = after_ref["statePath"]
    else:
        phase("Scout")
        log(f"并行侦察 {len(first_prompts)} 个任务…")

        async def _run_scout(entry):
            text = Path(entry["path"]).read_text(encoding="utf-8")
            res = await _safe_agent(
                text,
                schema=entry.get("schema") or {"type": "object"},
                role=f"侦察 {entry.get('label', 'file')}",
                model=_ag_model_for(entry),
            )
            return (entry["label"], res)

        scout_pairs = await parallel(first_prompts, _run_scout)
        findings_map = {label: data for label, data in scout_pairs if data is not None}
        findings_path = _write_json(work_dir / "findings.json", findings_map)
        after_sc = _run_helper(
            helper, "after-scout", [("--args", norm_args_path), ("--findings", findings_path)]
        )

        phase("Verify")
        verify_prompts = after_sc.get("verifyPrompts", [])
        dedup_path_file = after_sc.get("dedupPromptPath")
        state_after_scout = json.loads(Path(after_sc["statePath"]).read_text(encoding="utf-8"))
        dedup_entry = state_after_scout.get("dedupPrompt")

        verify_jobs = []
        for vp in verify_prompts:
            verify_jobs.append(("verify", vp))
        if dedup_entry and dedup_path_file:
            verify_jobs.append(("dedup", dedup_entry))

        async def _run_vjob(item):
            kind, entry = item
            text = Path(entry["path"]).read_text(encoding="utf-8")
            res = await _safe_agent(
                text,
                schema=entry.get("schema") or {"type": "object"},
                role=f"{'核实' if kind == 'verify' else '同指排查'} {entry.get('label', '')}".strip(),
                model=_ag_model_for(entry),
            )
            return (kind, res)

        v_results = await parallel(verify_jobs, _run_vjob) if verify_jobs else []
        verified_parts = [res for kind, res in v_results if kind == "verify" and res is not None]
        dedup_res = next((res for kind, res in v_results if kind == "dedup" and res is not None), {"suspects": []})
        verified_path = _write_json(work_dir / "verified.json", verified_parts)
        dedup_json_path = _write_json(work_dir / "dedup.json", dedup_res)
        after_ver = _run_helper(
            helper,
            "after-verify",
            [
                ("--args", norm_args_path),
                ("--state", after_sc["statePath"]),
                ("--verified", verified_path),
                ("--dedup", dedup_json_path),
            ],
        )
        log(f"校对表已生成：{after_ver['glossaryPath']}")

        phase("Refine")
        refine_prompts = after_ver.get("refinePrompts", [])
        log(f"并行精校 {len(refine_prompts)} 个单元…")

        async def _run_refine(entry):
            text = Path(entry["path"]).read_text(encoding="utf-8")
            res = await _safe_agent(
                text,
                schema=entry.get("schema") or {"type": "object"},
                role=f"精校 {entry.get('label', 'file')}",
                model=_ag_model_for(entry),
            )
            if isinstance(res, dict) and not res.get("label"):
                res["label"] = entry.get("label")
            return res

        refined_list = await parallel(refine_prompts, _run_refine)
        refined_path = _write_json(work_dir / "refined.json", [r for r in refined_list if r is not None])
        after_ref = _run_helper(
            helper,
            "after-refine",
            [("--args", norm_args_path), ("--state", after_ver["statePath"]), ("--refined", refined_path)],
        )
        state_after_refine = after_ref["statePath"]

    phase("Audit & Deliver")
    deliv = _run_helper(
        helper, "deliver-prompts", [("--args", norm_args_path), ("--state", state_after_refine)]
    )
    body_gate = deliv.get("bodyGate", {})
    log(f"正文发布门禁：{body_gate.get('status', 'unknown')}")

    deliver_prompts = deliv.get("prompts", [])
    logic_plan_prompts = [p for p in deliver_prompts if p.get("stage") == "logic-plan"]
    other_prompts = [p for p in deliver_prompts if p.get("stage") != "logic-plan"]

    deliver_state_path = state_after_refine
    logic_results = []
    if logic_plan_prompts:
        async def _run_lplan(entry):
            text = Path(entry["path"]).read_text(encoding="utf-8")
            res = await _safe_agent(
                text,
                schema=entry.get("schema") or {"type": "object"},
                role=f"逻辑重排方案 {entry.get('label', '')}",
                model=_ag_model_for(entry),
            )
            if isinstance(res, dict) and not res.get("label"):
                res["label"] = entry.get("label")
            return res

        plan_list = await parallel(logic_plan_prompts, _run_lplan)
        plans_path = _write_json(work_dir / "logic-plans.json", [p for p in plan_list if p is not None])
        after_lp = _run_helper(
            helper,
            "after-logic-plan",
            [("--args", norm_args_path), ("--state", state_after_refine), ("--plans", plans_path)],
        )
        deliver_state_path = after_lp["statePath"]
        for lw in after_lp.get("logicWritePrompts", []):
            other_prompts.append(lw)

    summary_res = None
    timeline_res = None
    if other_prompts:
        async def _run_deliver(entry):
            text = Path(entry["path"]).read_text(encoding="utf-8")
            stage = entry.get("stage")
            schema = entry.get("schema") or {"type": "string"}
            res = await _safe_agent(
                text,
                schema=schema,
                role=f"交付 {stage} {entry.get('label', '')}".strip(),
                model=_ag_model_for(entry),
            )
            return (stage, entry.get("label"), res)

        d_results = await parallel(other_prompts, _run_deliver)
        for stage, label, res in d_results:
            if res is None:
                continue
            if stage == "logic":
                if isinstance(res, dict) and not res.get("label"):
                    res["label"] = label
                logic_results.append(res)
            elif stage == "summary":
                summary_res = res
            elif stage == "timeline":
                timeline_res = res

    after_deliv_flags = [("--args", norm_args_path), ("--state", deliver_state_path)]
    if logic_results:
        after_deliv_flags.append(("--logic", _write_json(work_dir / "logic.json", logic_results)))
    if summary_res is not None:
        after_deliv_flags.append(("--summary", _write_json(work_dir / "summary.json", summary_res)))
    if timeline_res is not None:
        after_deliv_flags.append(("--timeline", _write_json(work_dir / "timeline.json", timeline_res)))

    deliv_out = _run_helper(helper, "after-deliver", after_deliv_flags)
    audited = _run_helper(
        helper, "audit", [("--args", norm_args_path), ("--result", deliv_out["resultPath"])]
    )
    artifacts = _run_helper(
        helper, "artifacts", [("--args", norm_args_path), ("--result", audited["resultPath"])]
    )

    summary = {
        "outputDir": str(out_dir),
        "reviewPath": artifacts.get("reviewPath"),
        "manifestPath": artifacts.get("manifestPath"),
        "auditFailed": audited.get("auditFailed", []),
        "logicFailed": audited.get("logicFailed", []),
    }
    log(f"完成：review={summary['reviewPath']} · run={summary['manifestPath']}")
    print(json.dumps(summary, ensure_ascii=False, indent=2))


await main()
