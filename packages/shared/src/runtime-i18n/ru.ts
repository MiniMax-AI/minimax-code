import type { RuntimeTranslations } from './en.js';

export const RU_RUNTIME_TRANSLATIONS = {
  'plan.entry.title': 'Перейти в режим планирования',
  'plan.entry.question': 'Перейти в режим планирования для этой задачи?',
  'plan.entry.confirm.label': 'Подтвердить',
  'plan.entry.confirm.description': 'Изучить задачу и составить план перед реализацией.',
  'plan.entry.decline.label': 'Отклонить',
  'plan.entry.decline.description': 'Продолжить без перехода в режим планирования.',
  'plan.implementation.display': 'Реализовать этот план',
  'questionnaire.noAnswer': 'Нет ответа',
  'questionnaire.others': 'Другое',
  'permission.reason.fromPtcPrefix': 'От PTC: ',
  'permission.reason.fromPluginPrefix': 'От плагина ',
  'backgroundTask.defaultBashDisplayName': 'Фоновый Bash',
  'handoff.fallback.empty': '(В локальной сессии нет содержимого для краткого изложения.)',
  'handoff.fallback.recentHeader': 'Недавний диалог в локальной сессии:',
  'miniappCreation.defaultSessionTitle': 'Создание приложения',
  'miniappCreation.defaultReferenceTitle': 'Существующая задача',
  'miniappCreation.maintenanceRecoveryDisplay':
    'Предыдущий диалог сопровождения больше не найден. Проверьте существующее Mini App, восстановите контекст сопровождения, сохранив текущее приложение и его данные, и ждите моих запросов на изменения.',
  'miniappCreation.defaultCreationRequirement':
    'Создайте Mini App на основе исходной задачи.',
  'miniappCreation.referenceTaskPrefix': 'Исходная задача: ',
  'nestedRuntime.deleteGuard':
    'Для этой сессии агента включена защита от удаления (режим песочницы файловой системы "delete_guard"), поэтому MiniMax Code нельзя запустить внутри неё. Вложенный Runtime может создать файлы блокировок и владения вне рабочего пространства, но не сможет удалить их, оставив устаревшие блокировки, мешающие последующим запускам. Этот вложенный запуск был остановлен до создания состояния Runtime. Запустите MiniMax Code из терминала вне этой сессии агента.',
  'update.versionedInstalled':
    'Установлена версия MCode {version}. Новые сессии MCode будут использовать её; текущие сессии могут продолжать работу в обычном режиме.',
  'imNotify.source.fromBunny': 'От Bunny',
  'imNotify.source.fromNamedSession': 'Из сессии MiniMax Code «{title}»',
  'imNotify.source.fromUntitledSession': 'Из MiniMax Code',
  'imNotify.source.replyHintSuffix': ' · Ответьте в приложении для ПК',
  'imNotify.tag': 'Уведомление',
  'imNotify.continuation': ' (продолж.)',
} as const satisfies RuntimeTranslations;
