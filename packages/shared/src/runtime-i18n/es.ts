import type { RuntimeTranslations } from './en.js';

export const ES_RUNTIME_TRANSLATIONS = {
  'plan.entry.title': 'Entrar en el modo de planificación',
  'plan.entry.question': '¿Entrar en el modo de planificación para esta tarea?',
  'plan.entry.confirm.label': 'Confirmar',
  'plan.entry.confirm.description': 'Investigar y preparar un plan antes de la implementación.',
  'plan.entry.decline.label': 'Rechazar',
  'plan.entry.decline.description': 'Continuar sin entrar en el modo de planificación.',
  'plan.implementation.display': 'Implementar este plan',
  'questionnaire.noAnswer': 'Sin respuesta',
  'questionnaire.others': 'Otros',
  'permission.reason.fromPtcPrefix': 'De PTC: ',
  'permission.reason.fromPluginPrefix': 'Del plugin ',
  'backgroundTask.defaultBashDisplayName': 'Bash en segundo plano',
  'handoff.fallback.empty': '(No hay contenido de conversación resumible en la sesión local.)',
  'handoff.fallback.recentHeader': 'Conversación reciente en la sesión local:',
  'miniappCreation.defaultSessionTitle': 'Creación de app',
  'miniappCreation.defaultReferenceTitle': 'Tarea existente',
  'miniappCreation.maintenanceRecoveryDisplay':
    'Ya no se encuentra la conversación de mantenimiento anterior. Inspecciona la Mini App existente, restaura el contexto de mantenimiento conservando la app actual y sus datos, y espera mis solicitudes de cambio.',
  'miniappCreation.defaultCreationRequirement':
    'Crea una Mini App basada en la tarea de referencia.',
  'miniappCreation.referenceTaskPrefix': 'Tarea de referencia: ',
  'nestedRuntime.deleteGuard':
    'La protección contra eliminación está activada para esta sesión de agente (modo del sistema de archivos sandbox "delete_guard"), por lo que MiniMax Code no puede iniciarse dentro de ella. Un Runtime anidado podría crear archivos de bloqueo y propiedad fuera del espacio de trabajo sin poder eliminarlos, dejando bloqueos obsoletos que impedirían inicios posteriores. Esta ejecución anidada se detuvo antes de crear ningún estado de Runtime. Ejecuta MiniMax Code desde una terminal fuera de esta sesión de agente.',
  'update.versionedInstalled':
    'MCode {version} está instalado. Las nuevas sesiones de MCode lo usarán; las sesiones en curso pueden continuar con normalidad.',
  'imNotify.source.fromBunny': 'De Bunny',
  'imNotify.source.fromNamedSession': 'De la sesión de MiniMax Code «{title}»',
  'imNotify.source.fromUntitledSession': 'De MiniMax Code',
  'imNotify.source.replyHintSuffix': ' · Responde en la app de escritorio',
  'imNotify.tag': 'Aviso',
  'imNotify.continuation': ' (cont.)',
} as const satisfies RuntimeTranslations;
