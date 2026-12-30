import type { RuntimeTranslations } from './en.js';

export const ZH_HANS_RUNTIME_TRANSLATIONS = {
  'plan.entry.title': '进入计划模式',
  'plan.entry.question': '要为此任务进入计划模式吗？',
  'plan.entry.confirm.label': '确认',
  'plan.entry.confirm.description': '在实施前先进行调研并制定计划。',
  'plan.entry.decline.label': '拒绝',
  'plan.entry.decline.description': '继续执行，不进入计划模式。',
  'plan.implementation.display': '实施此计划',
  'questionnaire.noAnswer': '未回答',
  'questionnaire.others': '其他',
  'permission.reason.fromPtcPrefix': '来自 PTC：',
  'permission.reason.fromPluginPrefix': '来自插件 ',
  'backgroundTask.defaultBashDisplayName': '后台 Bash',
  'handoff.fallback.empty': '(本地会话没有可摘要的对话内容。)',
  'handoff.fallback.recentHeader': '本地会话最近的对话记录:',
  'miniappCreation.defaultSessionTitle': '应用创建',
  'miniappCreation.defaultReferenceTitle': '已有任务',
  'miniappCreation.maintenanceRecoveryDisplay':
    '旧维护对话已无法找回。请读取现有 Mini App，恢复维护上下文，保留当前应用及数据，等待我提出修改需求。',
  'miniappCreation.defaultCreationRequirement': '请基于参考任务创建 Mini App。',
  'miniappCreation.referenceTaskPrefix': '参考任务：',
  'nestedRuntime.deleteGuard':
    '此 Agent 会话已开启删除防护（沙箱文件系统模式“delete_guard”），无法在其中嵌套启动 MiniMax Code。嵌套 Runtime 可能在工作区外创建锁和归属文件，却无法删除它们，从而留下残留锁并阻塞后续启动。本次嵌套运行已在创建任何 Runtime 状态前停止。请在该 Agent 会话之外的终端运行 MiniMax Code。',
  'update.versionedInstalled':
    'MCode {version} 已安装。新启动的 MCode 会话将使用新版本，当前运行中的会话可以继续使用。',
  'imNotify.source.fromBunny': '来自 Bunny',
  'imNotify.source.fromNamedSession': '来自 MiniMax Code「{title}」会话',
  'imNotify.source.fromUntitledSession': '来自 MiniMax Code 会话',
  'imNotify.source.replyHintSuffix': ' · 回复请回到桌面端',
  'imNotify.tag': '通知',
  'imNotify.continuation': '（续）',
} as const satisfies RuntimeTranslations;
