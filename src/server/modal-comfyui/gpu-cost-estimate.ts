// Modal public GPU task rates in USD per GPU-second, recorded 2026-12-05.
// https://modal.com/pricing
export const modalGpuRateVersion = "modal-public-gpu-2026-12-05";
const rates = new Map([
  ["B300", 0.002497],
  ["B200", 0.002081],
  ["H200", 0.001386],
  ["H200SXM", 0.001386],
  ["H100", 0.001192],
  ["H100SXM5", 0.001192],
  ["RTXPRO6000", 0.000942],
  ["A10080GB", 0.000747],
  ["A10040GB", 0.000608],
  ["L40S", 0.000553],
  ["A10", 0.000275],
  ["L4", 0.000206],
  ["T4", 0.000150],
]);

export function estimateModalGpuCost(raw: unknown) {
  const usage = raw && typeof raw === "object" && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {};
  const gpuCount = typeof usage.gpu_count === "number" && Number.isSafeInteger(usage.gpu_count) && usage.gpu_count >= 0
    ? usage.gpu_count : null;
  const gpuExecutionSeconds = typeof usage.gpu_execution_seconds === "number" && Number.isFinite(usage.gpu_execution_seconds)
    && usage.gpu_execution_seconds >= 0 ? usage.gpu_execution_seconds : null;
  const gpuType = typeof usage.gpu_type === "string" && /^[A-Za-z0-9_ ,.-]{1,48}$/.test(usage.gpu_type)
    ? usage.gpu_type.trim().toUpperCase().replace(/^NVIDIA +/, "").replace(/[^A-Z0-9]/g, "") || null
    : null;
  const usageFields = { gpuType, gpuCount, gpuExecutionSeconds };
  if (gpuCount === 0) return { ...usageFields, gpuCostUsd: 0, gpuRateUsdPerSecond: null, gpuCostStatus: "no_gpu" };

  const gpuRateUsdPerSecond = gpuType === null ? null : rates.get(gpuType) ?? null;
  const estimate = gpuCount !== null && gpuExecutionSeconds !== null && gpuRateUsdPerSecond !== null
    ? gpuCount * (gpuExecutionSeconds * gpuRateUsdPerSecond) : null;
  const gpuCostUsd = estimate !== null && Number.isFinite(estimate) ? estimate : null;
  return {
    ...usageFields, gpuRateUsdPerSecond, gpuCostUsd,
    gpuCostStatus: gpuCostUsd !== null ? "estimated"
      : gpuCount !== null && gpuExecutionSeconds !== null && gpuType !== null && gpuRateUsdPerSecond === null
        ? "rate_unknown" : "usage_unknown",
  };
}
