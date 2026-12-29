import type OpenAI from "openai";
import type { MediaInput, MediaUsage } from "../media/store.js";
import type { TokenUsage } from "../money.js";
import type { ChatParameters, ResponsesParameters } from "./openai-schemas.js";
import type { Route } from "../store.js";
import type { DecisionRequest } from "./decision-schemas.js";

// Text adapters speak the gateway's public wire formats, not the upstream format.
// Billing metadata is normalized independently of the public response.
export interface TextEvent<Data> {
  data: Data;
  usage: TokenUsage | null;
  reportedModel?: string;
  confirmedMicrousd?: bigint | null;
}

export interface TextProtocol<Input, Output, Event> {
  complete(input: Input, signal: AbortSignal): Promise<TextEvent<Output> & { upstreamId?: string | null }>;
  stream(input: Input, signal: AbortSignal): Promise<{
    events: AsyncIterable<TextEvent<Event>>;
    upstreamId?: string | null;
  }>;
}

export type ChatProtocol = TextProtocol<ChatParameters, OpenAI.ChatCompletion, OpenAI.ChatCompletionChunk>;
export type ResponsesProtocol = TextProtocol<ResponsesParameters, OpenAI.Responses.Response, OpenAI.Responses.ResponseStreamEvent>;

export interface TextFailure {
  status: number;
  code: string;
  message: string;
  upstreamId?: string | null;
}

export type TextFailureMapper = (error: unknown, signal: AbortSignal) => TextFailure;

export interface TextRequestContext {
  session?: string;
}

export interface DecisionBinding {
  connect: (credential: string, route: Route) => {
    complete: (input: DecisionRequest, signal: AbortSignal) => Promise<TextEvent<object | null> & { upstreamId?: string | null }>;
  };
  failure: TextFailureMapper;
}

export interface TextBinding<Protocol, Input> {
  connect: (credential: string, route: Route, signal: AbortSignal, context: TextRequestContext) => Protocol | Promise<Protocol>;
  streaming: boolean;
  tools: boolean;
  supports?: (input: Input) => boolean;
  projectError?: (projectId: string) => TextFailure | undefined;
  outputLimit?: "provider-managed";
  contextError?: (context: TextRequestContext) => TextFailure | undefined;
  reservationOutput?: (route: Route, requestedOutput: number) => number;
}

export interface GeneratedMedia {
  asset?: { contentType: string; data: Buffer };
  error?: string;
  usage?: MediaUsage;
  units?: number;
  upstreamId?: string | null;
  reportedModel?: string | null;
}

export type MediaGenerator<Capability extends MediaInput["capability"]> = (
  input: Extract<MediaInput, { capability: Capability }>, model: string, key: string, request: typeof fetch, signal: AbortSignal,
) => Promise<GeneratedMedia>;

export interface ProviderAdapter {
  text?: {
    chat?: TextBinding<ChatProtocol, ChatParameters>;
    responses?: TextBinding<ResponsesProtocol, ResponsesParameters>;
    failure: TextFailureMapper;
  };
  image?: MediaGenerator<"image">;
  subscriptionImage?: {
    allowed(project: string): boolean;
    connect(project: string, connection: string, model: string, signal: AbortSignal): Promise<
      (input: Extract<MediaInput, { capability: "image" }>, request: typeof fetch, signal: AbortSignal) => Promise<GeneratedMedia>>;
  };
  speech?: MediaGenerator<"speech">;
  decision?: DecisionBinding;
}

export type ProviderRegistry = ReadonlyMap<string, ProviderAdapter>;
