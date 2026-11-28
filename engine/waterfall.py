#!/usr/bin/env python3
"""
StreamSplit AI — Deterministic Python Decimal Waterfall Engine.
All financial arithmetic uses decimal.Decimal with exact cent quantization
and deterministic penny reconciliation. No floating-point math is used.
"""

from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN, ROUND_HALF_UP, getcontext
import hashlib
import json
import platform
import sys

getcontext().prec = 28

CENT = Decimal("0.01")
ZERO = Decimal("0.00")


def to_dec(value, default="0.00"):
    if value is None or value == "":
        return Decimal(default)
    try:
        return Decimal(str(value).strip())
    except (InvalidOperation, ValueError):
        raise ValueError(f"Invalid decimal value: {value!r}")


def fmt(d: Decimal) -> str:
    return f"{d.quantize(CENT, rounding=ROUND_HALF_UP):.2f}"


def quantize_cent(d: Decimal, rounding_const) -> Decimal:
    return d.quantize(CENT, rounding=rounding_const)


def parse_rounding(mode: str):
    if mode == "ROUND_HALF_UP":
        return ROUND_HALF_UP
    return ROUND_HALF_EVEN


def resolve_partner_party(recipient: str) -> str:
    raw = (recipient or "").strip()
    if not raw or raw.lower() == "creator":
        return "Studio"
    for sep in ("/", "&", ",", "|"):
        if sep in raw:
            parts = [p.strip() for p in raw.split(sep) if p.strip()]
            non_creator = [p for p in parts if p.lower() != "creator"]
            if non_creator:
                return non_creator[0]
    return raw


def compute_waterfall(payload: dict) -> dict:
    rules_graph = payload.get("rules_graph") or {}
    inputs = payload.get("inputs") or {}

    if not rules_graph.get("approved", False):
        raise PermissionError(
            "Execution blocked: Waterfall Rules Graph has not been approved and locked."
        )

    if rules_graph.get("needs_human_review", False):
        raise PermissionError(
            "Execution blocked: Rules Graph still flags unresolved human review items."
        )

    threshold_basis = rules_graph.get("threshold_basis")
    if threshold_basis not in ("gross", "net"):
        raise ValueError(
            f"Execution blocked: threshold_basis must be 'gross' or 'net', got {threshold_basis!r}."
        )

    if rules_graph.get("deduction_order_status") == "requires_confirmation":
        raise PermissionError(
            "Execution blocked: Deduction order requires human confirmation before execution."
        )

    unresolved_blocking = [
        a
        for a in (rules_graph.get("ambiguities") or [])
        if isinstance(a, dict)
        and a.get("severity") == "blocking"
        and not a.get("resolved_value")
    ]
    if unresolved_blocking:
        raise PermissionError(
            "Execution blocked: Unresolved blocking ambiguities remain in Rules Graph."
        )

    rounding_mode_str = inputs.get("rounding_mode", "ROUND_HALF_EVEN")
    rounding_const = parse_rounding(rounding_mode_str)

    gross_revenue = quantize_cent(to_dec(inputs.get("gross_revenue", "0.00")), rounding_const)
    if gross_revenue < ZERO:
        raise ValueError("gross_revenue cannot be negative.")

    prior_cumulative = quantize_cent(
        to_dec(inputs.get("prior_cumulative_revenue", "0.00")), rounding_const
    )
    if prior_cumulative < ZERO:
        raise ValueError("prior_cumulative_revenue cannot be negative.")

    prior_recouped_map_raw = inputs.get("prior_recouped_by_recipient") or {}
    prior_recouped_map = {}
    for k, v in prior_recouped_map_raw.items():
        val = quantize_cent(to_dec(v, "0.00"), rounding_const)
        if val < ZERO:
            raise ValueError(f"prior_recouped for {k} cannot be negative.")
        prior_recouped_map[k] = val

    rules = sorted(rules_graph.get("rules") or [], key=lambda r: int(r.get("step", 0)))
    if not rules:
        raise ValueError("No waterfall rules defined in rules_graph.")

    remaining_pool = gross_revenue
    total_fees_deducted = ZERO
    total_recouped = ZERO
    recipient_totals = {}
    recoupment_status = {}
    steps_output = []

    def add_to_party(party: str, amount: Decimal):
        if amount == ZERO and party not in recipient_totals:
            recipient_totals[party] = ZERO
            return
        recipient_totals[party] = recipient_totals.get(party, ZERO) + amount

    cumulative_fees_so_far = ZERO
    tier_phase_initialized = False
    tier_slice_by_step = {}

    def prepare_tier_slices(start_idx: int, current_remaining_pool: Decimal):
        basis_volume = (
            gross_revenue
            if threshold_basis == "gross"
            else max(ZERO, gross_revenue - cumulative_fees_so_far)
        )
        period_start = prior_cumulative
        period_end = prior_cumulative + basis_volume

        tier_entries = []
        total_span = ZERO
        for r in rules[start_idx:]:
            if r.get("type") != "tiered_split":
                continue
            s_num = int(r.get("step", 0))
            lower = quantize_cent(to_dec(r.get("lower_bound"), "0.00"), rounding_const)
            upper_raw = r.get("upper_bound")
            upper = (
                quantize_cent(to_dec(upper_raw), rounding_const)
                if upper_raw is not None and str(upper_raw).strip() != ""
                else None
            )
            eff_start = max(period_start, lower)
            eff_end = period_end if upper is None else min(period_end, upper)
            span = max(ZERO, eff_end - eff_start)
            tier_entries.append((s_num, span))
            total_span += span

        # If gross-basis spans exceed remaining distributable pool (due to upstream fees/recoupment),
        # scale proportionally across active brackets so tier thresholds preserve exact gross proportions.
        active_indices = [idx for idx, (_, sp) in enumerate(tier_entries) if sp > ZERO]
        if total_span > current_remaining_pool and total_span > ZERO and active_indices:
            allocated_running = ZERO
            last_active_idx = active_indices[-1]
            for idx, (s_num, span) in enumerate(tier_entries):
                if span == ZERO:
                    tier_slice_by_step[s_num] = (ZERO, span, period_start, period_end)
                elif idx == last_active_idx:
                    rem = max(ZERO, current_remaining_pool - allocated_running)
                    tier_slice_by_step[s_num] = (rem, span, period_start, period_end)
                else:
                    prop = quantize_cent(
                        current_remaining_pool * (span / total_span), rounding_const
                    )
                    prop = min(prop, max(ZERO, current_remaining_pool - allocated_running))
                    allocated_running += prop
                    tier_slice_by_step[s_num] = (prop, span, period_start, period_end)
        else:
            pool_left = current_remaining_pool
            for s_num, span in tier_entries:
                sl = min(pool_left, span)
                pool_left -= sl
                tier_slice_by_step[s_num] = (sl, span, period_start, period_end)

    for idx, rule in enumerate(rules):
        step_num = int(rule.get("step", 0))
        rule_type = rule.get("type")
        label = rule.get("label") or f"Step {step_num}: {rule_type}"
        recipient = rule.get("recipient") or "Platform"
        source_clause = rule.get("source_clause") or "Unspecified"
        input_pool = remaining_pool
        breakdown = {}
        rounding_adj = ZERO
        formula_expr = ""
        notes = ""
        allocated_this_step = ZERO

        if remaining_pool <= ZERO:
            steps_output.append({
                "step": step_num,
                "type": rule_type,
                "label": label,
                "source_clause": source_clause,
                "input_pool": fmt(input_pool),
                "deducted_or_allocated": "0.00",
                "remaining_pool": "0.00",
                "breakdown_by_party": {},
                "formula_expression": "remaining_pool == $0.00 -> $0.00 allocated",
                "rounding_adjustment": "0.00",
                "notes": "Pool exhausted by prior waterfall steps.",
            })
            continue

        if rule_type in ("platform_fee", "deduction"):
            rate = to_dec(rule.get("rate"), "0") if rule.get("rate") is not None else ZERO
            fixed_amt = (
                quantize_cent(to_dec(rule.get("fixed_amount"), "0.00"), rounding_const)
                if rule.get("fixed_amount") is not None
                else ZERO
            )
            deduction_basis = rule.get("deduction_basis") or "gross"
            base_amt = gross_revenue if deduction_basis == "gross" else remaining_pool

            raw_fee = (base_amt * rate) + fixed_amt
            fee_amt = min(remaining_pool, quantize_cent(raw_fee, rounding_const))
            remaining_pool -= fee_amt
            total_fees_deducted += fee_amt
            cumulative_fees_so_far += fee_amt
            allocated_this_step = fee_amt
            add_to_party(recipient, fee_amt)
            breakdown[recipient] = fmt(fee_amt)

            parts = []
            if rate > ZERO:
                parts.append(f"({fmt(base_amt)} × {rate})")
            if fixed_amt > ZERO:
                parts.append(f"${fmt(fixed_amt)} fixed")
            formula_expr = " + ".join(parts) + f" = ${fmt(fee_amt)}" if parts else "$0.00"
            notes = f"Deducted on {deduction_basis} basis before downstream distributions."

        elif rule_type == "recoupment":
            cap = quantize_cent(to_dec(rule.get("cap"), "0.00"), rounding_const)
            prior_rec = prior_recouped_map.get(recipient, ZERO)
            remaining_cap = max(ZERO, cap - prior_rec)
            recoup_amt = min(remaining_pool, remaining_cap)
            remaining_pool -= recoup_amt
            total_recouped += recoup_amt
            allocated_this_step = recoup_amt
            add_to_party(recipient, recoup_amt)
            breakdown[recipient] = fmt(recoup_amt)

            recoupment_status[recipient] = {
                "cap": fmt(cap),
                "prior_recouped": fmt(prior_rec),
                "recouped_this_period": fmt(recoup_amt),
                "cumulative_recouped": fmt(prior_rec + recoup_amt),
                "remaining_to_recoup": fmt(max(ZERO, remaining_cap - recoup_amt)),
            }
            formula_expr = (
                f"min(pool ${fmt(input_pool)}, cap ${fmt(cap)} - prior ${fmt(prior_rec)}) = ${fmt(recoup_amt)}"
            )
            if remaining_cap == ZERO:
                notes = f"{recipient} recoupment cap already satisfied in prior periods."
            else:
                notes = f"Remaining unrecouped balance after period: ${fmt(max(ZERO, remaining_cap - recoup_amt))}."

        elif rule_type == "tiered_split":
            if not tier_phase_initialized:
                prepare_tier_slices(idx, remaining_pool)
                tier_phase_initialized = True

            lower = quantize_cent(to_dec(rule.get("lower_bound"), "0.00"), rounding_const)
            upper_raw = rule.get("upper_bound")
            upper = (
                quantize_cent(to_dec(upper_raw), rounding_const)
                if upper_raw is not None and str(upper_raw).strip() != ""
                else None
            )

            creator_share = to_dec(rule.get("creator_share"), "0")
            studio_share = to_dec(rule.get("studio_share"), "0")

            slice_amt, bracket_span, period_start, period_end = tier_slice_by_step.get(
                step_num, (ZERO, ZERO, prior_cumulative, prior_cumulative)
            )
            slice_amt = min(remaining_pool, slice_amt)
            remaining_pool -= slice_amt
            allocated_this_step = slice_amt

            upper_label = f"${fmt(upper)}" if upper is not None else "∞"
            if slice_amt > ZERO:
                c_amt = quantize_cent(slice_amt * creator_share, rounding_const)
                s_amt = quantize_cent(slice_amt * studio_share, rounding_const)

                diff = slice_amt - (c_amt + s_amt)
                if diff != ZERO:
                    c_amt += diff
                    rounding_adj = diff

                studio_party = resolve_partner_party(recipient)
                add_to_party("Creator", c_amt)
                add_to_party(studio_party, s_amt)
                breakdown["Creator"] = fmt(c_amt)
                breakdown[studio_party] = fmt(s_amt)

                formula_expr = (
                    f"Tier [${fmt(lower)}–{upper_label}] ({threshold_basis} basis): "
                    f"${fmt(slice_amt)} × ({creator_share * 100:.2f}% / {studio_share * 100:.2f}%) "
                    f"= Creator ${fmt(c_amt)} + {studio_party} ${fmt(s_amt)}"
                )
                notes = (
                    f"Period window [${fmt(period_start)}–${fmt(period_end)}] overlapped tier by ${fmt(bracket_span)}."
                )
            else:
                formula_expr = (
                    f"Tier [${fmt(lower)}–{upper_label}] ({threshold_basis} basis): $0.00 in bracket"
                )
                notes = f"Period window [${fmt(period_start)}–${fmt(period_end)}] did not intersect tier."

        elif rule_type == "flat_split":
            creator_share = to_dec(rule.get("creator_share"), "0")
            studio_share = to_dec(rule.get("studio_share"), "0")
            slice_amt = remaining_pool
            remaining_pool = ZERO
            allocated_this_step = slice_amt

            c_amt = quantize_cent(slice_amt * creator_share, rounding_const)
            s_amt = quantize_cent(slice_amt * studio_share, rounding_const)
            diff = slice_amt - (c_amt + s_amt)
            if diff != ZERO:
                c_amt += diff
                rounding_adj = diff

            studio_party = resolve_partner_party(recipient)
            add_to_party("Creator", c_amt)
            add_to_party(studio_party, s_amt)
            breakdown["Creator"] = fmt(c_amt)
            breakdown[studio_party] = fmt(s_amt)
            formula_expr = (
                f"Remaining ${fmt(slice_amt)} × ({creator_share * 100:.2f}% / {studio_share * 100:.2f}%) "
                f"= Creator ${fmt(c_amt)} + {studio_party} ${fmt(s_amt)}"
            )
            notes = "Flat split applied to remaining distributable pool."

        else:
            raise ValueError(f"Unsupported rule type: {rule_type!r}")

        steps_output.append({
            "step": step_num,
            "type": rule_type,
            "label": label,
            "source_clause": source_clause,
            "input_pool": fmt(input_pool),
            "deducted_or_allocated": fmt(allocated_this_step),
            "remaining_pool": fmt(remaining_pool),
            "breakdown_by_party": breakdown,
            "formula_expression": formula_expr,
            "rounding_adjustment": fmt(rounding_adj),
            "notes": notes,
        })

    if remaining_pool > ZERO:
        add_to_party("Unallocated_Reserve", remaining_pool)
        steps_output.append({
            "step": len(steps_output) + 1,
            "type": "unallocated_remainder",
            "label": "Unallocated Pool Remainder",
            "source_clause": "N/A",
            "input_pool": fmt(remaining_pool),
            "deducted_or_allocated": fmt(remaining_pool),
            "remaining_pool": "0.00",
            "breakdown_by_party": {"Unallocated_Reserve": fmt(remaining_pool)},
            "formula_expression": f"Unmatched pool remainder = ${fmt(remaining_pool)}",
            "rounding_adjustment": "0.00",
            "notes": "Pool funds remained after executing all defined tiers.",
        })
        remaining_pool = ZERO

    sum_all = sum(recipient_totals.values(), ZERO)
    discrepancy = gross_revenue - sum_all
    net_distributable = gross_revenue - total_fees_deducted

    rules_hash = rules_graph.get("rules_hash") or hashlib.sha256(
        json.dumps(rules_graph.get("rules", []), sort_keys=True).encode("utf-8")
    ).hexdigest()

    return {
        "contract_id": rules_graph.get("contract_id", "UNKNOWN"),
        "currency": rules_graph.get("currency", "USD"),
        "gross_revenue": fmt(gross_revenue),
        "total_fees_deducted": fmt(total_fees_deducted),
        "net_distributable_revenue": fmt(net_distributable),
        "total_recouped": fmt(total_recouped),
        "threshold_basis_applied": threshold_basis,
        "rounding_mode": rounding_mode_str,
        "recipient_totals": {k: fmt(v) for k, v in recipient_totals.items()},
        "recoupment_status": recoupment_status,
        "steps": steps_output,
        "reconciliation_check": {
            "sum_all_allocations": fmt(sum_all),
            "gross_revenue": fmt(gross_revenue),
            "discrepancy": fmt(discrepancy),
            "balanced": discrepancy == ZERO,
        },
        "engine_metadata": {
            "python_version": platform.python_version(),
            "decimal_precision": getcontext().prec,
            "rules_hash": rules_hash,
        },
    }


def main():
    try:
        raw = sys.stdin.read()
        if not raw.strip():
            raise ValueError("Empty stdin payload")
        payload = json.loads(raw)
        result = compute_waterfall(payload)
        sys.stdout.write(json.dumps({"ok": True, "result": result}))
    except Exception as exc:
        sys.stdout.write(
            json.dumps({
                "ok": False,
                "error": str(exc),
                "error_type": type(exc).__name__,
            })
        )
        sys.exit(0)


if __name__ == "__main__":
    main()
