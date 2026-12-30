import { getRuntimeLocaleLanguage, resolveRuntimeProcessLocale } from '@mavis/shared/runtime-i18n';

function language() {
  return getRuntimeLocaleLanguage(resolveRuntimeProcessLocale()) === 'zh' ? 'zh' : 'en';
}

const failures: Record<string, { zh: string; en: string }> = {
  disabled: {
    zh: '外部助手已停用，仍可查看历史记录。',
    en: 'This assistant is disabled. You can still view its history.',
  },
  already_dispatched: {
    zh: '这条请求已处理，未重复发送。',
    en: 'This request was already processed. It was not sent again.',
  },
  explicit_request_required: {
    zh: '未核实本机用户请求，未发送。请在本机发起或通过本机普通问卷确认。',
    en: 'No verified local request. Start or confirm the request on this local device.',
  },
  external_attachment_refused: {
    zh: '附件包含敏感文件、无法读取或过大，未发送。',
    en: 'An attachment is sensitive, unreadable, or too large. Nothing was sent.',
  },
  session_not_found: {
    zh: '找不到外部助手的原会话，请重新连接或新建任务。',
    en: 'The original assistant conversation was not found. Reconnect or start a new task.',
  },
  driver_mismatch: {
    zh: '助手版本不匹配，请前往「Bunny 设置 → 更多 Agent」更新。',
    en: 'The assistant version is incompatible. Update it in Bunny settings under More Agents.',
  },
  followup_unsupported: {
    zh: '这个助手只支持单次提问。如需继续，请新建任务。',
    en: 'This assistant only supports one request per task. Start a new task to ask another question.',
  },
  unconfirmed: {
    zh: '暂未确认助手是否完成，未重复发送。',
    en: 'The assistant has not confirmed completion. The request was not sent again.',
  },
  provider_error: {
    zh: '外部助手未能完成任务，请检查账号和模型设置。',
    en: 'The assistant could not finish the task. Check your account and model settings.',
  },
  cli_missing: {
    zh: '请先安装对应的应用或命令行工具，再刷新状态。',
    en: 'Install the app or command-line tool, then refresh its status.',
  },
  cli_start_failed: {
    zh: '已找到命令行工具，但无法正常启动，请检查安装后再试。',
    en: 'The command-line tool could not start. Check the installation and try again.',
  },
  duplicate_webhook: {
    zh: '该 Webhook 地址已绑定到其他 Bot，请从当前 Bot 的 MCode inbox 复制专属地址。',
    en: 'Another bot already uses this webhook. Copy the URL from MCode inbox for this bot.',
  },
  webhook_missing: {
    zh: '当前 Bot 没有保存 Webhook，请在 Bunny 设置中配置后再发送。',
    en: 'No webhook is saved for this bot. Configure one in Bunny settings before sending.',
  },
  webhook_unreadable: {
    zh: '无法读取当前 Bot 的 Webhook，请解锁系统凭据存储后重试。',
    en: 'Cannot read the webhook for this bot. Unlock your system credential store and try again.',
  },
  invalid_webhook: {
    zh: '当前 Bot 的 Webhook 地址或密钥格式有误，请重新配置。',
    en: 'Check the format of the webhook URL and key for this bot.',
  },
  webhook_unauthorized: {
    zh: 'Grok 拒绝了 Webhook 授权，请重新核对当前 Bot 的地址和密钥。',
    en: 'Grok rejected the webhook credentials. Check the URL and key for this bot.',
  },
  webhook_not_found: {
    zh: 'Grok 找不到这个 Webhook，请核对当前 Bot 的例行任务和地址。',
    en: 'Grok could not find the webhook. Check the routine and URL for this bot.',
  },
  webhook_bot_mismatch: {
    zh: 'Webhook 属于另一个 Bot。请从当前 Bot 的 MCode inbox 重新复制。',
    en: 'This webhook belongs to another bot. Copy it from MCode inbox for this bot.',
  },
  webhook_routine_disabled: {
    zh: '当前 Bot 的例行任务已暂停，请在 Grok Bot 中启用后刷新。',
    en: 'The routine for this bot is paused. Enable it in Grok Bot and refresh.',
  },
  webhook_routine_missing: {
    zh: '当前例行任务没有 Webhook 触发器，请在 Grok Bot 中检查。',
    en: 'This routine has no webhook trigger. Check the routine in Grok Bot.',
  },
  webhook_failed: {
    zh: 'Grok 的 Webhook 返回错误，请先到 Grok Bot 核对任务。未自动重试。',
    en: 'The Grok webhook returned an error. Check the task in Grok Bot. No automatic retry was made.',
  },
  webhook_transport: {
    zh: '暂时无法确认 Grok 是否收到请求，请先查看原对话。未自动重试。',
    en: 'Delivery to Grok is uncertain. Check the original conversation. No automatic retry was made.',
  },
  bridge_unavailable: {
    zh: '无法连接 Grok Bot。请检查应用和桥接插件是否正常运行，再刷新状态。',
    en: 'The Grok Bot bridge did not respond correctly. Check the app and plugin, then refresh.',
  },
  cli_login: {
    zh: '请在该助手的命令行中登录，再到「Bunny 设置 → 更多 Agent」刷新状态。',
    en: 'Sign in using the command-line tool, then refresh More Agents in Bunny settings.',
  },
  cli_model: {
    zh: '请在该助手中选择可用模型，再刷新状态。',
    en: 'Select an available model in the assistant, then refresh its status.',
  },
  cli_account: {
    zh: '当前模型的账号不可用。请在该助手中检查账号或更换模型，再刷新状态。',
    en: 'Your account cannot use this model. Check your account in the assistant or switch models.',
  },
  attachments_unsupported: {
    zh: '该助手暂不支持附件，本次请求未发送。',
    en: 'This assistant does not support attachments. The request was not sent.',
  },
  empty_reply: {
    zh: '外部助手没有返回正文，请检查任务结果。',
    en: 'The assistant returned no text. Check the task result.',
  },
  need_input: {
    zh: '外部助手需要补充信息，暂未确认完成。',
    en: 'The assistant needs more information and has not confirmed completion.',
  },
  unsupported_capability: {
    zh: '该任务超出了助手的能力或消息长度限制。',
    en: 'This task exceeds the capabilities or message length limit of the assistant.',
  },
  app_not_running: { zh: '请先打开 {name}。', en: 'Open {name} first.' },
  model_unavailable: {
    zh: '{name} 当前模型不可用，请检查登录状态和可用模型。',
    en: 'The current model for {name} is unavailable. Check your sign-in status and available models.',
  },
};

const disconnected = {
  zh: '外部助手连接中断，请检查连接状态。未自动重试。',
  en: 'The assistant disconnected. Check the connection. No automatic retry was made.',
};

export function failureMessage(reason: string, name?: string) {
  const lang = language();
  const key = reason === 'driver_unavailable_before_start' ? 'cli_start_failed' : reason;
  const message = Object.hasOwn(failures, key) ? failures[key] : undefined;
  return (message ?? disconnected)[lang].replace(
    '{name}',
    () => name ?? (lang === 'zh' ? '外部助手' : 'the assistant'),
  );
}

const prompts = {
  zh: {
    confirm: (name: string) => `再次向 ${name} 提问会单独计费，确认发送吗？`,
    cancel: '取消',
    send: '确认发送',
    wait: '继续等待原请求',
    unsupportedModel:
      '当前账号不支持助手的默认模型。为本次任务选择模型，或跳过以取消。不会更改默认设置。',
    chooseModel: '为本次任务选择模型。续聊会沿用这次选择，不会更改默认设置。',
  },
  en: {
    confirm: (name: string) => `Another question to ${name} will be charged separately. Send it?`,
    cancel: 'Cancel',
    send: 'Send',
    wait: 'Continue waiting for the original request',
    unsupportedModel:
      'Your account does not support the default model. Choose a model for this task or skip to cancel. Your default settings will stay the same.',
    chooseModel:
      'Choose a model for this task and its follow-up messages. Your default settings will stay the same.',
  },
};

export function assistantPrompts() {
  return prompts[language()];
}
