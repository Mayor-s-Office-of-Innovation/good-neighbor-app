// The pinned Git install omits its generated declarations. Describe the
// fixture API consumed by a11y.e2e.spec.js until the dependency ships them.
declare module "ramp-check/test" {
  import type {
    PlaywrightTestArgs,
    PlaywrightTestOptions,
    PlaywrightWorkerArgs,
    PlaywrightWorkerOptions,
    TestType,
  } from "@playwright/test";

  export interface RampCheckConfig {
    policy?: "wcag22-aa";
    allowlist?: string;
  }

  export interface A11y {
    check(label: string, overrides?: RampCheckConfig): Promise<unknown>;
  }

  interface A11yFixtures {
    a11yConfig: RampCheckConfig;
    a11y: A11y;
  }

  interface MatrixAxes {
    colorScheme?: PlaywrightTestOptions["colorScheme"][];
    reducedMotion?: PlaywrightTestOptions["reducedMotion"][];
  }

  interface MatrixCell {
    name: string;
    colorScheme?: PlaywrightTestOptions["colorScheme"];
    reducedMotion?: PlaywrightTestOptions["reducedMotion"];
  }

  export const test: TestType<
    PlaywrightTestArgs & PlaywrightTestOptions & A11yFixtures,
    PlaywrightWorkerArgs & PlaywrightWorkerOptions
  >;

  export function matrix(
    axes: MatrixAxes,
    body: (cell: MatrixCell) => void,
    options?: { test?: typeof test },
  ): void;

  export function a11yMatrix(
    axes: MatrixAxes,
    body: (cell: MatrixCell) => void,
  ): void;
}
