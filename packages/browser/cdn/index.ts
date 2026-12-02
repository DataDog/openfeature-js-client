// The CDN entry: src/index.ts registers the DD_FLAGGING global, and the CDN bundle also keeps response signing
// available, as before the opt-in entry point. The verifier stays a lazy chunk. One entry module, so that webpack can
// concatenate both into one scope. The bundle has no library exports, so only these two calls matter.
import { registerGlobal } from '../src/register-global'
import { enableResponseSigning } from '../src/signing'

enableResponseSigning()
registerGlobal()
