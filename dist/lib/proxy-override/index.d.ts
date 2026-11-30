interface ProxyOverrideInput {
    provider?: string;
    model: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    skill?: string;
    lane?: string;
}
interface ProxyOverrideResult {
    model: string;
    baseUrl?: string;
    apiKeyEnv?: string;
    route: "direct" | "proxy" | "none";
    family: string | null;
    lane: string | null;
    childEnv?: Record<string, string>;
}
interface LaneConfig {
    prefix: string;
    tokenEnv?: string | null;
}
interface FamilyMatch {
    provider?: string;
    providerPrefix?: string;
    modelPrefix?: string;
    providers?: string[];
}
interface CliAliasConfig {
    env: Record<string, string>;
    models: Record<string, string>;
}
interface FamilyConfig {
    match: FamilyMatch;
    originalHosts: string[];
    baseUrlEnv: string[];
    proxyEnableEnv: string | null;
    switchTokenOnProxyHost: boolean;
    prefix?: string;
    lanes?: Record<string, LaneConfig>;
    laneByProvider?: Record<string, string>;
    defaultLane?: string;
    cliAlias?: CliAliasConfig;
    requireProxyEnable?: boolean;
}
interface ProxyConfig {
    proxy: {
        baseUrlEnv: string;
        tokenEnv: string;
        hostPattern: string;
    };
    families: Record<string, FamilyConfig>;
    localDetect: {
        baseUrlEnv: string;
        forceLocalEnv: string;
    };
}
declare function _resetConfigCache(): void;
declare function _loadProxyConfig(): ProxyConfig;
/**
 * Skill/alias name → env var suffix: uppercase, `.` and `-` → `_`.
 * Single definition shared by `AI_GATEWAY_MODEL_<SKILL>` (index.ts) and
 * `AI_GATEWAY_LANE_<SKILL>` (below) so the two can never drift.
 */
declare function _envNameSuffix(name: string): string;
declare function applyProxyOverride(input: ProxyOverrideInput): ProxyOverrideResult;
declare const _default: {
    applyProxyOverride: typeof applyProxyOverride;
    _resetConfigCache: typeof _resetConfigCache;
    _loadProxyConfig: typeof _loadProxyConfig;
    _envNameSuffix: typeof _envNameSuffix;
};
export = _default;
//# sourceMappingURL=index.d.ts.map