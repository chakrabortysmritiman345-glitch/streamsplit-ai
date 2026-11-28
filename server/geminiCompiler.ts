import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { classifyCompilerComplexity } from './adaptiveThinking.ts';
import { loadModelConfig, type AdaptiveThinkingLevel } from './config.ts';
import { validateRulesGraph } from './ruleValidator.ts';
import { recordTokenUsage } from './tokenTracker.ts';
import type { OperationTelemetry, WaterfallRulesGraph } from '../src/types/streamsplit.ts';

function getClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured in environment secrets.');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function resolveThinkingLevel(level: AdaptiveThinkingLevel): ThinkingLevel {
  // Phase 4 policy: strictly LOW or MEDIUM; never HIGH or XHIGH
  return level === 'MEDIUM' ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW;
}

function normalizeContractText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const COMPILER_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    contract_id: {
      type: Type.STRING,
      description: 'Contract identifier extracted from the document or generated like SS-001.',
    },
    contract_title: {
      type: Type.STRING,
      description: 'Concise title of the revenue-sharing agreement.',
    },
    contract_type: {
      type: Type.STRING,
      description: 'One of: creator_studio, saas_partnership, affiliate, other.',
    },
    currency: {
      type: Type.STRING,
      description: '3-letter ISO currency code such as USD, EUR, GBP.',
    },
    effective_date: {
      type: Type.STRING,
      nullable: true,
      description: 'Effective date stated in the agreement, or null if not stated.',
    },
    termination_conditions: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Concise list of termination, wind-down, or survival clauses affecting payouts.',
    },
    revenue_definition: {
      type: Type.OBJECT,
      properties: {
        gross_definition: { type: Type.STRING },
        net_definition: { type: Type.STRING },
        exclusions: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: 'Explicit revenue exclusions such as sales tax, VAT, shipping, or fraud.',
        },
        refunds_chargebacks_policy: {
          type: Type.STRING,
          description: 'How refunds, chargebacks, or returns adjust distributable revenue.',
        },
        source_clause: { type: Type.STRING },
      },
      required: [
        'gross_definition',
        'net_definition',
        'exclusions',
        'refunds_chargebacks_policy',
        'source_clause',
      ],
    },
    threshold_basis: {
      type: Type.STRING,
      description:
        'Must be "gross", "net", or "requires_confirmation" if the contract does not unambiguously specify whether tier thresholds apply to gross or net revenue.',
    },
    deduction_order_status: {
      type: Type.STRING,
      description:
        'Must be "explicit" if fee and recoupment deduction priority is unambiguous, or "requires_confirmation" if conflicting or unspecified.',
    },
    platform_fees: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          name: { type: Type.STRING },
          rate: { type: Type.STRING, nullable: true },
          fixed_amount: { type: Type.STRING, nullable: true },
          deduction_priority: { type: Type.INTEGER },
          deduction_basis: { type: Type.STRING },
          source_clause: { type: Type.STRING },
        },
        required: ['name', 'deduction_priority', 'deduction_basis', 'source_clause'],
      },
    },
    minimum_guarantees: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          recipient: { type: Type.STRING },
          amount: { type: Type.STRING },
          period: { type: Type.STRING },
          source_clause: { type: Type.STRING },
        },
        required: ['recipient', 'amount', 'period', 'source_clause'],
      },
    },
    amendments_and_overrides: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          amendment_clause: { type: Type.STRING },
          overrides_clause: { type: Type.STRING },
          effect_summary: { type: Type.STRING },
          resolution_status: {
            type: Type.STRING,
            description: '"applied" if an explicit later amendment supersedes cleanly, or "conflicting" if contradictory.',
          },
        },
        required: ['amendment_clause', 'overrides_clause', 'effect_summary', 'resolution_status'],
      },
    },
    clause_relationships: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          source_clause: { type: Type.STRING },
          target_clause: { type: Type.STRING },
          relationship_type: {
            type: Type.STRING,
            description:
              'One of: defines_term_for, modifies_threshold_for, overrides_clause, conflicts_with, conditions_payout_of.',
          },
          explanation: { type: Type.STRING },
        },
        required: ['id', 'source_clause', 'target_clause', 'relationship_type', 'explanation'],
      },
    },
    rules: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          rule_id: {
            type: Type.STRING,
            description: 'Unique rule identifier such as RULE-01, RULE-02.',
          },
          step: { type: Type.INTEGER },
          type: {
            type: Type.STRING,
            description: 'One of: platform_fee, deduction, recoupment, tiered_split, flat_split.',
          },
          label: { type: Type.STRING },
          recipient: {
            type: Type.STRING,
            description:
              'Canonical single-party identifier: for platform_fee/deduction use e.g. "Payment_Gateway" or "Platform_Fee"; for recoupment use e.g. "Studio_A"; for tiered_split/flat_split use ONLY the partner/studio party identifier e.g. "Studio_A" (never "Creator / Studio_A").',
          },
          deduction_priority: {
            type: Type.INTEGER,
            description: 'Sequential deduction/execution priority rank starting at 1.',
          },
          threshold_basis: {
            type: Type.STRING,
            description: 'One of: gross, net, not_applicable, requires_confirmation.',
          },
          rate: {
            type: Type.STRING,
            nullable: true,
            description: 'Decimal string rate (e.g. "0.03" for 3%). Null if not applicable.',
          },
          fixed_amount: {
            type: Type.STRING,
            nullable: true,
            description: 'Decimal string fixed amount (e.g. "50.00"). Null if not applicable.',
          },
          deduction_basis: {
            type: Type.STRING,
            nullable: true,
            description: 'For fee/deduction steps: "gross", "remaining_pool", or "net".',
          },
          cap: {
            type: Type.STRING,
            nullable: true,
            description: 'For recoupment steps: exact decimal cap string e.g. "1500.00".',
          },
          lower_bound: {
            type: Type.STRING,
            nullable: true,
            description: 'For tiered_split: decimal string lower bound e.g. "1500.00".',
          },
          upper_bound: {
            type: Type.STRING,
            nullable: true,
            description: 'For tiered_split: decimal string upper bound or null if unbounded.',
          },
          creator_share: {
            type: Type.STRING,
            nullable: true,
            description: 'Decimal share string e.g. "0.70" for 70%. Null if missing in contract.',
          },
          studio_share: {
            type: Type.STRING,
            nullable: true,
            description: 'Decimal share string e.g. "0.30" for 30%. Null if missing in contract.',
          },
          deduction_condition: { type: Type.STRING, nullable: true },
          payment_condition: { type: Type.STRING, nullable: true },
          source_clause: {
            type: Type.STRING,
            description: 'Exact original clause reference e.g. "Section 2.1".',
          },
          clause_excerpt: {
            type: Type.STRING,
            description: 'Short verbatim quote from the source clause.',
          },
          confidence: {
            type: Type.STRING,
            description: 'Extraction confidence: "high", "medium", or "low".',
          },
          requires_human_review: {
            type: Type.BOOLEAN,
            description: 'True if this rule has any uncertainty, conflict, or missing parameter.',
          },
          explanation: {
            type: Type.OBJECT,
            properties: {
              meaning: {
                type: Type.STRING,
                description: 'Plain-English summary of what this clause means.',
              },
              waterfall_impact: {
                type: Type.STRING,
                description: 'How this rule affects downstream waterfall cash flows.',
              },
              supporting_clause: {
                type: Type.STRING,
                description: 'Exact clause citation supporting this rule.',
              },
              uncertainty: {
                type: Type.STRING,
                nullable: true,
                description: 'Any ambiguity or uncertainty affecting this rule, or null if unambiguous.',
              },
            },
            required: ['meaning', 'waterfall_impact', 'supporting_clause', 'uncertainty'],
          },
        },
        required: [
          'rule_id',
          'step',
          'type',
          'label',
          'recipient',
          'deduction_priority',
          'threshold_basis',
          'source_clause',
          'clause_excerpt',
          'confidence',
          'requires_human_review',
          'explanation',
        ],
      },
    },
    payment_conditions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          condition: { type: Type.STRING },
          minimum_payout: { type: Type.STRING, nullable: true },
          schedule: { type: Type.STRING, nullable: true },
          source_clause: { type: Type.STRING },
        },
        required: ['condition', 'source_clause'],
      },
    },
    conflicting_clauses: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          clause_a: { type: Type.STRING },
          clause_b: { type: Type.STRING },
          conflict_summary: { type: Type.STRING },
          severity: { type: Type.STRING, description: '"high" or "medium"' },
        },
        required: ['clause_a', 'clause_b', 'conflict_summary', 'severity'],
      },
    },
    ambiguities: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          id: { type: Type.STRING },
          field: {
            type: Type.STRING,
            description:
              'One of: threshold_basis, deduction_order, recoupment_priority, tier_bounds, revenue_definition, missing_percentage, recipient_identity, conflicting_amendment, payment_conditions, recoupment_cap, fee_definition, other',
          },
          severity: { type: Type.STRING, description: '"blocking" or "warning"' },
          title: { type: Type.STRING },
          description: { type: Type.STRING },
          source_clauses: { type: Type.ARRAY, items: { type: Type.STRING } },
          recommended_resolution: { type: Type.STRING },
          options: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                value: { type: Type.STRING },
                label: { type: Type.STRING },
                impact_summary: { type: Type.STRING },
              },
              required: ['value', 'label', 'impact_summary'],
            },
          },
        },
        required: [
          'id',
          'field',
          'severity',
          'title',
          'description',
          'source_clauses',
          'recommended_resolution',
          'options',
        ],
      },
    },
    validation_warnings: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          code: { type: Type.STRING },
          severity: { type: Type.STRING, description: '"error", "warning", or "info"' },
          message: { type: Type.STRING },
          source_clause: { type: Type.STRING, nullable: true },
        },
        required: ['code', 'severity', 'message'],
      },
    },
    needs_human_review: { type: Type.BOOLEAN },
    summary_explanation: {
      type: Type.STRING,
      description:
        'Concise, plain-English 2-4 sentence summary of the extracted waterfall pipeline, clause relationships, and any required confirmations.',
    },
  },
  required: [
    'contract_id',
    'contract_title',
    'contract_type',
    'currency',
    'effective_date',
    'termination_conditions',
    'revenue_definition',
    'threshold_basis',
    'deduction_order_status',
    'platform_fees',
    'minimum_guarantees',
    'amendments_and_overrides',
    'clause_relationships',
    'rules',
    'payment_conditions',
    'conflicting_clauses',
    'ambiguities',
    'validation_warnings',
    'needs_human_review',
    'summary_explanation',
  ],
};

const COMPILER_SYSTEM_INSTRUCTION = `You are the StreamSplit AI Contract Compiler. Parse revenue-sharing contracts into a strict, auditable Waterfall Rules Graph JSON object.

INVARIANTS:
1. NEVER invent or guess missing rates, fees, caps, percentages, or thresholds. Leave missing numbers null and emit a blocking ambiguity.
2. Cite exact original source_clause references (e.g., "Section 2.1", "Amendment 1.1") and concise verbatim clause_excerpt strings for every rule.
3. CLAUSE RELATIONSHIPS & CONFLICTS:
   - Map cross-clause links in clause_relationships.
   - If an explicit Amendment unambiguously supersedes an earlier clause, apply the superseding rule, record resolution_status "applied" in amendments_and_overrides, and cite the Amendment.
   - If clauses or amendments contradict without unambiguous supersession, NEVER guess: populate conflicting_clauses, set deduction_order_status to "requires_confirmation" (or emit a blocking ambiguity), and set needs_human_review to true.
4. THRESHOLD BASIS:
   - Use "gross" or "net" ONLY when explicitly stated; if omitted or ambiguous (e.g. "cumulative revenue"), set threshold_basis to "requires_confirmation", needs_human_review to true, and emit a blocking "threshold_basis" ambiguity with "gross" and "net" options.
5. Extract effective_date, termination_conditions, revenue exclusions, refunds/chargebacks policy, minimum_guarantees, and payment_conditions.
6. Format rates/shares as decimal strings ("0.70", "0.03") and amounts as 2-decimal strings ("1500.00"). For split rules, recipient must be the single partner party (e.g. "Studio_A"). Keep explanations concise.`;

export async function compileContractWithNeon(params: {
  contractText?: string;
  pdfBase64?: string;
  fileName?: string;
}): Promise<{ rulesGraph: WaterfallRulesGraph; modelId: string; telemetry: OperationTelemetry }> {
  const modelConfig = loadModelConfig();
  const ai = getClient();

  const cleanedText = params.contractText ? normalizeContractText(params.contractText) : '';
  const classification = classifyCompilerComplexity({
    contractText: cleanedText,
    hasPdfAttachment: Boolean(params.pdfBase64),
    defaultLevel: modelConfig.compiler.defaultThinkingLevel,
  });

  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

  if (params.pdfBase64) {
    parts.push({
      inlineData: {
        mimeType: 'application/pdf',
        data: params.pdfBase64,
      },
    });
  }

  const promptText = cleanedText
    ? `Compile contract (${params.fileName || 'Direct Input'}) into a validated Waterfall Rules Graph:\n\n${cleanedText}`
    : `Compile attached PDF contract (${params.fileName || 'Uploaded PDF'}) into a validated Waterfall Rules Graph.`;

  parts.push({ text: promptText });

  const started = Date.now();
  const response = await ai.models.generateContent({
    model: modelConfig.compiler.modelId,
    contents: { parts },
    config: {
      systemInstruction: COMPILER_SYSTEM_INSTRUCTION,
      responseMimeType: 'application/json',
      responseSchema: COMPILER_RESPONSE_SCHEMA,
      thinkingConfig: {
        thinkingLevel: resolveThinkingLevel(classification.thinkingLevel),
      },
    },
  });
  const elapsedMs = Date.now() - started;

  const rawText = (response.text ?? '').trim();
  if (!rawText) {
    throw new Error('Gemini 4 Neon returned an empty compilation response.');
  }

  const parsed = JSON.parse(rawText) as WaterfallRulesGraph;
  parsed.compiler_model = modelConfig.compiler.modelId;
  parsed.compiled_at = new Date().toISOString();

  const usageRec = recordTokenUsage({
    operation: 'contract_compile',
    role: 'compiler',
    modelId: modelConfig.compiler.modelId,
    thinkingLevel: classification.thinkingLevel,
    complexityTier: classification.complexityTier,
    complexityReasons: classification.reasons,
    contractId: parsed.contract_id,
    usageMetadata: response.usageMetadata,
    elapsedMs,
  });

  const telemetry: OperationTelemetry = {
    model_id: modelConfig.compiler.modelId,
    thinking_level: classification.thinkingLevel,
    complexity_tier: classification.complexityTier,
    complexity_reasons: classification.reasons,
    input_tokens: usageRec.input_tokens,
    output_tokens: usageRec.output_tokens,
    thinking_tokens: usageRec.thinking_tokens,
    total_tokens: usageRec.total_tokens,
    estimated_cost_usd: usageRec.estimated_cost_usd,
    elapsed_ms: elapsedMs,
  };

  const validated = validateRulesGraph(parsed);
  validated.compilation_telemetry = telemetry;
  return { rulesGraph: validated, modelId: modelConfig.compiler.modelId, telemetry };
}
