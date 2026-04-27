export const PI_DAP_PROXY_TYPE = "pi-dap-proxy";
export const PI_DAP_PROXY_NORMALIZED_CONFIG_KEY = "__piProxy";

export function isPiOwnedDebugType(debugType: string): boolean {
    return debugType === PI_DAP_PROXY_TYPE;
}
