type DecisionQuestion =
  | { type: "noul"; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: "choice"; instructions?: string; criteria: Record<string, string | null> }
  | { type: "score"; instructions?: string; criteria: string[] };

export interface DecisionRequest {
  model?: string;
  state: string | Record<string, unknown> | string[];
  questions: Record<string, DecisionQuestion>;
}

const text = { type: "string", minLength: 1 };
const probability = { type: "number", minimum: 0, maximum: 1 };

function variant(type: string, properties: Record<string, unknown>, required: string[]) {
  return {
    type: "object", additionalProperties: false, required: ["type", ...required],
    properties: { type: { type: "string", const: type }, ...properties },
  };
}

export const decisionBody = {
  type: "object", additionalProperties: false, required: ["state", "questions"],
  properties: {
    model: { ...text, maxLength: 264 },
    state: { anyOf: [text, { type: "object", additionalProperties: true }, { type: "array", minItems: 1, items: text }] },
    questions: {
      type: "object", minProperties: 1,
      additionalProperties: {
        oneOf: [
          variant("noul", { instructions: text, criteria: {
            type: "object", additionalProperties: false, properties: { true: text, false: text },
          } }, ["instructions"]),
          variant("choice", { instructions: text, criteria: {
            type: "object", minProperties: 1, maxProperties: 255, additionalProperties: { type: ["string", "null"] },
          } }, ["criteria"]),
          variant("score", { instructions: text, criteria: { type: "array", minItems: 1, maxItems: 10, items: text } }, ["criteria"]),
        ],
      },
    },
  },
};

const probabilities = { type: "object", additionalProperties: probability };
export const decisionResponse = {
  type: "object", required: ["model", "answers", "usage"],
  properties: {
    model: text,
    answers: {
      type: "object",
      additionalProperties: {
        oneOf: [
          variant("noul", { noul: probability, confidence: probability }, ["noul"]),
          variant("choice", { choice: text, confidence: probability, probabilities }, ["choice"]),
          variant("score", { score: { type: "number" }, confidence: probability, probabilities,
            legend: { type: "object", additionalProperties: text } }, ["score"]),
          variant("refusal", {}, []),
        ],
      },
    },
    usage: {
      type: "object", required: ["input_tokens", "output_tokens", "cached_input_tokens"],
      properties: {
        input_tokens: { type: "integer", minimum: 0 },
        output_tokens: { type: "integer", minimum: 0 },
        cached_input_tokens: { type: ["integer", "null"], minimum: 0 },
      },
    },
  },
};
