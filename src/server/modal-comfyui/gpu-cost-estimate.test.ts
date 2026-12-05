// @vitest-environment node
import { estimateModalGpuCost } from "./gpu-cost-estimate";

it("applies the public per-GPU-second rate with sub-cent precision", () => {
  const cost = estimateModalGpuCost({ gpu_type: "NVIDIA L40S", gpu_count: 2, gpu_execution_seconds: 3.42 });
  expect(cost).toMatchObject({ gpuType: "L40S", gpuCount: 2, gpuExecutionSeconds: 3.42,
    gpuRateUsdPerSecond: 0.000553, gpuCostStatus: "estimated" });
  expect(cost.gpuCostUsd).toBeCloseTo(0.00378252, 12);
});

it("distinguishes an explicit zero count from missing, invalid and unpriced usage", () => {
  expect(estimateModalGpuCost({ gpu_count: 0, gpu_type: null, gpu_execution_seconds: null }))
    .toMatchObject({ gpuCostUsd: 0, gpuCostStatus: "no_gpu" });
  expect(estimateModalGpuCost({ gpu_count: 1, gpu_type: "NEW_GPU", gpu_execution_seconds: 10 }))
    .toMatchObject({ gpuCostUsd: null, gpuCostStatus: "rate_unknown" });
  for (const usage of [undefined, null, { gpu_count: "0" }, { gpu_count: -1 },
    { gpu_count: 1, gpu_type: "L40S", gpu_execution_seconds: -1 },
    { gpu_count: 1, gpu_type: "L40S", gpu_execution_seconds: null }]) {
    expect(estimateModalGpuCost(usage)).toMatchObject({ gpuCostUsd: null, gpuCostStatus: "usage_unknown" });
  }
});
