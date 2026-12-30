/**
 * 平台业务拒绝的客户端错误码。后端直接把这些码写进响应的 `errorCode`，界面和文案按码处理。
 * 这些不是模型错误，不放进 `LLM_ERROR_CODES`。
 */

/** 用户被后台限制发消息（只禁发消息，非整号封禁）。不可重试。 */
export const USER_SEND_RESTRICTED_ERROR_CODE = 40320;

/**
 * 账号被封控：服务端在一段时间内拒绝该账号使用平台提供的能力，本机能力不受影响。不可重试。
 * 被拒的响应包体里同时带 account_hold: { code: 'account_on_hold', start_at, end_at }。
 */
export const ACCOUNT_ON_HOLD_ERROR_CODE = 40321;
