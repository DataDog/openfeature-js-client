import type { FlagsConfiguration as ProtobufFlagsConfiguration } from './generated/ufc_pb'

/**
 * `pending`: the response is the initial frame of a progressive stream, so a missing flag may still arrive.
 * `cut`: the stream ended before its full configuration, so a missing flag will not arrive.
 */
export type PartialRulesState = 'pending' | 'cut'

/** The marker lives in memory on this response object. A copy of the configuration (stringified or precomputed) does not carry it. */
const partialResponses = new WeakMap<ProtobufFlagsConfiguration, PartialRulesState>()

/** Marks a response that holds only the initial flags of a progressive stream. */
export function markPartialRulesResponse(response: ProtobufFlagsConfiguration, state: PartialRulesState): void {
  partialResponses.set(response, state)
}

export function getPartialRulesState(response: ProtobufFlagsConfiguration): PartialRulesState | undefined {
  return partialResponses.get(response)
}
