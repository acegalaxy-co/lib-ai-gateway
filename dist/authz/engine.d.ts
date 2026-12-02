interface CheckResult {
    allow: boolean;
    reason?: string;
    provider?: string;
    model?: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    timeoutMs?: number;
    allowedTools?: string;
    lane?: string;
    effort?: string;
    maxOutputTokens?: number;
    dailyTokenQuota?: number;
}
interface ResolvedModelKey {
    provider: string;
    model: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    active: boolean;
}
declare function _isCostMetered(provider: string): boolean;
declare function _modelsSource(): "cache" | "config" | "empty";
declare function resolveModelKey(modelKey: string): ResolvedModelKey | null;
declare function check(skill: string, tier: string): Promise<CheckResult>;
declare function _reset(): void;
declare const _default: {
    check: typeof check;
    _reset: typeof _reset;
    _modelsSource: typeof _modelsSource;
    resolveModelKey: typeof resolveModelKey;
    _isCostMetered: typeof _isCostMetered;
};
export = _default;
//# sourceMappingURL=engine.d.ts.map