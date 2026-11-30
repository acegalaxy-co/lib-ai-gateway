declare const IAIAdapter: any;
interface AdapterCompleteRequest {
    prompt: string;
    model: string;
    maxOutputTokens: number;
    schema?: Record<string, unknown> | null;
    skill?: string;
    systemPromptCacheable?: boolean;
    systemPrompt?: string;
    timeoutMs?: number;
    allowedTools?: string;
    mcpConfigPath?: string;
    baseUrl?: string;
    childEnv?: Record<string, string>;
}
interface AdapterCompleteResponse {
    text: string | null;
    schemaJson: unknown | null;
    tokensIn: number;
    tokensOut: number;
}
declare function _toCliModel(model: string): string;
declare function _mergeChildEnv(parentEnv: Record<string, string | undefined>, childEnv: Record<string, string> | undefined | null): Record<string, string>;
declare class AnthropicCLIAdapter extends IAIAdapter {
    private readonly _provider;
    constructor(opts?: {
        provider?: string;
    });
    get provider(): string;
    complete(req: AdapterCompleteRequest): Promise<AdapterCompleteResponse>;
    estimateTokens(prompt: string): number;
}
declare const _default: {
    AnthropicCLIAdapter: typeof AnthropicCLIAdapter;
    _toCliModel: typeof _toCliModel;
    _mergeChildEnv: typeof _mergeChildEnv;
};
export = _default;
//# sourceMappingURL=anthropic-cli.d.ts.map