import { ToolSchemas } from './utils';
import { type GeminiUsageMetadata } from '../usageMetadata';
interface GeminiTool {
    functionDeclarations?: GeminiFunctionDeclaration[];
}
interface GeminiFunctionDeclaration {
    name: string;
    description?: string;
    parameters?: GeminiParameters;
    parametersJsonSchema?: Record<string, unknown>;
}
interface GeminiParameters {
    type: string;
    properties?: Record<string, unknown>;
}
interface OpenAITool {
    type: 'function';
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
}
interface GeminiContent {
    role?: string;
    parts?: GeminiPart[];
}
interface GeminiPart {
    text?: string;
    thought?: boolean;
    functionCall?: GeminiFunctionCall;
    functionResponse?: GeminiFunctionResponse;
    fileData?: {
        mimeType?: string;
        fileUri: string;
    };
    inlineData?: {
        mimeType: string;
        data: string;
    };
}
interface GeminiFunctionCall {
    name: string;
    args: Record<string, unknown>;
    id?: string;
}
interface GeminiFunctionResponse {
    name: string;
    response: unknown;
    id?: string;
    /** Media produced by the tool; the language server nests images here. */
    parts?: GeminiPart[];
}
interface GeminiRequestBody {
    stream?: boolean;
    systemInstruction?: {
        parts: GeminiPart[];
    };
    contents?: GeminiContent[];
    tools?: GeminiTool[];
    toolConfig?: {
        functionCallingConfig?: {
            mode?: string;
            allowedFunctionNames?: string[];
        };
    };
    generationConfig?: {
        temperature?: number;
        maxOutputTokens?: number;
        topP?: number;
        seed?: number;
        presencePenalty?: number;
        frequencyPenalty?: number;
        stopSequences?: string[];
        responseMimeType?: string;
        responseSchema?: Record<string, unknown>;
        responseJsonSchema?: Record<string, unknown>;
    };
}
type OpenAIContentPart = {
    type: 'text';
    text: string;
} | {
    type: 'image_url';
    image_url: {
        url: string;
    };
};
interface OpenAIMessage {
    role: string;
    content: string | OpenAIContentPart[] | null;
    tool_calls?: OpenAIToolCall[];
    tool_call_id?: string;
    reasoning_content?: string;
}
interface OpenAIToolCall {
    id: string;
    type: 'function';
    function: {
        name: string;
        arguments: string;
    };
}
type OpenAIToolChoice = 'auto' | 'none' | 'required' | {
    type: 'function';
    function: {
        name: string;
    };
};
type OpenAIResponseFormat = {
    type: 'json_object';
} | {
    type: 'json_schema';
    json_schema: {
        name: string;
        schema: Record<string, unknown>;
    };
};
interface OpenAIRequestBody {
    model: string;
    messages: OpenAIMessage[];
    temperature?: number;
    top_p?: number;
    seed?: number;
    presence_penalty?: number;
    frequency_penalty?: number;
    stop?: string[];
    max_tokens?: number;
    max_completion_tokens?: number;
    tools?: OpenAITool[];
    tool_choice?: OpenAIToolChoice;
    response_format?: OpenAIResponseFormat;
    stream?: boolean;
    stream_options?: {
        include_usage: boolean;
    };
}
interface OpenAIUsage {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cached_tokens?: number;
    reasoning_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: {
        cached_tokens?: number;
    };
    completion_tokens_details?: {
        reasoning_tokens?: number;
    };
}
interface OpenAIResponse {
    id?: string;
    model?: string;
    choices?: OpenAIChoice[];
    usage?: OpenAIUsage;
}
interface OpenAIChoice {
    message?: {
        content?: string | null;
        reasoning_content?: string;
        reasoning?: string;
        tool_calls?: OpenAIToolCall[];
    };
    finish_reason?: string | null;
    delta?: {
        content?: string;
        reasoning_content?: string;
        reasoning?: string;
        tool_calls?: OpenAIToolCallDelta[];
        function_call?: {
            name?: string;
            arguments?: string;
        };
    };
}
interface OpenAIToolCallDelta {
    index?: number;
    id?: string;
    function?: {
        name?: string;
        arguments?: string;
    };
}
interface GeminiGenerateContentResponse {
    candidates: GeminiCandidate[];
    usageMetadata?: GeminiUsageMetadata;
    modelVersion?: string;
}
interface GeminiCandidate {
    content: {
        parts: GeminiPart[];
        role: string;
    };
    finishReason?: string;
    index: number;
    usageMetadata?: GeminiUsageMetadata;
    modelVersion?: string;
}
declare function mapGeminiToolsToOpenAI(geminiTools: GeminiTool[]): OpenAITool[];
export declare function mapGeminiToOpenAI(geminiBody: GeminiRequestBody, modelName: string, stateKey?: string): OpenAIRequestBody;
export declare function mapOpenAIToGemini(openAiRes: OpenAIResponse, modelName: string, toolSchemas?: ToolSchemas): GeminiGenerateContentResponse;
export declare function mapOpenAIChunkToGemini(chunk: OpenAIResponse, modelName: string, streamKey?: string, toolSchemas?: ToolSchemas): GeminiCandidate | null;
export { mapGeminiToolsToOpenAI };
//# sourceMappingURL=openai.d.ts.map