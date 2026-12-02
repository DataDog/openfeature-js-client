import type { EvaluationContext, FlagValue, FlagValueType, ResolutionDetails } from '@openfeature/core'

export interface ScaleResult {
  value: FlagValue
  reason?: string
  serialId?: number | null
  doLog?: boolean
  features?: Record<string, Record<string, unknown>>
}

export interface ScaleCase {
  flag: string
  variationType: string
  defaultValue: FlagValue
  targetingKey: string
  attributes: Record<string, unknown>
  result: ScaleResult
  type: FlagValueType
  context: EvaluationContext
}

export const SCALE_CASE_FILES: readonly string[]
export const SCALE_SUITE_DIRECTORY: string
export function readScaleCases(suiteDirectory: string, caseFile: string): ScaleCase[]
export function scaleResultOf(testCase: ScaleCase, resolution: ResolutionDetails<FlagValue>): ScaleResult
export function checkScaleResult(caseFile: string, testCase: ScaleCase, resolution: ResolutionDetails<FlagValue>): void
