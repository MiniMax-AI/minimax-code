/**
 * Remote control forwards requests to this Runtime through its generic channel and marks every one
 * with this header; `@mavis/remote-control-bridge`'s command router writes it. The Runtime reads it
 * only here: controllers see it as `RequestContext.fromRemoteControl`, and the routes and services
 * outside them call this function.
 */
const RC_REQUEST_SOURCE_HEADER = 'X-MCode-Request-Source';
const RC_REQUEST_SOURCE_VALUE = 'remote-control';

/** Whether a request came in over remote control rather than from this machine. */
export function isRemoteControlRequest(headers: Headers | undefined): boolean {
  return headers?.get(RC_REQUEST_SOURCE_HEADER) === RC_REQUEST_SOURCE_VALUE;
}
