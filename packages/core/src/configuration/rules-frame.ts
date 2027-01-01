import type { FlagsConfiguration } from './configuration'
import type { FlagsConfiguration as ProtobufFlagsConfiguration } from './generated/ufc_pb'
import { markPartialRulesResponse, type PartialRulesState } from './partial-rules-response'
import { prepareRulesResponse } from './prepared-rules-response'

/** Wraps a frame of a progressive `/client` response. A `partial` frame answers missing flags as not yet loaded. */
export function configurationFromRulesFrame(
  frame: ProtobufFlagsConfiguration,
  partial?: PartialRulesState
): FlagsConfiguration {
  const response = prepareRulesResponse(frame)
  if (partial) markPartialRulesResponse(response, partial)
  return { rules: { response } }
}
