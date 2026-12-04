import OpenAI from "openai";
import { ConnectionUnavailable } from "../byok.js";
import { readUsage } from "../money.js";
import { decisionModels, jevInputRate } from "./catalog.js";
import type { DecisionProviderId } from "./catalog.js";
import type { DecisionRequest } from "./decision-schemas.js";
import type { DecisionBinding } from "./contracts.js";
import { upstreamFailure } from "./openai.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= 1;
}

function readAnswer(raw: unknown, question: DecisionRequest["questions"][string]) {
  const answer = record(raw);
  if (!answer) return;
  if (answer.type === "refusal") return { type: "refusal" };
  if (answer.type !== question.type) return;
  const { confidence, probabilities: rawProbabilities } = answer;
  if (confidence !== undefined && !isProbability(confidence)) return;
  const confidenceField = confidence === undefined ? {} : { confidence };
  if (question.type === "noul") {
    if (isProbability(answer.noul)) return { type: "noul", noul: answer.noul, ...confidenceField };
    return;
  }
  const keys = Object.keys(question.criteria);
  const probabilities = record(rawProbabilities);
  if (rawProbabilities !== undefined &&
      (!probabilities || Object.keys(probabilities).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(probabilities, key) && isProbability(probabilities[key])))) return;
  const probabilityFields = probabilities ? { probabilities } : {};
  if (question.type === "choice") {
    if (typeof answer.choice === "string" && Object.hasOwn(question.criteria, answer.choice)) {
      return { type: "choice", choice: answer.choice, ...confidenceField, ...probabilityFields };
    }
    return;
  }
  if (typeof answer.score === "number" && answer.score >= 0 && answer.score <= keys.length - 1) {
    return { type: "score", score: answer.score, legend: Object.fromEntries(Object.entries(question.criteria)),
      ...confidenceField, ...probabilityFields };
  }
}

function readAnswers(raw: unknown, questions: DecisionRequest["questions"]) {
  const answers = record(raw);
  if (!answers || Object.keys(answers).length !== Object.keys(questions).length) return;
  const entries = [];
  for (const [key, question] of Object.entries(questions)) {
    const answer = Object.hasOwn(answers, key) && readAnswer(answers[key], question);
    if (!answer) return;
    entries.push([key, answer] as const);
  }
  return Object.fromEntries(entries);
}

export function decisionProvider(provider: DecisionProviderId, request: typeof fetch = fetch): DecisionBinding {
  const routed = provider === "openrouter";
  const url = routed ? "https://openrouter.ai/api/alpha/decisions" : "https://api.typesafe.ai/v1/systemone";
  const config = decisionModels[provider];
  return {
    failure: upstreamFailure,
    connect(key, route) {
      if (route.payer !== "company" || route.providerModel !== config.model || route.contextLimit !== config.contextLimit ||
          route.inputRate < jevInputRate || route.outputRate !== 0n || route.cachedInputRate !== null) throw new ConnectionUnavailable();
      const maxPrompt = `${route.inputRate / 1_000_000n}.${(route.inputRate % 1_000_000n).toString().padStart(6, "0")}`;
      return {
        async complete({ state, questions }, signal) {
          const response = await request(url, {
            method: "POST", redirect: "error", signal,
            headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
            body: JSON.stringify({
              model: config.model, state, questions,
              ...(routed ? { provider: {
                only: ["typesafe"], allow_fallbacks: false, data_collection: "deny",
                max_price: { prompt: maxPrompt, completion: "0", request: "0", image: "0", audio: "0" },
              } } : {}),
            }),
          });
          const upstreamId = response.headers.get("x-request-id");
          if (!response.ok) {
            void response.body?.cancel().catch(() => {});
            throw OpenAI.APIError.generate(response.status, undefined, "Decision request failed", response.headers);
          }
          const raw = record(await response.json());
          const rawUsage = record(raw?.usage);
          const usage = readUsage({
            prompt_tokens: rawUsage?.input_tokens, completion_tokens: rawUsage?.output_tokens,
            prompt_tokens_details: rawUsage?.input_tokens_details,
          });
          const amount = rawUsage?.cost;
          const micros = typeof amount === "number" && amount >= 0 ? Math.ceil(amount * 1_000_000) : NaN;
          const isByok = routed && rawUsage?.is_byok === true;
          const confirmedMicrousd = routed && !isByok && Number.isSafeInteger(micros) ? BigInt(micros) : null;
          const reportedModel = typeof raw?.model === "string" && raw.model.length ? raw.model : undefined;
          const answers = readAnswers(raw?.answers, questions);
          return {
            data: reportedModel && answers && usage ? {
              model: reportedModel, answers,
              usage: { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cached_input_tokens: usage.cached_input_tokens },
            } : null,
            usage, upstreamId: typeof raw?.id === "string" ? raw.id : upstreamId, reportedModel,
            ...(routed ? { confirmedMicrousd } : {}),
          };
        },
      };
    },
  };
}
