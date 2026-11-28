import type { ContractVersion, RuleDiffItem, VersionDiffResult, WaterfallRule } from '../src/types/streamsplit.ts';

function ruleKey(rule: WaterfallRule, index: number): string {
  if (rule.rule_id && rule.rule_id.trim()) {
    return `${rule.type}:${rule.rule_id.trim()}`;
  }
  return `${rule.type}:step-${rule.step || index + 1}:${rule.recipient}`;
}

const COMPARED_RULE_FIELDS: Array<keyof WaterfallRule> = [
  'step',
  'type',
  'label',
  'recipient',
  'deduction_priority',
  'threshold_basis',
  'rate',
  'fixed_amount',
  'deduction_basis',
  'cap',
  'lower_bound',
  'upper_bound',
  'creator_share',
  'studio_share',
  'source_clause',
];

function stringifyVal(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return String(val);
}

export function computeVersionDiff(
  contractId: string,
  fromVersion: ContractVersion,
  toVersion: ContractVersion
): VersionDiffResult {
  const g1 = fromVersion.rules_graph;
  const g2 = toVersion.rules_graph;

  const metadataChanges: VersionDiffResult['metadata_changes'] = [];
  if (g1 && g2) {
    const metaFields: Array<[string, string | null, string | null]> = [
      ['currency', g1.currency, g2.currency],
      ['threshold_basis', g1.threshold_basis, g2.threshold_basis],
      ['deduction_order_status', g1.deduction_order_status, g2.deduction_order_status],
      ['effective_date', g1.effective_date, g2.effective_date],
    ];
    for (const [field, b, a] of metaFields) {
      if (b !== a) {
        metadataChanges.push({ field, before: b, after: a });
      }
    }
  } else if (fromVersion.original_text !== toVersion.original_text) {
    metadataChanges.push({
      field: 'compiled_status',
      before: g1 ? 'compiled' : 'uncompiled',
      after: g2 ? 'compiled' : 'uncompiled',
    });
  }

  const rules1 = g1?.rules || [];
  const rules2 = g2?.rules || [];

  const map1 = new Map<string, WaterfallRule>();
  rules1.forEach((r, idx) => map1.set(ruleKey(r, idx), r));

  const map2 = new Map<string, WaterfallRule>();
  rules2.forEach((r, idx) => map2.set(ruleKey(r, idx), r));

  const allKeys = Array.from(new Set([...map1.keys(), ...map2.keys()]));
  const ruleDiffs: RuleDiffItem[] = [];
  let hasBreakingFinancialChanges = metadataChanges.some(
    (m) => m.field === 'threshold_basis' || m.field === 'deduction_order_status' || m.field === 'currency'
  );

  for (const key of allKeys) {
    const r1 = map1.get(key);
    const r2 = map2.get(key);

    if (!r1 && r2) {
      hasBreakingFinancialChanges = true;
      ruleDiffs.push({
        rule_key: key,
        change_type: 'added',
        source_clause_before: null,
        source_clause_after: r2.source_clause,
        field_changes: [
          { field: 'type', before: null, after: r2.type },
          { field: 'recipient', before: null, after: r2.recipient },
          ...(r2.rate ? [{ field: 'rate', before: null, after: r2.rate }] : []),
          ...(r2.cap ? [{ field: 'cap', before: null, after: r2.cap }] : []),
          ...(r2.creator_share
            ? [{ field: 'creator_share', before: null, after: r2.creator_share }]
            : []),
          ...(r2.studio_share
            ? [{ field: 'studio_share', before: null, after: r2.studio_share }]
            : []),
        ],
        summary: `Added ${r2.type} rule "${r2.label}" (${r2.source_clause})`,
      });
      continue;
    }

    if (r1 && !r2) {
      hasBreakingFinancialChanges = true;
      ruleDiffs.push({
        rule_key: key,
        change_type: 'removed',
        source_clause_before: r1.source_clause,
        source_clause_after: null,
        field_changes: [
          { field: 'type', before: r1.type, after: null },
          { field: 'recipient', before: r1.recipient, after: null },
        ],
        summary: `Removed ${r1.type} rule "${r1.label}" (${r1.source_clause})`,
      });
      continue;
    }

    if (r1 && r2) {
      const changes: RuleDiffItem['field_changes'] = [];
      for (const f of COMPARED_RULE_FIELDS) {
        const b = stringifyVal(r1[f]);
        const a = stringifyVal(r2[f]);
        if (b !== a) {
          changes.push({ field: String(f), before: b, after: a });
        }
      }
      if (changes.length > 0) {
        hasBreakingFinancialChanges = true;
        ruleDiffs.push({
          rule_key: key,
          change_type: 'modified',
          source_clause_before: r1.source_clause,
          source_clause_after: r2.source_clause,
          field_changes: changes,
          summary: `Modified ${r2.label}: ${changes.map((c) => `${c.field} (${c.before ?? 'null'} -> ${c.after ?? 'null'})`).join(', ')}`,
        });
      } else {
        ruleDiffs.push({
          rule_key: key,
          change_type: 'unchanged',
          source_clause_before: r1.source_clause,
          source_clause_after: r2.source_clause,
          field_changes: [],
          summary: `Unchanged: ${r2.label} (${r2.source_clause})`,
        });
      }
    }
  }

  return {
    contract_id: contractId,
    from_version: fromVersion.version_number,
    to_version: toVersion.version_number,
    metadata_changes: metadataChanges,
    rule_diffs: ruleDiffs,
    amendments_recorded: g2?.amendments_and_overrides || [],
    has_breaking_financial_changes: hasBreakingFinancialChanges,
  };
}
